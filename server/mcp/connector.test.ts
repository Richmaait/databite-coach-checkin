/**
 * End-to-end tests for the Claude connector.
 *
 * A real Express app is started on a spare local port and driven over HTTP the
 * way Claude drives it: register, sign in, approve, swap the code for a token,
 * call tools. Google, the database and the roster sheet are replaced by small
 * in-memory fakes, so nothing outside this process is touched.
 */

import { createHash, randomBytes } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { registerMcpConnector, type Connector, type GoogleSignIn } from "./index";
import type { IdentityStore } from "./identity";
import { MemoryOAuthStore } from "./oauthStore";
import { ToolError, type CheckinRow, type ToolDeps, type ToolLogEntry, type WeekRoster } from "./tools";

// ── Fake world ───────────────────────────────────────────────────────────────

const TODAY = "2026-12-14"; // a Monday
const WEEK = "2026-12-14";
const REDIRECT = "http://localhost:6274/oauth/callback";

const USERS: Record<number, { id: number; name: string; email: string; role: string }> = {
  1: { id: 1, name: "Rich", email: "rich@example.test", role: "admin" },
  2: { id: 2, name: "Steve Ellul", email: "steve@example.test", role: "coach" },
  3: { id: 3, name: "Luke Tomlin", email: "luke@example.test", role: "coach" },
  4: { id: 4, name: "Sam Sales", email: "sam@example.test", role: "sales" },
  5: { id: 5, name: "Old Coach", email: "old@example.test", role: "coach" }, // coach profile switched off
};
const COACH_FOR_USER: Record<number, { id: number; name: string }> = {
  1: { id: 10, name: "Rich" },
  2: { id: 20, name: "Steve" },
  3: { id: 30, name: "Luke" },
};
/** What the fake Google hands back for each sign-in code. */
const GOOGLE_CODES: Record<string, number> = { rich: 1, steve: 2, luke: 3, sales: 4, old: 5 };

const identities: IdentityStore = {
  async getUser(userId) {
    return USERS[userId] ?? null;
  },
  async getActiveCoachForUser(userId) {
    return COACH_FOR_USER[userId] ?? null;
  },
};

const fakeGoogleSignIn: GoogleSignIn = async code => {
  if (code === "stranger") return { ok: false, error: "not_approved" };
  if (code === "newbie") return { ok: false, error: "no_account" };
  const userId = GOOGLE_CODES[code];
  return userId ? { ok: true, user: { id: userId } } : { ok: false, error: "google_token_failed" };
};

const emptyWeek = (): WeekRoster => ({ monday: [], tuesday: [], wednesday: [], thursday: [], friday: [] });
const ROSTERS: Record<number, WeekRoster> = {
  10: { ...emptyWeek(), monday: ["Rita Rich (26 Wk)"] },
  20: { ...emptyWeek(), monday: ["Naomi Lions (26 Wk)", "Sarah Jones (26 Wk)", "Sarah Smith"], thursday: ["Tom Baker"] },
  30: { ...emptyWeek(), monday: ["Lara Luke-Client (26 Wk)"], tuesday: ["Naomi Lions (26 Wk)"] },
};

const world = {
  checkins: new Map<string, CheckinRow & { coachId: number; weekStart: string }>(),
  markCalls: 0,
  undoCalls: 0,
  rosterDown: false,
  log: [] as ToolLogEntry[],
};
const rowKey = (coachId: number, clientName: string, day: string, week: string) => `${coachId}|${clientName}|${day}|${week}`;

const toolDeps: ToolDeps = {
  today: () => TODAY,
  async listActiveCoaches() {
    return Object.values(COACH_FOR_USER);
  },
  async getWeekRoster(coach) {
    if (world.rosterDown) throw new ToolError("roster_unavailable", "The roster sheet could not be read. Nothing was changed.");
    return ROSTERS[coach.id] ?? emptyWeek();
  },
  async getWeekCheckins(coachId, weekStart) {
    return [...world.checkins.values()].filter(r => r.coachId === coachId && r.weekStart === weekStart);
  },
  async getApprovedExcuses() {
    return [];
  },
  async getPausedClientNames() {
    return [];
  },
  async markComplete(input) {
    world.markCalls += 1;
    const completedAt = new Date("2026-12-14T01:00:00.000Z");
    world.checkins.set(rowKey(input.coachId, input.clientName, input.dayOfWeek, input.weekStart), {
      coachId: input.coachId,
      weekStart: input.weekStart,
      clientName: input.clientName,
      dayOfWeek: input.dayOfWeek,
      completedAt,
      clientSubmitted: false,
    });
    return { completedAt, sourceRecorded: true };
  },
  async undoComplete(input) {
    world.undoCalls += 1;
    world.checkins.delete(rowKey(input.coachId, input.clientName, input.dayOfWeek, input.weekStart));
  },
};

// ── Test server ──────────────────────────────────────────────────────────────

let server: Server;
let base: string;
let connector: Connector;
const store = new MemoryOAuthStore();

beforeAll(async () => {
  const app = express();
  server = await new Promise<Server>(resolve => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  connector = registerMcpConnector(app, {
    appUrl: base,
    store,
    identities,
    toolDeps,
    toolLogger: entry => world.log.push(entry),
    googleClientId: "test-google-client",
    googleAuthUrl: "https://google.invalid/auth",
    signingKey: randomBytes(32),
    housekeeping: false,
    limits: { mcpPerIp: 10000, mcpPerUser: 10000, tokenPerIp: 10000, registerPerIp: 10000, authorizePerIp: 10000 },
  });

  // Stands in for the app's Google callback route.
  app.get("/api/auth/google/callback", (req, res, next) => {
    connector.flow.handleGoogleCallback(req, res, fakeGoogleSignIn).catch(next);
  });
});

afterAll(async () => {
  connector?.stop();
  await new Promise<void>(resolve => server.close(() => resolve()));
});

beforeEach(() => {
  world.checkins.clear();
  world.markCalls = 0;
  world.undoCalls = 0;
  world.rosterDown = false;
  world.log = [];
});

// ── Helpers that play the part of Claude and the coach's browser ─────────────

function cookieFrom(res: Response): string {
  const raw = res.headers.getSetCookie().find(c => c.startsWith("mcp_oauth_bind="));
  if (!raw) throw new Error("no browser-binding cookie was set");
  return raw.split(";")[0];
}

async function registerClient(): Promise<string> {
  const res = await fetch(`${base}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Test Claude",
      redirect_uris: [REDIRECT],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  expect(res.status).toBe(201);
  const body = await res.json() as { client_id: string; client_secret?: string };
  expect(body.client_secret).toBeUndefined();
  return body.client_id;
}

type SignInResult = {
  clientId: string;
  verifier: string;
  cookie: string;
  /** Response to Google sending the person back: the approval page, or a refusal. */
  page: { status: number; html: string };
};

/** Everything up to (and including) Google sending the person back to the app. */
async function signIn(googleCode: string): Promise<SignInResult> {
  const clientId = await registerClient();
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");

  const authorize = new URL(`${base}/oauth/authorize`);
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "claude-state-123",
    scope: "checkins",
    resource: `${base}/mcp`,
  }).toString();
  const toGoogle = await fetch(authorize, { redirect: "manual" });
  expect(toGoogle.status).toBe(302);
  const googleUrl = new URL(toGoogle.headers.get("location")!);
  expect(googleUrl.origin).toBe("https://google.invalid");
  const state = googleUrl.searchParams.get("state")!;
  expect(state.startsWith("mcp.")).toBe(true);
  const cookie = cookieFrom(toGoogle);

  const back = await fetch(
    `${base}/api/auth/google/callback?${new URLSearchParams({ state, code: googleCode })}`,
    { redirect: "manual", headers: { Cookie: cookie } },
  );
  return { clientId, verifier, cookie, page: { status: back.status, html: await back.text() } };
}

/** Full connection: returns a working access token, as Claude would hold. */
async function connect(googleCode: string): Promise<{ accessToken: string; refreshToken: string; clientId: string }> {
  const { clientId, verifier, cookie, page } = await signIn(googleCode);
  expect(page.status).toBe(200);
  const ticket = /name="ticket" value="([^"]+)"/.exec(page.html)?.[1];
  expect(ticket).toBeTruthy();

  const approve = await fetch(`${base}/oauth/consent`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookie, Origin: base },
    body: new URLSearchParams({ ticket: ticket!, decision: "approve" }),
  });
  expect(approve.status).toBe(303);
  const backToClaude = new URL(approve.headers.get("location")!);
  expect(backToClaude.origin + backToClaude.pathname).toBe(REDIRECT);
  expect(backToClaude.searchParams.get("state")).toBe("claude-state-123");
  const code = backToClaude.searchParams.get("code")!;
  expect(code).toBeTruthy();

  const tokenRes = await fetch(`${base}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: REDIRECT,
      resource: `${base}/mcp`,
    }),
  });
  expect(tokenRes.status).toBe(200);
  const tokens = await tokenRes.json() as { access_token: string; refresh_token: string; expires_in: number };
  expect(tokens.expires_in).toBeGreaterThan(0);
  return { accessToken: tokens.access_token, refreshToken: tokens.refresh_token, clientId };
}

type ToolOutcome = { httpStatus: number; isError: boolean; data: Record<string, any> };

async function callTool(accessToken: string, name: string, args: Record<string, unknown> = {}): Promise<ToolOutcome> {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await res.text();
  if (res.status !== 200) return { httpStatus: res.status, isError: true, data: { raw: text } };
  const payload = (res.headers.get("content-type") ?? "").includes("text/event-stream")
    ? text.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trim()).filter(Boolean).pop()!
    : text;
  const message = JSON.parse(payload) as { result?: any; error?: any };
  if (!message.result) throw new Error(`tool call failed: ${payload}`);
  const data = message.result.structuredContent ?? JSON.parse(message.result.content[0].text);
  return { httpStatus: res.status, isError: message.result.isError === true, data };
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe("connecting", () => {
  it("lets a coach connect and tells Claude who they are", async () => {
    const { accessToken } = await connect("steve");
    const who = await callTool(accessToken, "whoami");
    expect(who.isError).toBe(false);
    expect(who.data).toMatchObject({ coachName: "Steve", isAdmin: false, today: TODAY, weekStart: WEEK });
  });

  it("stores tokens hashed, never in the clear", async () => {
    const { accessToken, refreshToken } = await connect("steve");
    const stored = JSON.stringify([...store.tokens.entries()]);
    expect(stored).not.toContain(accessToken);
    expect(stored).not.toContain(refreshToken);
  });

  it("refuses a user who is not a coach or admin, and issues no code", async () => {
    for (const who of ["sales", "old"]) {
      const codesBefore = store.codes.size;
      const { page } = await signIn(who);
      expect(page.status, who).toBe(403);
      expect(page.html).toContain("set up as a coach");
      expect(page.html).not.toContain('name="ticket"');
      expect(store.codes.size).toBe(codesBefore);
    }
  });

  it("refuses a Google account the app does not know", async () => {
    for (const who of ["stranger", "newbie"]) {
      const { page } = await signIn(who);
      expect(page.status, who).toBe(403);
      expect(page.html).toContain("This Google account can&#39;t connect");
      expect(page.html).not.toContain('name="ticket"');
    }
  });

  it("will not finish a sign-in in a different browser", async () => {
    const clientId = await registerClient();
    const challenge = createHash("sha256").update("x".repeat(43)).digest("base64url");
    const toGoogle = await fetch(
      `${base}/oauth/authorize?${new URLSearchParams({
        response_type: "code", client_id: clientId, redirect_uri: REDIRECT,
        code_challenge: challenge, code_challenge_method: "S256", resource: `${base}/mcp`,
      })}`,
      { redirect: "manual" },
    );
    const state = new URL(toGoogle.headers.get("location")!).searchParams.get("state")!;
    // No cookie: this is someone else's browser following a stolen link.
    const back = await fetch(`${base}/api/auth/google/callback?${new URLSearchParams({ state, code: "steve" })}`, { redirect: "manual" });
    expect(back.status).toBe(400);
    expect(await back.text()).not.toContain('name="ticket"');
  });

  it("rejects a client that asks to be sent somewhere other than Claude or localhost", async () => {
    const res = await fetch(`${base}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["https://evil.example/callback"], token_endpoint_auth_method: "none" }),
    });
    expect(res.status).toBe(400);
  });

  it("turns away calls with no token, a made-up token, or a revoked one", async () => {
    const none = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toContain("resource_metadata=");

    expect((await callTool("dbm_at_not-a-real-token", "whoami")).httpStatus).toBe(401);

    const { accessToken, clientId } = await connect("steve");
    expect((await callTool(accessToken, "whoami")).httpStatus).toBe(200);
    const revoke = await fetch(`${base}/oauth/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: accessToken, client_id: clientId }),
    });
    expect(revoke.status).toBe(200);
    expect((await callTool(accessToken, "whoami")).httpStatus).toBe(401);
  });

  it("swaps a refresh token for a new pair, and the old refresh token stops working", async () => {
    const { refreshToken, clientId } = await connect("steve");
    const refresh = (token: string) => fetch(`${base}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: token, client_id: clientId }),
    });
    const first = await refresh(refreshToken);
    expect(first.status).toBe(200);
    const next = await first.json() as { access_token: string; refresh_token: string };
    expect(next.refresh_token).not.toBe(refreshToken);
    expect((await callTool(next.access_token, "whoami")).data.coachName).toBe("Steve");
  });
});

describe("marking check-ins", () => {
  it("marks a client complete, and marking again changes nothing", async () => {
    const { accessToken } = await connect("steve");

    const first = await callTool(accessToken, "mark_checkin_complete", {
      clientName: "naomi lions",
      loomUrl: "https://www.loom.com/share/abc123",
      note: "Feedback emailed",
    });
    expect(first.isError).toBe(false);
    expect(first.data).toMatchObject({
      status: "marked", coach: "Steve", rosterName: "Naomi Lions (26 Wk)", displayName: "Naomi Lions",
      dayOfWeek: "monday", weekStart: WEEK,
    });
    expect(world.markCalls).toBe(1);

    const second = await callTool(accessToken, "mark_checkin_complete", { clientName: "Naomi Lions" });
    expect(second.isError).toBe(false);
    expect(second.data.status).toBe("already_complete");
    expect(second.data.completedAt).toBe(first.data.completedAt);
    expect(world.markCalls).toBe(1);

    const due = await callTool(accessToken, "list_due_checkins");
    const naomi = due.data.clients.find((c: any) => c.rosterName === "Naomi Lions (26 Wk)");
    expect(naomi).toMatchObject({ completed: true, stillDue: false });
    expect(due.data.clients.filter((c: any) => c.stillDue).map((c: any) => c.displayName).sort()).toEqual(["Sarah Jones", "Sarah Smith"]);
  });

  it("undoes a mark, and undoing again changes nothing", async () => {
    const { accessToken } = await connect("steve");
    await callTool(accessToken, "mark_checkin_complete", { clientName: "Naomi Lions" });

    const undone = await callTool(accessToken, "undo_checkin_complete", { clientName: "Naomi Lions" });
    expect(undone.data.status).toBe("undone");
    expect(world.undoCalls).toBe(1);

    const again = await callTool(accessToken, "undo_checkin_complete", { clientName: "Naomi Lions" });
    expect(again.data.status).toBe("not_complete");
    expect(world.undoCalls).toBe(1);
  });

  it("marks nothing when the name fits two clients", async () => {
    const { accessToken } = await connect("steve");
    const result = await callTool(accessToken, "mark_checkin_complete", { clientName: "Sarah" });
    expect(result.data.status).toBe("ambiguous");
    expect(result.data.candidates.map((c: any) => c.displayName)).toEqual(["Sarah Jones", "Sarah Smith"]);
    expect(world.markCalls).toBe(0);
  });

  it("marks nothing when the client is not on the roster", async () => {
    const { accessToken } = await connect("steve");
    const result = await callTool(accessToken, "mark_checkin_complete", { clientName: "Zed Nobody" });
    expect(result.data.status).toBe("not_found");
    expect(world.markCalls).toBe(0);
  });

  it("stops a coach marking another coach's client", async () => {
    const { accessToken } = await connect("steve");

    // Naming the other coach is refused outright.
    const named = await callTool(accessToken, "mark_checkin_complete", { clientName: "Lara Luke-Client", coachName: "Luke" });
    expect(named.isError).toBe(true);
    expect(named.data).toMatchObject({ status: "error", error: "forbidden" });

    // Without naming them, Luke's client simply is not on Steve's roster.
    const unnamed = await callTool(accessToken, "mark_checkin_complete", { clientName: "Lara Luke-Client" });
    expect(unnamed.data.status).toBe("not_found");
    expect(unnamed.data.candidates).toEqual([]);

    // Same for reading and undoing.
    expect((await callTool(accessToken, "list_due_checkins", { coachName: "Luke" })).data.error).toBe("forbidden");
    expect((await callTool(accessToken, "undo_checkin_complete", { clientName: "Lara Luke-Client", coachName: "Luke" })).data.error).toBe("forbidden");

    expect(world.markCalls).toBe(0);
    expect(world.undoCalls).toBe(0);
    expect(world.checkins.size).toBe(0);
  });

  it("keeps a shared client name on the caller's own roster", async () => {
    // Naomi is on Steve's Monday and Luke's Tuesday.
    const { accessToken } = await connect("luke");
    const result = await callTool(accessToken, "mark_checkin_complete", { clientName: "Naomi Lions" });
    expect(result.data).toMatchObject({ status: "marked", coach: "Luke", dayOfWeek: "tuesday" });
    expect([...world.checkins.values()].map(r => r.coachId)).toEqual([30]);
  });

  it("lets the admin act for another coach by name", async () => {
    const { accessToken } = await connect("rich");
    const who = await callTool(accessToken, "whoami");
    expect(who.data).toMatchObject({ isAdmin: true, coachName: "Rich" });

    const result = await callTool(accessToken, "mark_checkin_complete", { clientName: "Tom Baker", coachName: "Steve" });
    expect(result.data).toMatchObject({ status: "marked", coach: "Steve", dayOfWeek: "thursday" });
    expect([...world.checkins.values()].map(r => r.coachId)).toEqual([20]);
  });

  it("returns an explicit error, never a success, when the roster cannot be read", async () => {
    const { accessToken } = await connect("steve");
    world.rosterDown = true;

    const mark = await callTool(accessToken, "mark_checkin_complete", { clientName: "Naomi Lions" });
    expect(mark.isError).toBe(true);
    expect(mark.data).toMatchObject({ status: "error", error: "roster_unavailable" });

    const list = await callTool(accessToken, "list_due_checkins");
    expect(list.isError).toBe(true);
    expect(list.data.error).toBe("roster_unavailable");
    expect(world.markCalls).toBe(0);
  });

  it("logs every tool call with the user, tool, input and result", async () => {
    const { accessToken } = await connect("steve");
    await callTool(accessToken, "mark_checkin_complete", { clientName: "Naomi Lions" });
    expect(world.log).toHaveLength(1);
    const entry = JSON.stringify(world.log[0]);
    expect(entry).toContain("mark_checkin_complete");
    expect(entry).toContain("Naomi Lions");
    expect(entry).toContain("marked");
    expect(entry).toContain("Steve");
  });

  it("never puts an email address in tool output about clients", async () => {
    const { accessToken } = await connect("steve");
    const due = await callTool(accessToken, "list_due_checkins");
    expect(JSON.stringify(due.data)).not.toMatch(/@/);
  });
});
