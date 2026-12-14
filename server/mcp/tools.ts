/**
 * The four tools Claude can call on the Databite coach connector.
 *
 *   whoami                  who is signed in
 *   list_due_checkins       a coach's roster for a day, with status
 *   mark_checkin_complete   mark one client's check-in complete
 *   undo_checkin_complete   undo a completion
 *
 * Who the caller is always comes from their sign-in token (the identity passed
 * in here). A coach name sent by the caller is never proof of anything: for a
 * coach it is refused unless it is their own name, and only an admin may use
 * it to act for another coach.
 *
 * Everything that touches the roster sheet or the database goes through
 * ToolDeps, so the rules in this file can be tested without either.
 */

import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/server";

import { CLIENT_CHECKINS_EPOCH } from "../../shared/const";
import { getDayKey, getMonday } from "../melbourneDates";
import type { ConnectorIdentity } from "./identity";
import { displayNameFor, matchClientName, type Candidate, type RosterEntry } from "./nameMatch";

export const WEEK_DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday"] as const;
export type WeekDay = (typeof WEEK_DAYS)[number];

export type CoachRef = { id: number; name: string };
export type WeekRoster = Record<WeekDay, string[]>;

export type CheckinRow = {
  clientName: string;
  dayOfWeek: string;
  completedAt: Date | null;
  clientSubmitted: boolean;
};

export type CheckinTarget = {
  coachId: number;
  coachName: string;
  clientName: string;
  dayOfWeek: WeekDay;
  weekStart: string;
};

export interface ToolDeps {
  /** Today in Australia/Melbourne, YYYY-MM-DD. */
  today(): string;
  listActiveCoaches(): Promise<CoachRef[]>;
  /**
   * The coach's roster for a week, as the roster page shows it. Must throw a
   * ToolError("roster_unavailable") when the roster source cannot be read. It
   * must never return an empty roster to stand in for a failure.
   */
  getWeekRoster(coach: CoachRef, weekStart: string): Promise<WeekRoster>;
  getWeekCheckins(coachId: number, weekStart: string): Promise<CheckinRow[]>;
  getApprovedExcuses(coachId: number, weekStart: string): Promise<{ clientName: string; dayOfWeek: string }[]>;
  getPausedClientNames(coachId: number): Promise<string[]>;
  /** Runs the same code as the app's "complete" button, then records that it came from Claude. */
  markComplete(input: CheckinTarget & { userId: number; loomUrl: string | null; note: string | null }): Promise<{
    completedAt: Date;
    sourceRecorded: boolean;
  }>;
  /** Runs the same code as the app's "undo" button. */
  undoComplete(input: CheckinTarget): Promise<void>;
}

export type ToolErrorCode =
  | "forbidden"
  | "invalid_input"
  | "roster_unavailable"
  | "database_unavailable"
  | "not_signed_in"
  | "internal";

/** An explicit failure. Reported to Claude as an error, never as a success. */
export class ToolError extends Error {
  constructor(
    readonly code: ToolErrorCode,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "ToolError";
  }
}

type Output = Record<string, unknown>;

// ─── Small helpers ────────────────────────────────────────────────────────────

function fold(value: string): string {
  return value.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
}

function isValidDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T12:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

const MELBOURNE_TIME = new Intl.DateTimeFormat("en-AU", {
  timeZone: "Australia/Melbourne",
  weekday: "short",
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

function timeFields(prefix: string, value: Date | null): Output {
  return {
    [prefix]: value ? value.toISOString() : null,
    [`${prefix}Melbourne`]: value ? MELBOURNE_TIME.format(value) : null,
  };
}

/** One write at a time per client, day and week, so two calls cannot both think they marked it. */
const locks = new Map<string, Promise<unknown>>();
async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(fn);
  const tail = run.catch(() => undefined);
  locks.set(key, tail);
  try {
    return await run;
  } finally {
    if (locks.get(key) === tail) locks.delete(key);
  }
}

// ─── Which coach is this call for ─────────────────────────────────────────────

/**
 * The coach a call acts on. Without coachName it is the signed-in user's own
 * coach profile. Only an admin may name a different coach.
 */
export async function resolveActingCoach(
  identity: ConnectorIdentity,
  deps: ToolDeps,
  coachNameArg: string | undefined,
): Promise<CoachRef> {
  const own = identity.coachId != null && identity.coachName != null
    ? { id: identity.coachId, name: identity.coachName }
    : null;
  const requested = coachNameArg?.trim();

  if (!requested) {
    if (own) return own;
    const coaches = await deps.listActiveCoaches();
    throw new ToolError(
      "invalid_input",
      "Your account is an admin with no coach profile of its own, so coachName is required.",
      { coaches: coaches.map(c => c.name) },
    );
  }

  if (own && fold(own.name) === fold(requested)) return own;

  if (!identity.isAdmin) {
    throw new ToolError(
      "forbidden",
      "You can only see and change your own roster. Leave coachName out.",
    );
  }

  const coaches = await deps.listActiveCoaches();
  const wanted = fold(requested);
  let found = coaches.filter(c => fold(c.name) === wanted);
  if (found.length === 0) {
    // "Steve Ellul" for a coach stored as "Steve", or the other way round.
    found = coaches.filter(c => {
      const name = fold(c.name);
      return name.startsWith(`${wanted} `) || wanted.startsWith(`${name} `);
    });
  }
  if (found.length !== 1) {
    throw new ToolError(
      "invalid_input",
      found.length === 0
        ? `No active coach is called "${requested}".`
        : `More than one active coach matches "${requested}".`,
      { coaches: coaches.map(c => c.name) },
    );
  }
  return found[0];
}

// ─── Reading a week ───────────────────────────────────────────────────────────

type ClientStatus = {
  rosterName: string;
  displayName: string;
  dayOfWeek: WeekDay;
  weekStart: string;
  completed: boolean;
  completedAt: string | null;
  completedAtMelbourne: string | null;
  clientSubmitted: boolean;
  excused: boolean;
  paused: boolean;
  stillDue: boolean;
};

type WeekView = {
  roster: WeekRoster;
  checkins: Map<string, CheckinRow>;
  byDay: Record<WeekDay, ClientStatus[]>;
};

const checkinKey = (clientName: string, day: string) => `${clientName}|${day}`;

/** Load a coach's week and work out each client's status the same way the roster page does. */
async function loadWeek(deps: ToolDeps, coach: CoachRef, weekStart: string): Promise<WeekView> {
  const roster = await deps.getWeekRoster(coach, weekStart);
  const [rows, excuses, paused] = await Promise.all([
    deps.getWeekCheckins(coach.id, weekStart),
    deps.getApprovedExcuses(coach.id, weekStart),
    deps.getPausedClientNames(coach.id),
  ]);

  const checkins = new Map<string, CheckinRow>();
  for (const row of rows) checkins.set(checkinKey(row.clientName, row.dayOfWeek), row);
  const pausedNames = new Set(paused);

  const byDay = {} as Record<WeekDay, ClientStatus[]>;
  for (const day of WEEK_DAYS) {
    byDay[day] = (roster[day] ?? []).map(rosterName => {
      const row = checkins.get(checkinKey(rosterName, day));
      const completedAt = row?.completedAt ?? null;
      const excused = excuses.some(e =>
        e.dayOfWeek === day
        && (e.clientName === rosterName || e.clientName.startsWith(rosterName) || rosterName.startsWith(e.clientName)));
      const isPaused = pausedNames.has(rosterName);
      return {
        rosterName,
        displayName: displayNameFor(rosterName),
        dayOfWeek: day,
        weekStart,
        completed: completedAt != null,
        completedAt: completedAt ? completedAt.toISOString() : null,
        completedAtMelbourne: completedAt ? MELBOURNE_TIME.format(completedAt) : null,
        clientSubmitted: !!row?.clientSubmitted,
        excused,
        paused: isPaused,
        stillDue: completedAt == null && !excused && !isPaused,
      };
    });
  }
  return { roster, checkins, byDay };
}

function countsFor(clients: ClientStatus[]) {
  return {
    total: clients.length,
    completed: clients.filter(c => c.completed).length,
    clientSubmitted: clients.filter(c => c.clientSubmitted).length,
    excused: clients.filter(c => c.excused).length,
    paused: clients.filter(c => c.paused).length,
    outstanding: clients.filter(c => c.stillDue).length,
  };
}

function rosterEntries(roster: WeekRoster): RosterEntry[] {
  const days = new Map<string, string[]>();
  for (const day of WEEK_DAYS) {
    for (const name of roster[day] ?? []) {
      const list = days.get(name) ?? [];
      if (!list.includes(day)) list.push(day);
      days.set(name, list);
    }
  }
  return [...days.entries()].map(([rosterName, list]) => ({ rosterName, days: list }));
}

// ─── whoami ───────────────────────────────────────────────────────────────────

export async function runWhoami(identity: ConnectorIdentity, deps: ToolDeps): Promise<Output> {
  const today = deps.today();
  const output: Output = {
    name: identity.userName,
    email: identity.email,
    coachName: identity.coachName,
    isAdmin: identity.isAdmin,
    today,
    weekStart: getMonday(today),
    timezone: "Australia/Melbourne",
  };
  if (identity.isAdmin) {
    output.coaches = (await deps.listActiveCoaches()).map(c => c.name);
  }
  return output;
}

// ─── list_due_checkins ────────────────────────────────────────────────────────

export type ListDueArgs = { date?: string; coachName?: string };

export async function runListDue(identity: ConnectorIdentity, deps: ToolDeps, args: ListDueArgs): Promise<Output> {
  const coach = await resolveActingCoach(identity, deps, args.coachName);
  const date = args.date?.trim() || deps.today();
  if (!isValidDate(date)) {
    throw new ToolError("invalid_input", `date must be a real date written as YYYY-MM-DD. Got "${date}".`);
  }
  if (date < CLIENT_CHECKINS_EPOCH) {
    throw new ToolError("invalid_input", `The roster only goes back to ${CLIENT_CHECKINS_EPOCH}.`);
  }

  const weekStart = getMonday(date);
  const dayOfWeek = getDayKey(date) as WeekDay | null;
  const week = await loadWeek(deps, coach, weekStart);
  const clients = dayOfWeek ? week.byDay[dayOfWeek] : [];

  const weekSummary = {} as Record<WeekDay, ReturnType<typeof countsFor>>;
  for (const day of WEEK_DAYS) weekSummary[day] = countsFor(week.byDay[day]);

  const output: Output = {
    coach: coach.name,
    date,
    dayOfWeek,
    weekStart,
    isWeekend: dayOfWeek == null,
    clients,
    counts: countsFor(clients),
    weekSummary,
  };
  if (dayOfWeek == null) {
    output.message = "That date is a weekend, so no check-ins are due. weekSummary covers Monday to Friday of that week.";
  }
  return output;
}

// ─── mark / undo ──────────────────────────────────────────────────────────────

export type TargetArgs = {
  clientName: string;
  dayOfWeek?: WeekDay;
  weekStart?: string;
  coachName?: string;
};
export type MarkArgs = TargetArgs & { loomUrl?: string; note?: string };

const MAX_CLIENT_NAME = 200;
const MAX_LOOM_URL = 500;
const MAX_NOTE = 1000;

function resolveWeekStart(deps: ToolDeps, weekStartArg: string | undefined): string {
  const currentWeek = getMonday(deps.today());
  const weekStart = weekStartArg?.trim();
  if (!weekStart) return currentWeek;
  if (!isValidDate(weekStart)) {
    throw new ToolError("invalid_input", `weekStart must be a real date written as YYYY-MM-DD. Got "${weekStart}".`);
  }
  if (getMonday(weekStart) !== weekStart) {
    throw new ToolError(
      "invalid_input",
      `weekStart must be a Monday. ${weekStart} is not. The Monday of that week is ${getMonday(weekStart)}.`,
    );
  }
  if (weekStart > currentWeek) {
    throw new ToolError("invalid_input", `weekStart ${weekStart} is in the future. The current week starts ${currentWeek}.`);
  }
  if (weekStart < CLIENT_CHECKINS_EPOCH) {
    throw new ToolError("invalid_input", `The roster only goes back to ${CLIENT_CHECKINS_EPOCH}.`);
  }
  return weekStart;
}

function candidateList(candidates: Candidate[]) {
  return candidates.map(c => ({ rosterName: c.rosterName, displayName: c.displayName, days: c.days }));
}

type Resolved =
  | { ok: true; coach: CoachRef; weekStart: string; week: WeekView; status: ClientStatus }
  | { ok: false; output: Output };

/** Shared by mark and undo: find the one roster client and day the call means, or explain why not. */
async function resolveTarget(identity: ConnectorIdentity, deps: ToolDeps, args: TargetArgs): Promise<Resolved> {
  const clientName = (args.clientName ?? "").trim();
  if (!clientName) throw new ToolError("invalid_input", "clientName is required.");
  if (clientName.length > MAX_CLIENT_NAME) throw new ToolError("invalid_input", "clientName is too long.");
  if (args.dayOfWeek != null && !WEEK_DAYS.includes(args.dayOfWeek)) {
    throw new ToolError("invalid_input", `dayOfWeek must be one of ${WEEK_DAYS.join(", ")}.`);
  }

  const coach = await resolveActingCoach(identity, deps, args.coachName);
  const weekStart = resolveWeekStart(deps, args.weekStart);
  const week = await loadWeek(deps, coach, weekStart);
  const match = matchClientName(clientName, rosterEntries(week.roster));
  const base = { coach: coach.name, weekStart, requestedClientName: clientName };

  if (match.kind === "ambiguous") {
    return {
      ok: false,
      output: {
        status: "ambiguous",
        ...base,
        message: `More than one client on ${coach.name}'s roster matches "${clientName}". Nothing was changed. Ask which one is meant, then call again with that client's exact rosterName.`,
        candidates: candidateList(match.candidates),
      },
    };
  }
  if (match.kind === "not_found") {
    return {
      ok: false,
      output: {
        status: "not_found",
        ...base,
        message: match.candidates.length > 0
          ? `No client on ${coach.name}'s roster for the week of ${weekStart} is called "${clientName}". Nothing was changed. The full name is needed. Close matches are listed in candidates.`
          : `No client on ${coach.name}'s roster for the week of ${weekStart} is called "${clientName}". Nothing was changed.`,
        candidates: candidateList(match.candidates),
      },
    };
  }

  const days = match.days as WeekDay[];
  let day: WeekDay;
  if (args.dayOfWeek) {
    if (!days.includes(args.dayOfWeek)) {
      return {
        ok: false,
        output: {
          status: "not_found",
          ...base,
          message: `${match.displayName} is not on the roster for ${args.dayOfWeek} in the week of ${weekStart}. Nothing was changed. Their roster day is listed in candidates.`,
          candidates: candidateList([match]),
        },
      };
    }
    day = args.dayOfWeek;
  } else if (days.length === 1) {
    day = days[0];
  } else {
    return {
      ok: false,
      output: {
        status: "ambiguous",
        ...base,
        message: `${match.displayName} is on the roster on more than one day this week. Nothing was changed. Call again with dayOfWeek set to the right day.`,
        rosterName: match.rosterName,
        displayName: match.displayName,
        days,
        candidates: candidateList([match]),
      },
    };
  }

  const status = week.byDay[day].find(c => c.rosterName === match.rosterName);
  if (!status) throw new ToolError("internal", "The roster changed while this was being checked. Nothing was changed. Try again.");
  return { ok: true, coach, weekStart, week, status };
}

function validateLoomUrl(value: string | undefined): string | null {
  const loomUrl = value?.trim();
  if (!loomUrl) return null;
  if (loomUrl.length > MAX_LOOM_URL) throw new ToolError("invalid_input", "loomUrl is too long.");
  let url: URL;
  try {
    url = new URL(loomUrl);
  } catch {
    throw new ToolError("invalid_input", "loomUrl must be a full web address starting with https://.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new ToolError("invalid_input", "loomUrl must be a full web address starting with https://.");
  }
  return url.href;
}

export async function runMark(identity: ConnectorIdentity, deps: ToolDeps, args: MarkArgs): Promise<Output> {
  const loomUrl = validateLoomUrl(args.loomUrl);
  const note = args.note?.trim() || null;
  if (note && note.length > MAX_NOTE) throw new ToolError("invalid_input", `note must be ${MAX_NOTE} characters or fewer.`);

  const first = await resolveTarget(identity, deps, args);
  if (!first.ok) return first.output;
  const { coach, weekStart } = first;
  const { rosterName, dayOfWeek } = first.status;

  return withLock(`${coach.id}|${rosterName}|${dayOfWeek}|${weekStart}`, async () => {
    // Read the row again inside the lock, so a second call waits and then sees the first one's mark.
    const rows = await deps.getWeekCheckins(coach.id, weekStart);
    const existing = rows.find(r => r.clientName === rosterName && r.dayOfWeek === dayOfWeek);
    const target = {
      coach: coach.name,
      rosterName,
      displayName: first.status.displayName,
      dayOfWeek,
      weekStart,
    };

    if (existing?.completedAt) {
      return {
        status: "already_complete",
        ...target,
        ...timeFields("completedAt", existing.completedAt),
        message: `${first.status.displayName} was already marked complete. Nothing was changed.`,
      };
    }

    const warnings: string[] = [];
    if (first.status.paused) warnings.push("This client is paused on the roster. The check-in was marked anyway.");
    if (first.status.excused) warnings.push("This client was excused for this day. The check-in was marked anyway.");

    const result = await deps.markComplete({
      coachId: coach.id,
      coachName: coach.name,
      clientName: rosterName,
      dayOfWeek,
      weekStart,
      userId: identity.userId,
      loomUrl,
      note,
    });
    if (!result.sourceRecorded) {
      warnings.push("The check-in is marked complete, but the Loom link and note could not be saved against it.");
    }

    const output: Output = {
      status: "marked",
      ...target,
      ...timeFields("completedAt", result.completedAt),
      recordedAsFromClaude: result.sourceRecorded,
      loomUrl: result.sourceRecorded ? loomUrl : null,
      note: result.sourceRecorded ? note : null,
    };
    if (warnings.length > 0) output.warnings = warnings;
    return output;
  });
}

export async function runUndo(identity: ConnectorIdentity, deps: ToolDeps, args: TargetArgs): Promise<Output> {
  const first = await resolveTarget(identity, deps, args);
  if (!first.ok) return first.output;
  const { coach, weekStart } = first;
  const { rosterName, dayOfWeek } = first.status;

  return withLock(`${coach.id}|${rosterName}|${dayOfWeek}|${weekStart}`, async () => {
    const rows = await deps.getWeekCheckins(coach.id, weekStart);
    const existing = rows.find(r => r.clientName === rosterName && r.dayOfWeek === dayOfWeek);
    const target = {
      coach: coach.name,
      rosterName,
      displayName: first.status.displayName,
      dayOfWeek,
      weekStart,
    };

    if (!existing?.completedAt) {
      return {
        status: "not_complete",
        ...target,
        message: `${first.status.displayName} was not marked complete, so there was nothing to undo.`,
      };
    }

    await deps.undoComplete({
      coachId: coach.id,
      coachName: coach.name,
      clientName: rosterName,
      dayOfWeek,
      weekStart,
    });
    return {
      status: "undone",
      ...target,
      ...timeFields("previousCompletedAt", existing.completedAt),
    };
  });
}

// ─── The MCP server ───────────────────────────────────────────────────────────

export type ToolLogEntry = {
  user: string | null;
  userId: number | null;
  coach: string | null;
  tool: string;
  input: unknown;
  result: unknown;
};
export type ToolLogger = (entry: ToolLogEntry) => void;

const MAX_LOGGED_RESULT = 2000;

/** One line per tool call in the server logs. */
export const consoleToolLogger: ToolLogger = entry => {
  const result = JSON.stringify(entry.result) ?? "null";
  const line = {
    ...entry,
    result: result.length > MAX_LOGGED_RESULT ? `${result.slice(0, MAX_LOGGED_RESULT)}...(truncated)` : entry.result,
  };
  console.log(`[mcp] tool_call ${JSON.stringify(line)}`);
};

function errorOutput(err: unknown): Output {
  if (err instanceof ToolError) {
    return { status: "error", error: err.code, message: err.message, ...err.extra };
  }
  console.error("[mcp] tool_error", err);
  return {
    status: "error",
    error: "internal",
    message: "The server hit an unexpected error, so this is not confirmed as done. Call list_due_checkins to see the current state before trying again.",
  };
}

const SERVER_INSTRUCTIONS = [
  "Databite coach roster. Use it to see which client check-ins are due and to mark a check-in complete once the coach's feedback has been sent to the client.",
  "The signed-in coach is fixed by their sign-in. Leave coachName out unless the user is an admin acting for another coach.",
  "Dates and weeks are in Australia/Melbourne. A week is identified by its Monday (weekStart, YYYY-MM-DD).",
  "Only treat a check-in as marked when the result status is \"marked\" or \"already_complete\". On \"ambiguous\" or \"not_found\" nothing was changed: show the candidates and ask the user which client they mean. On status \"error\" nothing is confirmed: tell the user.",
].join(" ");

const DAY_SCHEMA = z.enum(WEEK_DAYS);
const COACH_NAME_SCHEMA = z.string().max(100).optional()
  .describe("Admins only: act for this coach instead of yourself. Coaches must leave this out. It is never used to decide who you are.");

/**
 * Build the MCP server for one request. `identity` comes from the verified
 * sign-in token and nothing else.
 */
export function buildMcpServer(
  identity: ConnectorIdentity | null,
  deps: ToolDeps,
  log: ToolLogger = consoleToolLogger,
): McpServer {
  const server = new McpServer(
    { name: "databite-coach", title: "Databite Coach", version: "1.0.0" },
    { instructions: SERVER_INSTRUCTIONS },
  );

  const run = async (
    tool: string,
    input: unknown,
    handler: (who: ConnectorIdentity) => Promise<Output>,
  ) => {
    let output: Output;
    let isError = false;
    try {
      if (!identity) throw new ToolError("not_signed_in", "This request is not signed in. Reconnect the connector in Claude.");
      output = await handler(identity);
    } catch (err) {
      output = errorOutput(err);
      isError = true;
    }
    log({
      user: identity?.userName ?? null,
      userId: identity?.userId ?? null,
      coach: identity?.coachName ?? null,
      tool,
      input,
      result: output,
    });
    return {
      content: [{ type: "text" as const, text: JSON.stringify(output, null, 2) }],
      structuredContent: output,
      ...(isError ? { isError: true } : {}),
    };
  };

  server.registerTool(
    "whoami",
    {
      title: "Who am I signed in as",
      description:
        "Returns the signed-in Databite user: name, their coach name, whether they are an admin, and today's date and week start in Australia/Melbourne. Admins also get the list of coach names. Read-only.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async args => run("whoami", args, who => runWhoami(who, deps)),
  );

  server.registerTool(
    "list_due_checkins",
    {
      title: "List check-ins due",
      description:
        "Lists the signed-in coach's roster clients for one day (default today, Australia/Melbourne) with each client's status: completed (with the time), clientSubmitted, excused, paused, and stillDue. Each client has a rosterName, which is the exact name to pass to mark_checkin_complete. Also returns counts for every other day of that week. Read-only. Contains client names only, never contact details.",
      inputSchema: z.object({
        date: z.string().max(10).optional()
          .describe("Day to list, as YYYY-MM-DD. Defaults to today in Australia/Melbourne."),
        coachName: COACH_NAME_SCHEMA,
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async args => run("list_due_checkins", args, who => runListDue(who, deps, args)),
  );

  server.registerTool(
    "mark_checkin_complete",
    {
      title: "Mark a check-in complete",
      description:
        "Marks one client's check-in complete on the signed-in coach's roster, exactly as if the coach had tapped the button in the app. Call it after the check-in feedback has been sent to the client. Pass the client's full name, ideally the rosterName from list_due_checkins. A first name alone, or a name that fits more than one client, marks nothing and returns status \"ambiguous\" or \"not_found\" with candidates. Safe to repeat: if the check-in is already complete it returns \"already_complete\" and changes nothing. Result status is one of: marked, already_complete, ambiguous, not_found, error.",
      inputSchema: z.object({
        clientName: z.string().min(1).max(MAX_CLIENT_NAME)
          .describe("The client's full name. Best is the exact rosterName from list_due_checkins."),
        dayOfWeek: DAY_SCHEMA.optional()
          .describe("Roster day to mark. Leave out to use the client's roster day for that week. Needed only if the client is on more than one day."),
        weekStart: z.string().max(10).optional()
          .describe("Monday of the week, as YYYY-MM-DD. Defaults to the current week. Pass it for a past week. Future weeks are refused."),
        loomUrl: z.string().max(MAX_LOOM_URL).optional()
          .describe("Link to the Loom feedback video that was sent, if there is one."),
        note: z.string().max(MAX_NOTE).optional()
          .describe("Short note to keep with the completion, for example \"Feedback emailed by Claude\"."),
        coachName: COACH_NAME_SCHEMA,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async args => run("mark_checkin_complete", args, who => runMark(who, deps, args)),
  );

  server.registerTool(
    "undo_checkin_complete",
    {
      title: "Undo a completed check-in",
      description:
        "Removes the complete mark from one client's check-in on the signed-in coach's roster, exactly as the undo button in the app does. Use it only to fix a check-in that was marked by mistake. Same name matching as mark_checkin_complete. Result status is one of: undone, not_complete, ambiguous, not_found, error.",
      inputSchema: z.object({
        clientName: z.string().min(1).max(MAX_CLIENT_NAME)
          .describe("The client's full name. Best is the exact rosterName from list_due_checkins."),
        dayOfWeek: DAY_SCHEMA.optional()
          .describe("Roster day to undo. Leave out to use the client's roster day for that week."),
        weekStart: z.string().max(10).optional()
          .describe("Monday of the week, as YYYY-MM-DD. Defaults to the current week."),
        coachName: COACH_NAME_SCHEMA,
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async args => run("undo_checkin_complete", args, who => runUndo(who, deps, args)),
  );

  return server;
}
