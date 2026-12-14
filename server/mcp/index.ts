/**
 * The Claude connector: a remote MCP server at /mcp, plus the OAuth endpoints
 * Claude needs to sign a coach in.
 *
 *   /mcp                                        the connector itself (needs a token)
 *   /.well-known/oauth-protected-resource/mcp   tells Claude where to sign in
 *   /.well-known/oauth-authorization-server     describes the sign-in endpoints
 *   /oauth/register                             Claude registers itself
 *   /oauth/authorize                            start of sign-in, hands over to Google
 *   /oauth/consent                              the approve / cancel buttons
 *   /oauth/token                                swap a code or refresh token for tokens
 *   /oauth/revoke                               cancel a token
 *
 * Nothing in the app's own pages or API calls this. It is extra server code
 * mounted next to them.
 */

import { createHmac } from "node:crypto";
import express, { type Express, type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { and, asc, eq, isNull } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { createMcpHandler, type OAuthMetadata } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import {
  getOAuthProtectedResourceMetadataUrl,
  mcpAuthMetadataRouter,
  requireBearerAuth,
} from "@modelcontextprotocol/express";
import {
  authorizationHandler,
  clientRegistrationHandler,
  revocationHandler,
  tokenHandler,
} from "@modelcontextprotocol/server-legacy/auth";

import { ENV } from "../env";
import { getDb } from "../db";
import { clientCheckIns, coaches, excusedClients, pausedClients } from "../../drizzle/schema";
import { getTodayMelbourne } from "../melbourneDates";
import {
  getWeekRosterForCoach,
  markCheckinComplete,
  recordConnectorCompletion,
  undoCheckinComplete,
} from "../rosterService";
import { assertRosterAvailable, isRosterCacheHealthy, RosterUnavailableError } from "../rosterUtils";

import { AuthFlow, type GoogleSignIn } from "./authFlow";
import { MySqlIdentityStore, type IdentityStore } from "./identity";
import { CONNECTOR_SCOPE, ConnectorOAuthProvider, identityFromAuthInfo } from "./oauthProvider";
import { MySqlOAuthStore, type OAuthStore } from "./oauthStore";
import { renderMessagePage, sendPage } from "./pages";
import { clientIp, createRateLimiter } from "./rateLimit";
import {
  buildMcpServer,
  consoleToolLogger,
  ToolError,
  WEEK_DAYS,
  type ToolDeps,
  type ToolLogger,
  type WeekDay,
  type WeekRoster,
} from "./tools";

export type { GoogleSignIn } from "./authFlow";

// ─── Limits ───────────────────────────────────────────────────────────────────

export type ConnectorLimits = {
  /** Requests to /mcp per IP address, per 5 minutes. Counts unsigned requests too. */
  mcpPerIp: number;
  /** Requests to /mcp per signed-in user, per minute. */
  mcpPerUser: number;
  /** Token requests per IP address, per 15 minutes. */
  tokenPerIp: number;
  /** New Claude registrations per IP address, per hour. */
  registerPerIp: number;
  /** Sign-in starts and approvals per IP address, per 15 minutes. */
  authorizePerIp: number;
};

const DEFAULT_LIMITS: ConnectorLimits = {
  mcpPerIp: 600,
  mcpPerUser: 120,
  tokenPerIp: 120,
  registerPerIp: 30,
  authorizePerIp: 60,
};

// ─── Options ──────────────────────────────────────────────────────────────────

/** Everything here has a production default. Tests swap parts out. */
export type ConnectorOptions = {
  appUrl?: string;
  store?: OAuthStore;
  identities?: IdentityStore;
  toolDeps?: ToolDeps;
  toolLogger?: ToolLogger;
  googleClientId?: string;
  googleAuthUrl?: string;
  signingKey?: Uint8Array;
  secureCookies?: boolean;
  limits?: Partial<ConnectorLimits>;
  /** Hourly clean-up of expired codes and tokens. On by default. */
  housekeeping?: boolean;
};

export type Connector = {
  mcpUrl: string;
  issuer: string;
  flow: AuthFlow;
  provider: ConnectorOAuthProvider;
  stop(): void;
};

let activeConnector: Connector | null = null;

// ─── Production data access for the tools ─────────────────────────────────────

const DB_DOWN = "The database could not be reached, so this is not confirmed. Nothing should be assumed done. Try again shortly.";

async function requireDb() {
  const db = await getDb();
  if (!db) throw new ToolError("database_unavailable", DB_DOWN);
  return db;
}

/** Turn any database failure into an explicit error, never an empty answer. */
async function dbCall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ToolError) throw err;
    console.error("[mcp] database_error", err);
    throw new ToolError("database_unavailable", DB_DOWN);
  }
}

export function productionToolDeps(): ToolDeps {
  return {
    today: () => getTodayMelbourne(),

    listActiveCoaches: () => dbCall(async () => {
      const db = await requireDb();
      return db
        .select({ id: coaches.id, name: coaches.name })
        .from(coaches)
        .where(eq(coaches.isActive, 1))
        .orderBy(asc(coaches.name));
    }),

    async getWeekRoster(coach, weekStart) {
      const unavailable = (detail: string) => new ToolError(
        "roster_unavailable",
        `${detail} Nothing was changed, and this does not mean no clients are due. Try again in a few minutes.`,
      );

      // Strict check first: the app's own roster read returns an empty roster
      // when the sheet is down, which here would look like "nobody is due".
      try {
        await assertRosterAvailable(coach.name);
      } catch (err) {
        if (err instanceof RosterUnavailableError) throw unavailable(err.message);
        throw err;
      }

      let result: Awaited<ReturnType<typeof getWeekRosterForCoach>>;
      try {
        result = await getWeekRosterForCoach({ coachName: coach.name, coachId: coach.id, weekStart });
      } catch (err) {
        if (err instanceof TRPCError) {
          console.error("[mcp] roster_error", err);
          throw new ToolError("database_unavailable", DB_DOWN);
        }
        throw err;
      }

      // If the sheet dropped out between the check and the read, the read fell
      // back to an empty roster. Do not pass that on as real.
      if (!isRosterCacheHealthy()) throw unavailable("The roster sheet could not be read.");

      const roster = {} as WeekRoster;
      for (const day of WEEK_DAYS) roster[day] = [...(result[day] ?? [])];
      return roster;
    },

    getWeekCheckins: (coachId, weekStart) => dbCall(async () => {
      const db = await requireDb();
      const rows = await db
        .select({
          clientName: clientCheckIns.clientName,
          dayOfWeek: clientCheckIns.dayOfWeek,
          completedAt: clientCheckIns.completedAt,
          clientSubmitted: clientCheckIns.clientSubmitted,
        })
        .from(clientCheckIns)
        .where(and(eq(clientCheckIns.coachId, coachId), eq(clientCheckIns.weekStart, weekStart)));
      return rows.map(row => ({
        clientName: row.clientName,
        dayOfWeek: row.dayOfWeek,
        completedAt: row.completedAt ?? null,
        clientSubmitted: !!row.clientSubmitted,
      }));
    }),

    getApprovedExcuses: (coachId, weekStart) => dbCall(async () => {
      const db = await requireDb();
      return db
        .select({ clientName: excusedClients.clientName, dayOfWeek: excusedClients.dayOfWeek })
        .from(excusedClients)
        .where(and(
          eq(excusedClients.coachId, coachId),
          eq(excusedClients.weekStart, weekStart),
          eq(excusedClients.status, "approved"),
        ));
    }),

    getPausedClientNames: coachId => dbCall(async () => {
      const db = await requireDb();
      const rows = await db
        .select({ clientName: pausedClients.clientName })
        .from(pausedClients)
        .where(and(eq(pausedClients.coachId, coachId), isNull(pausedClients.resumedAt)));
      return rows.map(row => row.clientName);
    }),

    async markComplete(input) {
      // The same function the app's "complete" button calls.
      let id: number;
      try {
        ({ id } = await markCheckinComplete(
          {
            coachId: input.coachId,
            coachName: input.coachName,
            clientName: input.clientName,
            dayOfWeek: input.dayOfWeek,
            weekStart: input.weekStart,
          },
          input.userId,
        ));
      } catch (err) {
        console.error("[mcp] mark_failed", err);
        throw new ToolError(
          "database_unavailable",
          "The check-in could not be saved, so it is NOT marked complete. Try again shortly.",
        );
      }

      // Extra record that it came from Claude. The mark itself already stands.
      let sourceRecorded = true;
      try {
        await recordConnectorCompletion(id, { loomUrl: input.loomUrl, note: input.note });
      } catch (err) {
        sourceRecorded = false;
        console.error("[mcp] source_record_failed", err);
      }

      let completedAt = new Date();
      try {
        const db = await requireDb();
        const [row] = await db
          .select({ completedAt: clientCheckIns.completedAt })
          .from(clientCheckIns)
          .where(eq(clientCheckIns.id, id))
          .limit(1);
        if (row?.completedAt) completedAt = row.completedAt;
      } catch {
        // Keep the local time. The mark is saved either way.
      }
      return { completedAt, sourceRecorded };
    },

    async undoComplete(input) {
      try {
        await undoCheckinComplete({
          coachId: input.coachId,
          clientName: input.clientName,
          dayOfWeek: input.dayOfWeek as WeekDay,
          weekStart: input.weekStart,
        });
      } catch (err) {
        console.error("[mcp] undo_failed", err);
        throw new ToolError(
          "database_unavailable",
          "The undo could not be saved, so the check-in is still marked complete. Try again shortly.",
        );
      }
    },
  };
}

// ─── Browser origins allowed to call the connector ────────────────────────────

/**
 * Claude's servers and command-line tools send no Origin header. A browser
 * page does, so only pages on these hosts may call the connector.
 */
function buildOriginGuard(appUrl: string): RequestHandler {
  const allowedHosts = new Set([new URL(appUrl).hostname, "claude.ai", "claude.com", "localhost", "127.0.0.1"]);
  return (req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    if (origin) {
      let host: string | null = null;
      try {
        host = new URL(origin).hostname;
      } catch {
        host = null;
      }
      if (!host || !allowedHosts.has(host)) {
        res.status(403).json({ error: "forbidden_origin", error_description: "This origin may not call the connector." });
        return;
      }
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Expose-Headers", "WWW-Authenticate, Mcp-Session-Id, Mcp-Protocol-Version");
    }
    if (req.method === "OPTIONS") {
      res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
      const requested = req.headers["access-control-request-headers"];
      res.setHeader(
        "Access-Control-Allow-Headers",
        typeof requested === "string" && requested
          ? requested
          : "Authorization, Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id",
      );
      res.setHeader("Access-Control-Max-Age", "600");
      res.status(204).end();
      return;
    }
    next();
  };
}

// ─── Registration ─────────────────────────────────────────────────────────────

/** Mount the connector on the app. Returns handles used by tests and by the Google callback. */
export function registerMcpConnector(app: Express, options: ConnectorOptions = {}): Connector {
  const appUrl = (options.appUrl ?? ENV.appUrl).replace(/\/+$/, "");
  const issuerUrl = new URL(appUrl);
  const issuer = issuerUrl.href;
  const mcpUrl = `${appUrl}/mcp`;
  const limits = { ...DEFAULT_LIMITS, ...options.limits };

  const store = options.store ?? new MySqlOAuthStore();
  const identities = options.identities ?? new MySqlIdentityStore();
  const toolDeps = options.toolDeps ?? productionToolDeps();
  const toolLogger = options.toolLogger ?? consoleToolLogger;

  // A key of its own, derived from the server secret. The app's session key is
  // never used directly, so a connector ticket can never pass as a session.
  const signingKey = options.signingKey
    ?? createHmac("sha256", ENV.cookieSecret || "dev-secret-change-me").update("mcp-connector-v1").digest();

  let provider: ConnectorOAuthProvider;
  const flow = new AuthFlow({
    appUrl,
    issuer,
    googleClientId: options.googleClientId ?? ENV.googleClientId,
    googleAuthUrl: options.googleAuthUrl,
    signingKey,
    secureCookies: options.secureCookies ?? issuerUrl.protocol === "https:",
    store,
    identities,
    getProvider: () => provider,
  });
  provider = new ConnectorOAuthProvider({ store, identities, mcpUrl, startSignIn: flow.startSignIn });

  // ── Rate limiters ──────────────────────────────────────────────────────────
  const mcpIpLimiter = createRateLimiter({
    name: "connector", windowMs: 5 * 60 * 1000, max: limits.mcpPerIp, key: clientIp,
  });
  const mcpUserLimiter = createRateLimiter({
    name: "connector", windowMs: 60 * 1000, max: limits.mcpPerUser,
    key: req => {
      const userId = req.auth?.extra?.userId;
      return typeof userId === "number" ? `user:${userId}` : null;
    },
  });
  const tokenLimiter = createRateLimiter({
    name: "token", windowMs: 15 * 60 * 1000, max: limits.tokenPerIp, key: clientIp,
  });
  const registerLimiter = createRateLimiter({
    name: "registration", windowMs: 60 * 60 * 1000, max: limits.registerPerIp, key: clientIp,
  });
  const authorizeLimiter = createRateLimiter({
    name: "sign-in", windowMs: 15 * 60 * 1000, max: limits.authorizePerIp, key: clientIp,
  });

  // ── Discovery documents ────────────────────────────────────────────────────
  const oauthMetadata = {
    issuer,
    authorization_endpoint: `${appUrl}/oauth/authorize`,
    token_endpoint: `${appUrl}/oauth/token`,
    registration_endpoint: `${appUrl}/oauth/register`,
    revocation_endpoint: `${appUrl}/oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [CONNECTOR_SCOPE],
    authorization_response_iss_parameter_supported: true,
  } as OAuthMetadata;

  app.use(mcpAuthMetadataRouter({
    oauthMetadata,
    resourceServerUrl: new URL(mcpUrl),
    scopesSupported: [CONNECTOR_SCOPE],
    resourceName: "Databite Coach",
  }));

  // ── Sign-in endpoints ──────────────────────────────────────────────────────
  // The SDK's own rate limiting is switched off in favour of the limiters above.
  app.use("/oauth/authorize", authorizeLimiter, authorizationHandler({ provider, issuerUrl, rateLimit: false }));
  app.use("/oauth/token", tokenLimiter, tokenHandler({ provider, rateLimit: false }));
  app.use(
    "/oauth/register",
    registerLimiter,
    // The store issues the client id itself, and no client secret is ever issued.
    clientRegistrationHandler({ clientsStore: provider.clientsStore, clientIdGeneration: false, rateLimit: false }),
  );
  app.use("/oauth/revoke", tokenLimiter, revocationHandler({ provider, rateLimit: false }));

  app.post(
    "/oauth/consent",
    authorizeLimiter,
    express.urlencoded({ extended: false, limit: "20kb" }),
    (req, res, next) => {
      flow.handleConsentPost(req, res).catch(next);
    },
  );

  // ── The connector ──────────────────────────────────────────────────────────
  const mcpHandler = createMcpHandler(
    ctx => buildMcpServer(identityFromAuthInfo(ctx.authInfo), toolDeps, toolLogger),
    { onerror: error => console.error("[mcp] handler_error", error) },
  );
  const nodeHandler = toNodeHandler(mcpHandler, {
    onerror: error => console.error("[mcp] transport_error", error),
  });

  app.all(
    "/mcp",
    buildOriginGuard(appUrl),
    mcpIpLimiter,
    express.json({ limit: "1mb" }),
    requireBearerAuth({
      verifier: provider.verifier,
      requiredScopes: [CONNECTOR_SCOPE],
      expectedResource: new URL(mcpUrl),
      resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(new URL(mcpUrl)),
    }),
    mcpUserLimiter,
    (req: Request, res: Response, next: NextFunction) => {
      nodeHandler(req, res, req.method === "POST" ? req.body : undefined).catch(next);
    },
  );

  // ── Housekeeping ───────────────────────────────────────────────────────────
  let timer: NodeJS.Timeout | null = null;
  if (options.housekeeping !== false) {
    timer = setInterval(() => {
      store.purgeExpired(Date.now()).catch(err => console.error("[mcp] purge_failed", err));
    }, 60 * 60 * 1000);
    timer.unref();
  }

  const connector: Connector = {
    mcpUrl,
    issuer,
    flow,
    provider,
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
      if (activeConnector === connector) activeConnector = null;
    },
  };
  activeConnector = connector;
  console.log(`[mcp] connector ready at ${mcpUrl}`);
  return connector;
}

/**
 * Called by the app's Google callback when the sign-in was started by the
 * connector (state begins with "mcp."). `signIn` is the app's own Google
 * sign-in, so the connector accepts exactly the accounts the app does.
 */
export async function handleConnectorGoogleCallback(req: Request, res: Response, signIn: GoogleSignIn): Promise<void> {
  const connector = activeConnector;
  if (!connector) {
    sendPage(res, 503, renderMessagePage({
      title: "Connector unavailable",
      heading: "The Claude connector isn't available right now",
      body: "Nothing was connected. Try again in a few minutes.",
    }));
    return;
  }
  await connector.flow.handleGoogleCallback(req, res, signIn);
}
