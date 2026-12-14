/**
 * The browser part of connecting Claude: Google sign-in, then an approval page.
 *
 *   Claude  ->  /oauth/authorize  ->  Google  ->  /api/auth/google/callback
 *           ->  approval page  ->  /oauth/consent  ->  back to Claude with a code
 *
 * Rules this file enforces:
 * - It always sends the person through Google. An existing app session is
 *   never trusted and no app session cookie is set.
 * - Only people who already have an app account and are an admin or linked to
 *   an active coach get as far as the approval page. Everyone else sees a
 *   refusal.
 * - The whole trip is tied to the browser that started it (a short-lived
 *   cookie) and to signed, 10-minute tickets, so a link cannot be finished by
 *   someone else or replayed.
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import { SignJWT, jwtVerify } from "jose";
import { parse as parseCookie, serialize as serializeCookie } from "cookie";
import { InvalidRequestError, redirectUriMatches } from "@modelcontextprotocol/server-legacy/auth";

import type { OAuthStore } from "./oauthStore";
import { resolveConnectorIdentity, type IdentityStore } from "./identity";
import type { ConnectorOAuthProvider, StartSignIn } from "./oauthProvider";
import { renderConsentPage, renderMessagePage, sendPage } from "./pages";

/**
 * The app's Google sign-in, reused as-is. Given the code Google sent back, it
 * returns the matching app user, or an error code.
 */
export type GoogleSignIn = (
  code: string,
  options: { createUser: boolean },
) => Promise<{ ok: true; user: { id: number } } | { ok: false; error: string }>;

export type AuthFlowConfig = {
  /** App origin with no trailing slash, e.g. https://coach.databite.com.au */
  appUrl: string;
  /** Issuer identifier sent back to Claude as `iss`. */
  issuer: string;
  googleClientId: string;
  googleAuthUrl?: string;
  /** Key for signing state and approval tickets. Never the app's session key. */
  signingKey: Uint8Array;
  secureCookies: boolean;
  store: OAuthStore;
  identities: IdentityStore;
  getProvider: () => ConnectorOAuthProvider;
};

export const STATE_PREFIX = "mcp.";
const BIND_COOKIE = "mcp_oauth_bind";
const FLOW_TTL_SECONDS = 10 * 60;
const STATE_AUDIENCE = "mcp-oauth-state";
const CONSENT_AUDIENCE = "mcp-oauth-consent";
const MAX_CLIENT_STATE_LENGTH = 1024;

type PendingRequest = {
  /** client id */
  cid: string;
  /** redirect uri */
  ru: string;
  /** PKCE code challenge */
  cc: string;
  /** the state value Claude sent, handed back untouched */
  st?: string;
  /** hash of the browser-binding cookie */
  nh: string;
};

type ConsentTicket = PendingRequest & { uid: number; jti: string };

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export class AuthFlow {
  private readonly usedTickets = new Map<string, number>();

  constructor(private readonly config: AuthFlowConfig) {}

  // ── Signed tickets ─────────────────────────────────────────────────────────

  private async sign(payload: Record<string, unknown>, audience: string): Promise<string> {
    return new SignJWT(payload)
      .setProtectedHeader({ alg: "HS256" })
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime(`${FLOW_TTL_SECONDS}s`)
      .sign(this.config.signingKey);
  }

  private async verify<T>(token: string, audience: string): Promise<T | null> {
    try {
      const { payload } = await jwtVerify(token, this.config.signingKey, { audience, algorithms: ["HS256"] });
      return payload as unknown as T;
    } catch {
      return null;
    }
  }

  // ── Browser binding cookie ─────────────────────────────────────────────────

  private readBindCookie(req: Request): string | null {
    const header = req.headers.cookie;
    if (!header) return null;
    try {
      const value = parseCookie(header)[BIND_COOKIE];
      return value && /^[A-Za-z0-9_-]{20,100}$/.test(value) ? value : null;
    } catch {
      return null;
    }
  }

  private setBindCookie(res: Response, nonce: string): void {
    res.append("Set-Cookie", serializeCookie(BIND_COOKIE, nonce, {
      httpOnly: true,
      secure: this.config.secureCookies,
      sameSite: "lax",
      maxAge: FLOW_TTL_SECONDS,
      path: "/",
    }));
  }

  // ── Redirects back to Claude ───────────────────────────────────────────────

  private clientRedirectUrl(
    pending: Pick<PendingRequest, "ru" | "st">,
    params: Record<string, string>,
  ): string {
    const url = new URL(pending.ru);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    if (pending.st) url.searchParams.set("state", pending.st);
    url.searchParams.set("iss", this.config.issuer);
    return url.href;
  }

  private deniedUrl(pending: Pick<PendingRequest, "ru" | "st">, description: string): string {
    return this.clientRedirectUrl(pending, { error: "access_denied", error_description: description });
  }

  /** Check the Claude app is still registered and the return address is one of its own. */
  private async clientStillValid(pending: PendingRequest): Promise<{ name: string | null } | null> {
    const client = await this.config.store.getClient(pending.cid);
    if (!client) return null;
    if (!client.redirectUris.some(registered => redirectUriMatches(pending.ru, registered))) return null;
    return { name: client.clientName };
  }

  // ── Step 1: /oauth/authorize hands over to Google ──────────────────────────

  startSignIn: StartSignIn = async (client, params, res) => {
    if (params.state && params.state.length > MAX_CLIENT_STATE_LENGTH) {
      throw new InvalidRequestError("state is too long");
    }

    // Reuse the cookie if this browser already has a sign-in under way, so a
    // second tab does not break the first.
    const req = res.req as Request | undefined;
    const nonce = (req && this.readBindCookie(req)) || randomBytes(32).toString("base64url");
    this.setBindCookie(res, nonce);

    const pending: PendingRequest = {
      cid: client.client_id,
      ru: params.redirectUri,
      cc: params.codeChallenge,
      st: params.state,
      nh: sha256(nonce),
    };
    const state = STATE_PREFIX + await this.sign(pending, STATE_AUDIENCE);

    const google = new URL(this.config.googleAuthUrl ?? "https://accounts.google.com/o/oauth2/v2/auth");
    google.searchParams.set("client_id", this.config.googleClientId);
    google.searchParams.set("redirect_uri", `${this.config.appUrl}/api/auth/google/callback`);
    google.searchParams.set("response_type", "code");
    google.searchParams.set("scope", "openid email profile");
    google.searchParams.set("prompt", "select_account");
    google.searchParams.set("state", state);
    res.redirect(302, google.href);
  };

  // ── Step 2: Google sends the person back ───────────────────────────────────

  async handleGoogleCallback(req: Request, res: Response, signIn: GoogleSignIn): Promise<void> {
    res.setHeader("Cache-Control", "no-store");

    const rawState = typeof req.query.state === "string" ? req.query.state : "";
    const pending = rawState.startsWith(STATE_PREFIX)
      ? await this.verify<PendingRequest>(rawState.slice(STATE_PREFIX.length), STATE_AUDIENCE)
      : null;
    if (!pending || typeof pending.cid !== "string" || typeof pending.ru !== "string" || typeof pending.cc !== "string") {
      return sendPage(res, 400, renderMessagePage({
        title: "Sign-in link expired",
        heading: "This sign-in link has expired",
        body: "Go back to Claude and try connecting again.",
      }));
    }

    const nonce = this.readBindCookie(req);
    if (!nonce || sha256(nonce) !== pending.nh) {
      return sendPage(res, 400, renderMessagePage({
        title: "Sign-in could not be completed",
        heading: "This sign-in was started in a different browser",
        body: "Go back to Claude and try connecting again, and finish the sign-in in the same browser window.",
      }));
    }

    const client = await this.clientStillValid(pending);
    if (!client) {
      return sendPage(res, 400, renderMessagePage({
        title: "Sign-in could not be completed",
        heading: "This connection is no longer registered",
        body: "Remove the connector in Claude, add it again, and try connecting once more.",
      }));
    }

    const code = typeof req.query.code === "string" ? req.query.code : "";
    if (req.query.error || !code) {
      // The person backed out at Google.
      return res.redirect(302, this.deniedUrl(pending, "Google sign-in was cancelled"));
    }

    const result = await signIn(code, { createUser: false });
    if (!result.ok) {
      if (result.error === "not_approved" || result.error === "no_account" || result.error === "no_email") {
        console.warn(`[mcp] sign_in_refused ${JSON.stringify({ reason: result.error })}`);
        return sendPage(res, 403, renderMessagePage({
          title: "Not allowed",
          heading: "This Google account can't connect",
          body: result.error === "no_account"
            ? "The Claude connector is only for Databite coaches who already use the coach app. Sign in to the coach app with your Databite Google account first, then connect Claude again."
            : "The Claude connector is only for Databite coaches. Sign in with your Databite Google account.",
          link: { href: this.deniedUrl(pending, "This account is not allowed to use the connector"), label: "Return to Claude" },
        }));
      }
      console.error(`[mcp] sign_in_failed ${JSON.stringify({ reason: result.error })}`);
      return sendPage(res, 502, renderMessagePage({
        title: "Sign-in failed",
        heading: "Google sign-in didn't go through",
        body: "Nothing was connected. Go back to Claude and try connecting again.",
        link: { href: this.deniedUrl(pending, "Google sign-in failed"), label: "Return to Claude" },
      }));
    }

    const identity = await resolveConnectorIdentity(this.config.identities, result.user.id);
    if (!identity) {
      console.warn(`[mcp] sign_in_refused ${JSON.stringify({ reason: "not_a_coach", userId: result.user.id })}`);
      return sendPage(res, 403, renderMessagePage({
        title: "Not allowed",
        heading: "This account isn't set up as a coach",
        body: "The Claude connector is only for Databite coaches. Your account isn't linked to an active coach profile, so nothing was connected. Ask Rich to check your coach profile in the app.",
        link: { href: this.deniedUrl(pending, "This account is not linked to a coach"), label: "Return to Claude" },
      }));
    }

    const ticket: ConsentTicket = { ...pending, uid: identity.userId, jti: randomUUID() };
    let returnHost = pending.ru;
    try {
      returnHost = new URL(pending.ru).host;
    } catch {
      // keep the raw value
    }
    return sendPage(res, 200, renderConsentPage({
      clientName: client.name,
      returnHost,
      userName: identity.userName,
      userEmail: identity.email,
      coachName: identity.coachName,
      isAdmin: identity.isAdmin,
      ticket: await this.sign(ticket, CONSENT_AUDIENCE),
    }));
  }

  // ── Step 3: the person approves or cancels ─────────────────────────────────

  async handleConsentPost(req: Request, res: Response): Promise<void> {
    res.setHeader("Cache-Control", "no-store");
    const expired = () => sendPage(res, 400, renderMessagePage({
      title: "Sign-in link expired",
      heading: "This approval page has expired",
      body: "Go back to Claude and try connecting again.",
    }));

    // Only our own approval page may post here.
    const origin = req.headers.origin;
    if (origin && origin !== "null" && origin !== new URL(this.config.appUrl).origin) {
      return sendPage(res, 403, renderMessagePage({
        title: "Not allowed",
        heading: "This request didn't come from the approval page",
        body: "Go back to Claude and try connecting again.",
      }));
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawTicket = typeof body.ticket === "string" ? body.ticket : "";
    const decision = typeof body.decision === "string" ? body.decision : "";
    const ticket = rawTicket ? await this.verify<ConsentTicket>(rawTicket, CONSENT_AUDIENCE) : null;
    if (!ticket || typeof ticket.uid !== "number" || typeof ticket.jti !== "string") return expired();

    const nonce = this.readBindCookie(req);
    if (!nonce || sha256(nonce) !== ticket.nh) return expired();

    // Each approval page works once.
    const now = Date.now();
    for (const [jti, expiresAt] of this.usedTickets) if (expiresAt <= now) this.usedTickets.delete(jti);
    if (this.usedTickets.has(ticket.jti)) return expired();
    this.usedTickets.set(ticket.jti, now + FLOW_TTL_SECONDS * 1000);

    const client = await this.clientStillValid(ticket);
    if (!client) return expired();

    if (decision !== "approve") {
      return res.redirect(303, this.deniedUrl(ticket, "The connection was cancelled"));
    }

    // Check again, in case the account changed while the page was open.
    const identity = await resolveConnectorIdentity(this.config.identities, ticket.uid);
    if (!identity) {
      return res.redirect(303, this.deniedUrl(ticket, "This account is not allowed to use the connector"));
    }

    const code = await this.config.getProvider().issueAuthorizationCode({
      clientId: ticket.cid,
      userId: identity.userId,
      coachId: identity.coachId,
      redirectUri: ticket.ru,
      codeChallenge: ticket.cc,
    });
    console.log(`[mcp] connected ${JSON.stringify({
      user: identity.userName,
      userId: identity.userId,
      coach: identity.coachName,
      admin: identity.isAdmin,
      client: client.name,
    })}`);
    return res.redirect(303, this.clientRedirectUrl(ticket, { code }));
  }
}
