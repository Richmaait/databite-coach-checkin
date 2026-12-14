/**
 * Shared roster + check-in completion logic.
 *
 * These functions hold the bodies that used to live inline in the tRPC router
 * (performance.rosterForCoach, clientCheckins.markComplete and
 * clientCheckins.undoComplete). The router now calls them, and so does the
 * Claude connector, so a mark made from Claude runs the exact same code as a
 * coach tapping the button in the app.
 */

import { TRPCError } from "@trpc/server";
import { eq, and, sql } from "drizzle-orm";

import { getDb } from "./db";
import { fetchRosterForCoach, fetchRawRosterForCoach, type DayKey } from "./rosterUtils";
import { DAYS } from "../shared/const";
import { coaches, clientCheckIns, rosterClientStarts, rosterDayOverrides } from "../drizzle/schema";
import { getTodayMelbourne, getMonday } from "./melbourneDates";

/** Require db or throw. */
async function requireDb() {
  const db = await getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Database unavailable" });
  return db;
}

/** Get roster for a coach (from Google Sheets). Accepts coachName or coachId. */
export async function getWeekRosterForCoach(input: {
  coachName?: string;
  coachId?: number;
  weekStart?: string;
}) {
  const db = await requireDb();
  let coachName = input.coachName;
  let coachId = input.coachId;
  if (!coachName && coachId) {
    const [coach] = await db.select().from(coaches).where(eq(coaches.id, coachId)).limit(1);
    if (!coach) throw new TRPCError({ code: "NOT_FOUND", message: "Coach not found" });
    coachName = coach.name;
  } else if (coachName && !coachId) {
    const [coach] = await db.select().from(coaches).where(eq(coaches.name, coachName)).limit(1);
    if (coach) coachId = coach.id;
  }
  if (!coachName) throw new TRPCError({ code: "BAD_REQUEST", message: "coachName or coachId required" });
  const roster = await fetchRosterForCoach(coachName);
  const rawRoster = await fetchRawRosterForCoach(coachName);

  // Apply per-week day overrides
  if (input.weekStart && coachId) {
    const overrides = await db.select().from(rosterDayOverrides)
      .where(and(eq(rosterDayOverrides.coachId, coachId), eq(rosterDayOverrides.weekStart, input.weekStart)));
    for (const ov of overrides) {
      // Remove from any current day
      for (const d of DAYS) {
        roster[d] = (roster[d] ?? []).filter(c => c !== ov.clientName);
        rawRoster[d] = (rawRoster[d] ?? []).filter(c => {
          const cleaned = c.replace(/\s*\(.*?\)\s*/g, "").replace(/\*+$/, "").trim();
          return cleaned !== ov.clientName;
        });
      }
      // Add to new day
      const newDay = ov.dayOfWeek as DayKey;
      if (!roster[newDay].includes(ov.clientName)) roster[newDay].push(ov.clientName);
    }
  }

  // ── Historical roster filter ──────────────────────────────────────────
  // When viewing a past week, hide clients who weren't on the roster yet.
  // "First seen" for a client is derived from the earliest clientCheckIns
  // row (submitted OR completed) for this coach + client on any day.
  // Manual overrides in rosterClientStarts (per client+day) take priority.
  if (input.weekStart && coachId) {
    const currentMon = getMonday(getTodayMelbourne());
    // Only filter for PAST weeks — current & future always show everyone
    if (input.weekStart < currentMon) {
      const rows = await db
        .select({ clientName: clientCheckIns.clientName, weekStart: clientCheckIns.weekStart })
        .from(clientCheckIns)
        .where(eq(clientCheckIns.coachId, coachId));
      const firstSeenFromCheckins = new Map<string, string>();
      for (const r of rows) {
        const cur = firstSeenFromCheckins.get(r.clientName);
        if (!cur || r.weekStart < cur) firstSeenFromCheckins.set(r.clientName, r.weekStart);
      }
      // Manual override table wins if present
      const startOverrides = await db
        .select({ clientName: rosterClientStarts.clientName, firstWeekStart: rosterClientStarts.firstWeekStart })
        .from(rosterClientStarts)
        .where(eq(rosterClientStarts.coachId, coachId));
      const firstSeenOverride = new Map<string, string>();
      for (const s of startOverrides) {
        const cur = firstSeenOverride.get(s.clientName);
        if (!cur || s.firstWeekStart < cur) firstSeenOverride.set(s.clientName, s.firstWeekStart);
      }
      const firstSeen = (name: string): string | null => {
        const ov = firstSeenOverride.get(name);
        if (ov) return ov;
        const fromChecks = firstSeenFromCheckins.get(name);
        return fromChecks ?? null; // null = never seen → treat as brand new
      };
      for (const d of DAYS) {
        roster[d] = (roster[d] ?? []).filter(name => {
          const seen = firstSeen(name);
          if (seen == null) return false;      // never had activity → not on roster for any past week
          return seen <= input.weekStart!;      // only show if first-seen week is <= viewed week
        });
        rawRoster[d] = (rawRoster[d] ?? []).filter(rawName => {
          const cleaned = rawName.replace(/\s*\(.*?\)\s*/g, "").replace(/\*+$/, "").trim();
          const seen = firstSeen(cleaned);
          if (seen == null) return false;
          return seen <= input.weekStart!;
        });
      }
    }
  }

  // Build a map of clean name → raw name for clients with dates/tags
  const rawNameMap: Record<string, string> = {};
  for (const day of DAYS) {
    const clean = roster[day] ?? [];
    const raw = rawRoster[day] ?? [];
    for (const rawName of raw) {
      const cleaned = rawName.replace(/\s*\(.*?\)\s*/g, "").replace(/\*+$/, "").trim();
      if (cleaned !== rawName.trim() && clean.includes(cleaned)) {
        rawNameMap[cleaned] = rawName;
      } else if (clean.includes(rawName.trim()) && /\(/.test(rawName)) {
        // Roster name kept its tags as the key (e.g. "Ami Rensen (26 Wk) 25 Jan") —
        // map it to itself so the coach app can still read its finish date.
        rawNameMap[rawName.trim()] = rawName;
      }
    }
  }
  const allClients = new Set<string>();
  for (const day of DAYS) {
    for (const c of roster[day] ?? []) allClients.add(c);
  }
  return { ...roster, clients: [...allClients].sort(), rawNameMap };
}

export type CheckinKey = {
  coachId: number;
  clientName: string;
  dayOfWeek: "monday" | "tuesday" | "wednesday" | "thursday" | "friday";
  weekStart: string;
};

/** Mark a client check-in as completed. */
export async function markCheckinComplete(
  input: CheckinKey & { coachName: string },
  completedByUserId: number,
): Promise<{ id: number }> {
  const db = await requireDb();

  // Upsert: check if row exists
  const existing = await db
    .select()
    .from(clientCheckIns)
    .where(
      and(
        eq(clientCheckIns.coachId, input.coachId),
        eq(clientCheckIns.clientName, input.clientName),
        eq(clientCheckIns.dayOfWeek, input.dayOfWeek),
        eq(clientCheckIns.weekStart, input.weekStart),
      ),
    )
    .limit(1);

  if (existing.length > 0) {
    await db
      .update(clientCheckIns)
      .set({
        completedAt: new Date(),
        completedByUserId,
      })
      .where(eq(clientCheckIns.id, existing[0].id));
    return { id: existing[0].id };
  }

  const [result] = await db.insert(clientCheckIns).values({
    coachId: input.coachId,
    coachName: input.coachName,
    clientName: input.clientName,
    dayOfWeek: input.dayOfWeek,
    weekStart: input.weekStart,
    completedAt: new Date(),
    completedByUserId,
  });
  return { id: result.insertId };
}

/** Undo a completion. */
export async function undoCheckinComplete(input: CheckinKey): Promise<{ success: true }> {
  const db = await requireDb();

  await db
    .update(clientCheckIns)
    .set({
      completedAt: null,
      completedByUserId: 0,
    })
    .where(
      and(
        eq(clientCheckIns.coachId, input.coachId),
        eq(clientCheckIns.clientName, input.clientName),
        eq(clientCheckIns.dayOfWeek, input.dayOfWeek),
        eq(clientCheckIns.weekStart, input.weekStart),
      ),
    );

  // The Claude connector records where a mark came from in three extra
  // columns (see ensureConnectorSchema in db.ts). Clear them when the mark is
  // undone so a later mark from the app is not labelled as coming from Claude.
  // Best effort only: the undo above has already succeeded and must never fail
  // because of this.
  try {
    await db.execute(sql`
      UPDATE client_check_ins
      SET completedVia = NULL, loomUrl = NULL, completionNote = NULL
      WHERE coachId = ${input.coachId}
        AND clientName = ${input.clientName}
        AND dayOfWeek = ${input.dayOfWeek}
        AND weekStart = ${input.weekStart}
        AND completedVia IS NOT NULL
    `);
  } catch {
    // Columns not present yet — nothing to clear.
  }

  return { success: true };
}

/**
 * Record that a completion came from the Claude connector, with the optional
 * Loom link and note. Called right after markCheckinComplete. Throws if the
 * record cannot be written so the caller can report it.
 */
export async function recordConnectorCompletion(
  checkInId: number,
  details: { loomUrl: string | null; note: string | null },
): Promise<void> {
  const db = await requireDb();
  await db.execute(sql`
    UPDATE client_check_ins
    SET completedVia = 'claude', loomUrl = ${details.loomUrl}, completionNote = ${details.note}
    WHERE id = ${checkInId}
  `);
}
