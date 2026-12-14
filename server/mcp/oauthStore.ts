/**
 * Storage for the Claude connector's sign-in: registered Claude apps, one-time
 * authorisation codes, and access/refresh tokens.
 *
 * Codes and tokens are never stored in the clear. Callers hash them with
 * SHA-256 first (see hashSecret) and only the hash reaches this layer.
 *
 * Two implementations: MySQL for the real app, in-memory for tests.
 */

import { createHash } from "node:crypto";
import { and, eq, isNull, lt, or, sql } from "drizzle-orm";

import { getDb } from "../db";
import { mcpOAuthClients, mcpOAuthCodes, mcpOAuthTokens } from "../../drizzle/schema";

export type StoredClient = {
  clientId: string;
  clientName: string | null;
  redirectUris: string[];
  createdAt: number;
};

export type StoredCode = {
  codeHash: string;
  grantId: string;
  clientId: string;
  userId: number;
  coachId: number | null;
  redirectUri: string;
  codeChallenge: string;
  scopes: string;
  resource: string;
  expiresAt: number;
  usedAt: number | null;
};

export type StoredToken = {
  tokenHash: string;
  tokenType: "access" | "refresh";
  grantId: string;
  clientId: string;
  userId: number;
  coachId: number | null;
  scopes: string;
  resource: string;
  expiresAt: number;
  revokedAt: number | null;
  rotatedAt: number | null;
  createdAt: number;
};

export interface OAuthStore {
  getClient(clientId: string): Promise<StoredClient | null>;
  saveClient(client: StoredClient): Promise<void>;

  saveCode(code: StoredCode): Promise<void>;
  getCode(codeHash: string): Promise<StoredCode | null>;
  /** Atomically mark a code used. Returns true only for the one call that used it. */
  consumeCode(codeHash: string, now: number): Promise<boolean>;

  saveToken(token: StoredToken): Promise<void>;
  getToken(tokenHash: string): Promise<StoredToken | null>;
  /** Atomically mark a refresh token rotated. Returns true only for the one call that rotated it. */
  markRotated(tokenHash: string, now: number): Promise<boolean>;
  revokeToken(tokenHash: string, now: number): Promise<void>;
  /** Revoke every token (and unused code) issued under one sign-in. */
  revokeGrant(grantId: string, now: number): Promise<void>;

  /** Housekeeping: drop expired codes/tokens and registrations nobody finished using. */
  purgeExpired(now: number): Promise<void>;
}

/** SHA-256 hex of a code or token. Only this ever gets stored. */
export function hashSecret(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** How long a finished/expired token row is kept before it is purged. */
const PURGE_GRACE_MS = 24 * 60 * 60 * 1000;
/** Registrations that never produced a token are dropped after this long. */
const UNUSED_CLIENT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

// ─── MySQL ────────────────────────────────────────────────────────────────────

async function requireDb() {
  const db = await getDb();
  if (!db) throw new Error("Database unavailable");
  return db;
}

function parseRedirectUris(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((u): u is string => typeof u === "string") : [];
  } catch {
    return [];
  }
}

export class MySqlOAuthStore implements OAuthStore {
  async getClient(clientId: string): Promise<StoredClient | null> {
    const db = await requireDb();
    const [row] = await db.select().from(mcpOAuthClients).where(eq(mcpOAuthClients.clientId, clientId)).limit(1);
    if (!row) return null;
    return {
      clientId: row.clientId,
      clientName: row.clientName ?? null,
      redirectUris: parseRedirectUris(row.redirectUris),
      createdAt: row.createdAt,
    };
  }

  async saveClient(client: StoredClient): Promise<void> {
    const db = await requireDb();
    await db.insert(mcpOAuthClients).values({
      clientId: client.clientId,
      clientName: client.clientName,
      redirectUris: JSON.stringify(client.redirectUris),
      createdAt: client.createdAt,
    });
  }

  async saveCode(code: StoredCode): Promise<void> {
    const db = await requireDb();
    await db.insert(mcpOAuthCodes).values(code);
  }

  async getCode(codeHash: string): Promise<StoredCode | null> {
    const db = await requireDb();
    const [row] = await db.select().from(mcpOAuthCodes).where(eq(mcpOAuthCodes.codeHash, codeHash)).limit(1);
    if (!row) return null;
    return { ...row, coachId: row.coachId ?? null, usedAt: row.usedAt ?? null };
  }

  async consumeCode(codeHash: string, now: number): Promise<boolean> {
    const db = await requireDb();
    const [result] = await db
      .update(mcpOAuthCodes)
      .set({ usedAt: now })
      .where(and(eq(mcpOAuthCodes.codeHash, codeHash), isNull(mcpOAuthCodes.usedAt)));
    return result.affectedRows === 1;
  }

  async saveToken(token: StoredToken): Promise<void> {
    const db = await requireDb();
    await db.insert(mcpOAuthTokens).values(token);
  }

  async getToken(tokenHash: string): Promise<StoredToken | null> {
    const db = await requireDb();
    const [row] = await db.select().from(mcpOAuthTokens).where(eq(mcpOAuthTokens.tokenHash, tokenHash)).limit(1);
    if (!row) return null;
    return {
      tokenHash: row.tokenHash,
      tokenType: row.tokenType === "refresh" ? "refresh" : "access",
      grantId: row.grantId,
      clientId: row.clientId,
      userId: row.userId,
      coachId: row.coachId ?? null,
      scopes: row.scopes,
      resource: row.resource,
      expiresAt: row.expiresAt,
      revokedAt: row.revokedAt ?? null,
      rotatedAt: row.rotatedAt ?? null,
      createdAt: row.createdAt,
    };
  }

  async markRotated(tokenHash: string, now: number): Promise<boolean> {
    const db = await requireDb();
    const [result] = await db
      .update(mcpOAuthTokens)
      .set({ rotatedAt: now })
      .where(and(
        eq(mcpOAuthTokens.tokenHash, tokenHash),
        isNull(mcpOAuthTokens.rotatedAt),
        isNull(mcpOAuthTokens.revokedAt),
      ));
    return result.affectedRows === 1;
  }

  async revokeToken(tokenHash: string, now: number): Promise<void> {
    const db = await requireDb();
    await db
      .update(mcpOAuthTokens)
      .set({ revokedAt: now })
      .where(and(eq(mcpOAuthTokens.tokenHash, tokenHash), isNull(mcpOAuthTokens.revokedAt)));
  }

  async revokeGrant(grantId: string, now: number): Promise<void> {
    const db = await requireDb();
    await db
      .update(mcpOAuthTokens)
      .set({ revokedAt: now })
      .where(and(eq(mcpOAuthTokens.grantId, grantId), isNull(mcpOAuthTokens.revokedAt)));
    await db
      .update(mcpOAuthCodes)
      .set({ usedAt: now })
      .where(and(eq(mcpOAuthCodes.grantId, grantId), isNull(mcpOAuthCodes.usedAt)));
  }

  async purgeExpired(now: number): Promise<void> {
    const db = await requireDb();
    const cutoff = now - PURGE_GRACE_MS;
    await db.delete(mcpOAuthCodes).where(lt(mcpOAuthCodes.expiresAt, cutoff));
    await db.delete(mcpOAuthTokens).where(or(
      lt(mcpOAuthTokens.expiresAt, cutoff),
      lt(mcpOAuthTokens.revokedAt, cutoff),
      lt(mcpOAuthTokens.rotatedAt, cutoff),
    ));
    await db.execute(sql`
      DELETE FROM mcp_oauth_clients
      WHERE createdAt < ${now - UNUSED_CLIENT_MAX_AGE_MS}
        AND clientId NOT IN (SELECT DISTINCT clientId FROM mcp_oauth_tokens)
        AND clientId NOT IN (SELECT DISTINCT clientId FROM mcp_oauth_codes)
    `);
  }
}

// ─── In-memory (tests) ────────────────────────────────────────────────────────

export class MemoryOAuthStore implements OAuthStore {
  clients = new Map<string, StoredClient>();
  codes = new Map<string, StoredCode>();
  tokens = new Map<string, StoredToken>();

  async getClient(clientId: string) {
    return this.clients.get(clientId) ?? null;
  }
  async saveClient(client: StoredClient) {
    this.clients.set(client.clientId, { ...client });
  }
  async saveCode(code: StoredCode) {
    this.codes.set(code.codeHash, { ...code });
  }
  async getCode(codeHash: string) {
    const code = this.codes.get(codeHash);
    return code ? { ...code } : null;
  }
  async consumeCode(codeHash: string, now: number) {
    const code = this.codes.get(codeHash);
    if (!code || code.usedAt != null) return false;
    code.usedAt = now;
    return true;
  }
  async saveToken(token: StoredToken) {
    this.tokens.set(token.tokenHash, { ...token });
  }
  async getToken(tokenHash: string) {
    const token = this.tokens.get(tokenHash);
    return token ? { ...token } : null;
  }
  async markRotated(tokenHash: string, now: number) {
    const token = this.tokens.get(tokenHash);
    if (!token || token.rotatedAt != null || token.revokedAt != null) return false;
    token.rotatedAt = now;
    return true;
  }
  async revokeToken(tokenHash: string, now: number) {
    const token = this.tokens.get(tokenHash);
    if (token && token.revokedAt == null) token.revokedAt = now;
  }
  async revokeGrant(grantId: string, now: number) {
    for (const token of this.tokens.values()) {
      if (token.grantId === grantId && token.revokedAt == null) token.revokedAt = now;
    }
    for (const code of this.codes.values()) {
      if (code.grantId === grantId && code.usedAt == null) code.usedAt = now;
    }
  }
  async purgeExpired(now: number) {
    const cutoff = now - PURGE_GRACE_MS;
    for (const [hash, code] of this.codes) if (code.expiresAt < cutoff) this.codes.delete(hash);
    for (const [hash, token] of this.tokens) {
      if (token.expiresAt < cutoff || (token.revokedAt ?? Infinity) < cutoff || (token.rotatedAt ?? Infinity) < cutoff) {
        this.tokens.delete(hash);
      }
    }
  }
}
