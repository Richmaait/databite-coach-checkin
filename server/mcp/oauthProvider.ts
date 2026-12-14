/**
 * OAuth for the Claude connector: registered Claude apps, one-time codes, and
 * access/refresh tokens.
 *
 * - Every code and token is a random opaque value. Only its SHA-256 hash is
 *   stored, so a database leak does not leak working tokens.
 * - Access tokens last 1 hour. Refresh tokens last 90 days and are replaced on
 *   every use; reusing an old one revokes the whole sign-in.
 * - Each token is bound to the app user and coach it was issued for. On every
 *   request the user is looked up again, so removing a coach from the app (or
 *   unlinking them) cuts their connector access straight away.
 *
 * The browser part of sign-in (Google, then the approval page) lives in
 * authFlow.ts. This file is what the SDK's OAuth endpoints call.
 */

import { randomBytes, randomUUID } from "node:crypto";
import type { Response } from "express";
import {
  OAuthError as McpOAuthError,
  OAuthErrorCode,
  type AuthInfo,
  type OAuthClientInformationFull,
  type OAuthTokenRevocationRequest,
  type OAuthTokens,
  type OAuthTokenVerifier,
} from "@modelcontextprotocol/server";
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidTargetError,
  type AuthorizationParams,
  type OAuthRegisteredClientsStore,
  type OAuthServerProvider,
} from "@modelcontextprotocol/server-legacy/auth";

import { hashSecret, type OAuthStore, type StoredClient } from "./oauthStore";
import { resolveConnectorIdentity, type ConnectorIdentity, type IdentityStore } from "./identity";

export const CONNECTOR_SCOPE = "checkins";

export const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000; // 1 hour
export const REFRESH_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 days, renewed on each use
export const AUTH_CODE_TTL_MS = 5 * 60 * 1000;
/** A refresh token replayed this soon after being replaced is treated as a network retry, not theft. */
const REFRESH_REUSE_GRACE_MS = 60 * 1000;

const MAX_REDIRECT_URIS = 10;
const MAX_CLIENT_NAME_LENGTH = 200;

/** Where Claude sends people back to after sign-in. Nothing else may register. */
const ALLOWED_HOSTED_REDIRECTS = new Set([
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** True for Claude's hosted callbacks and for local apps (Claude Code, MCP Inspector). */
export function isAllowedRedirectUri(uri: string): boolean {
  if (ALLOWED_HOSTED_REDIRECTS.has(uri)) return true;
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.hash || url.username || url.password) return false;
  return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
}

export type StartSignIn = (
  client: OAuthClientInformationFull,
  params: AuthorizationParams,
  res: Response,
) => Promise<void>;

export type ProviderConfig = {
  store: OAuthStore;
  identities: IdentityStore;
  /** Canonical URL of the MCP endpoint, e.g. https://coach.databite.com.au/mcp */
  mcpUrl: string;
  /** Begins the browser sign-in. Supplied by authFlow.ts. */
  startSignIn: StartSignIn;
  now?: () => number;
};

function newSecret(prefix: string): string {
  return prefix + randomBytes(32).toString("base64url");
}

function toClientInfo(client: StoredClient): OAuthClientInformationFull {
  return {
    client_id: client.clientId,
    client_id_issued_at: Math.floor(client.createdAt / 1000),
    client_name: client.clientName ?? undefined,
    redirect_uris: client.redirectUris,
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  };
}

export class ConnectorOAuthProvider implements OAuthServerProvider {
  private readonly store: OAuthStore;
  private readonly identities: IdentityStore;
  private readonly mcpUrl: string;
  private readonly startSignIn: StartSignIn;
  private readonly now: () => number;

  constructor(config: ProviderConfig) {
    this.store = config.store;
    this.identities = config.identities;
    this.mcpUrl = config.mcpUrl;
    this.startSignIn = config.startSignIn;
    this.now = config.now ?? Date.now;
  }

  // ── Registered Claude apps ─────────────────────────────────────────────────

  get clientsStore(): OAuthRegisteredClientsStore {
    return {
      getClient: async (clientId: string) => {
        const client = await this.store.getClient(clientId);
        return client ? toClientInfo(client) : undefined;
      },
      registerClient: async (metadata) => {
        const redirectUris = (metadata.redirect_uris ?? []).map(String);
        if (redirectUris.length === 0) {
          throw new InvalidClientMetadataError("At least one redirect_uri is required");
        }
        if (redirectUris.length > MAX_REDIRECT_URIS) {
          throw new InvalidClientMetadataError(`No more than ${MAX_REDIRECT_URIS} redirect_uris are allowed`);
        }
        for (const uri of redirectUris) {
          if (uri.length > 512 || !isAllowedRedirectUri(uri)) {
            throw new InvalidClientMetadataError(
              "redirect_uris must be Claude's callback (https://claude.ai/api/mcp/auth_callback) or a local http://localhost address",
            );
          }
        }
        const rawName = typeof metadata.client_name === "string" ? metadata.client_name.trim() : "";
        const stored: StoredClient = {
          clientId: randomUUID(),
          clientName: rawName ? rawName.slice(0, MAX_CLIENT_NAME_LENGTH) : null,
          redirectUris,
          createdAt: this.now(),
        };
        await this.store.saveClient(stored);
        // Public clients only: no client secret is ever issued or stored.
        return toClientInfo(stored);
      },
    };
  }

  // ── Start of sign-in ───────────────────────────────────────────────────────

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    this.assertResource(params.resource);
    await this.startSignIn(client, params, res);
  }

  /** Tokens are only ever issued for this connector. */
  private assertResource(resource: URL | undefined): void {
    if (!resource) return;
    if (!sameResource(resource.href, this.mcpUrl)) {
      throw new InvalidTargetError("This sign-in can only be used for the Databite coach connector");
    }
  }

  // ── Codes ──────────────────────────────────────────────────────────────────

  /** Called by the approval page once the coach has signed in and approved. */
  async issueAuthorizationCode(input: {
    clientId: string;
    userId: number;
    coachId: number | null;
    redirectUri: string;
    codeChallenge: string;
  }): Promise<string> {
    const code = newSecret("dbm_ac_");
    await this.store.saveCode({
      codeHash: hashSecret(code),
      grantId: randomUUID(),
      clientId: input.clientId,
      userId: input.userId,
      coachId: input.coachId,
      redirectUri: input.redirectUri,
      codeChallenge: input.codeChallenge,
      scopes: CONNECTOR_SCOPE,
      resource: this.mcpUrl,
      expiresAt: this.now() + AUTH_CODE_TTL_MS,
      usedAt: null,
    });
    return code;
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    // Used codes still return their challenge so that a replay reaches
    // exchangeAuthorizationCode, where it revokes the sign-in.
    const code = await this.store.getCode(hashSecret(authorizationCode));
    if (!code || code.clientId !== client.client_id) {
      throw new InvalidGrantError("Invalid authorization code");
    }
    return code.codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const now = this.now();
    const codeHash = hashSecret(authorizationCode);
    const code = await this.store.getCode(codeHash);
    if (!code || code.clientId !== client.client_id) {
      throw new InvalidGrantError("Invalid authorization code");
    }
    if (code.usedAt != null) {
      // A code presented twice may have been intercepted. Cancel everything it produced.
      await this.store.revokeGrant(code.grantId, now);
      throw new InvalidGrantError("Authorization code has already been used");
    }
    if (code.expiresAt <= now) {
      throw new InvalidGrantError("Authorization code has expired");
    }
    if (redirectUri !== undefined && redirectUri !== code.redirectUri) {
      throw new InvalidGrantError("redirect_uri does not match the one used to sign in");
    }
    if (resource && !sameResource(resource.href, code.resource)) {
      throw new InvalidTargetError("resource does not match the one used to sign in");
    }

    const consumed = await this.store.consumeCode(codeHash, now);
    if (!consumed) {
      await this.store.revokeGrant(code.grantId, now);
      throw new InvalidGrantError("Authorization code has already been used");
    }

    const identity = await resolveConnectorIdentity(this.identities, code.userId);
    if (!identity) {
      throw new InvalidGrantError("This account can no longer use the connector");
    }

    return this.issueTokenPair({
      grantId: code.grantId,
      clientId: code.clientId,
      userId: identity.userId,
      coachId: identity.coachId,
    });
  }

  // ── Tokens ─────────────────────────────────────────────────────────────────

  private async issueTokenPair(input: {
    grantId: string;
    clientId: string;
    userId: number;
    coachId: number | null;
  }): Promise<OAuthTokens> {
    const now = this.now();
    const accessToken = newSecret("dbm_at_");
    const refreshToken = newSecret("dbm_rt_");
    const shared = {
      grantId: input.grantId,
      clientId: input.clientId,
      userId: input.userId,
      coachId: input.coachId,
      scopes: CONNECTOR_SCOPE,
      resource: this.mcpUrl,
      revokedAt: null,
      rotatedAt: null,
      createdAt: now,
    };
    await this.store.saveToken({
      ...shared,
      tokenHash: hashSecret(accessToken),
      tokenType: "access",
      expiresAt: now + ACCESS_TOKEN_TTL_MS,
    });
    await this.store.saveToken({
      ...shared,
      tokenHash: hashSecret(refreshToken),
      tokenType: "refresh",
      expiresAt: now + REFRESH_TOKEN_TTL_MS,
    });
    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
      refresh_token: refreshToken,
      scope: CONNECTOR_SCOPE,
    };
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    _scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    const now = this.now();
    const tokenHash = hashSecret(refreshToken);
    const token = await this.store.getToken(tokenHash);
    if (!token || token.tokenType !== "refresh" || token.clientId !== client.client_id) {
      throw new InvalidGrantError("Invalid refresh token");
    }
    if (token.revokedAt != null) {
      throw new InvalidGrantError("Refresh token has been revoked");
    }
    if (token.expiresAt <= now) {
      throw new InvalidGrantError("Refresh token has expired");
    }
    if (resource && !sameResource(resource.href, token.resource)) {
      throw new InvalidTargetError("resource does not match the one used to sign in");
    }

    if (token.rotatedAt != null) {
      if (now - token.rotatedAt > REFRESH_REUSE_GRACE_MS) {
        // An old refresh token came back long after it was replaced. Treat as stolen.
        await this.store.revokeGrant(token.grantId, now);
        throw new InvalidGrantError("Refresh token has already been used");
      }
      // Within the grace window: most likely a retry after a dropped response.
    } else {
      const rotated = await this.store.markRotated(tokenHash, now);
      if (!rotated) {
        // Lost a race with another request using the same token.
        const latest = await this.store.getToken(tokenHash);
        const withinGrace = latest?.revokedAt == null
          && latest?.rotatedAt != null
          && now - latest.rotatedAt <= REFRESH_REUSE_GRACE_MS;
        if (!withinGrace) throw new InvalidGrantError("Refresh token is no longer valid");
      }
    }

    const identity = await resolveConnectorIdentity(this.identities, token.userId);
    if (!identity || (!identity.isAdmin && identity.coachId !== token.coachId)) {
      await this.store.revokeGrant(token.grantId, now);
      throw new InvalidGrantError("This account can no longer use the connector");
    }

    return this.issueTokenPair({
      grantId: token.grantId,
      clientId: token.clientId,
      userId: identity.userId,
      coachId: identity.coachId,
    });
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const token = await this.store.getToken(hashSecret(request.token));
    if (!token || token.clientId !== client.client_id) return;
    const now = this.now();
    if (token.tokenType === "refresh") {
      await this.store.revokeGrant(token.grantId, now);
    } else {
      await this.store.revokeToken(token.tokenHash, now);
    }
  }

  /**
   * Check an access token on an incoming connector request.
   *
   * Throws an invalid_token OAuth error (HTTP 401, Claude signs in again) for
   * anything wrong with the token or the account. A database failure throws a
   * plain error instead (HTTP 500), so an outage never looks like a sign-out.
   */
  async verifyAccessToken(rawToken: string): Promise<AuthInfo> {
    const invalid = (message: string) => new McpOAuthError(OAuthErrorCode.InvalidToken, message);
    const now = this.now();
    const token = await this.store.getToken(hashSecret(rawToken));
    if (!token || token.tokenType !== "access") throw invalid("Invalid access token");
    if (token.revokedAt != null) throw invalid("Access token has been revoked");
    if (token.expiresAt <= now) throw invalid("Access token has expired");

    const identity = await resolveConnectorIdentity(this.identities, token.userId);
    if (!identity) throw invalid("This account can no longer use the connector");
    if (!identity.isAdmin && identity.coachId !== token.coachId) {
      throw invalid("This account's coach profile has changed. Please reconnect.");
    }

    return {
      token: rawToken,
      clientId: token.clientId,
      scopes: token.scopes.split(" ").filter(Boolean),
      expiresAt: Math.floor(token.expiresAt / 1000),
      resource: new URL(token.resource),
      extra: { userId: identity.userId, coachId: identity.coachId, grantId: token.grantId, identity },
    };
  }

  /** The same check, in the shape the SDK's bearer-token middleware wants. */
  get verifier(): OAuthTokenVerifier {
    return { verifyAccessToken: (token: string) => this.verifyAccessToken(token) };
  }
}

/** Compare two resource URLs, ignoring a trailing slash and any fragment. */
export function sameResource(a: string, b: string): boolean {
  const normalise = (value: string) => {
    try {
      const url = new URL(value);
      url.hash = "";
      return url.href.replace(/\/$/, "");
    } catch {
      return value;
    }
  };
  return normalise(a) === normalise(b);
}

/** Pull the signed-in identity back out of a verified request. */
export function identityFromAuthInfo(authInfo: AuthInfo | undefined): ConnectorIdentity | null {
  const identity = authInfo?.extra?.identity as ConnectorIdentity | undefined;
  if (!identity || typeof identity.userId !== "number") return null;
  return identity;
}
