/**
 * tRPC Router — Coach Check-In Tracking App
 *
 * All date logic uses Australia/Melbourne timezone.
 * Week starts on Monday, format YYYY-MM-DD.
 */

import { initTRPC, TRPCError } from "@trpc/server";
import superjson from "superjson";
import { z } from "zod";
import { eq, and, gte, lte, desc, sql, inArray, asc, isNull, ne } from "drizzle-orm";

import type { TrpcContext } from "./_core/context";
import { getDb } from "./db";
import { fetchRosterForCoach, fetchRawRosterForCoach, type DayKey } from "./rosterUtils";
import {
  UNAUTHED_ERR_MSG,
  CLIENT_CHECKINS_EPOCH,
  DAYS,
  HIDDEN_COACH_NAMES,
  EXCLUDED_FROM_STATS,
  STATS_INCLUSION_DATE,
  HEAD_COACH_EMAILS,
  TEAM_SLACK_CHANNEL,
  ONBOARDING_SLACK_CHANNEL,
} from "../shared/const";
import { ENV } from "./env";
import {
  users,
  coaches,
  checkinRecords,
  clientCheckIns,
  excusedClients,
  rosterClientStarts,
  rosterWeeklySnapshots,
  kudos,
  sweepReports,
  clientRatings,
  slackReminderLog,
  pausedClients,
  salesCheckins,
  fridayAudits,
  auditHistory,
  onboardingClients,
  rosterAssignments,
  rosterDayOverrides,
} from "../drizzle/schema";
import { runTypeformBackfill } from "./typeformBackfill";
import { computeCoachWeekStats, engagementPct } from "./engagementStats";
import { fetchOnboardingClients } from "./onboardingUtils";
import { sendSlackDM } from "./slackReminders";

// Re-export fetchRosterForCoach under the alias used by weeklySummaryPdfRoute
export { fetchRosterForCoach as fetchCoachRoster } from "./rosterUtils";

// ─── Helpers ───────────────────────────────────────────────────────────────────

/** Get today's date in Australia/Melbourne as YYYY-MM-DD. */
function getTodayMelbourne(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Australia/Melbourne",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

/** Get the current Date in Australia/Melbourne. Exported for weeklySummaryPdfRoute. */
export function getMelbourneNow(): Date {
  // Return a Date whose UTC representation matches the current Melbourne wall-clock time
  const now = new Date();
  const melbStr = now.toLocaleString("en-US", { timeZone: "Australia/Melbourne" });
  return new Date(melbStr);
}

/**
 * Compute disengaged clients for a single coach in a given week.
 * Exported for weeklySummaryPdfRoute.
 */
export async function computeDisengagedClients(
  coachId: number,
  coachName: string,
  weekStart: string,
): Promise<Array<{
  coachId: number;
  coachName: string;
  clientName: string;
  dayOfWeek: string;
  consecutiveMissed: number;
  lastMissedWeek: string;
  lastCompletedWeek: string | null;
}>> {
  const db = await getDb();
  if (!db) return [];

  const epochWeek = getMonday(CLIENT_CHECKINS_EPOCH);
  const roster = await fetchRosterForCoach(coachName);
  const allWeeks = getWeeksBetween(epochWeek, weekStart); // newest first

  const completions = await db
    .select()
    .from(clientCheckIns)
    .where(eq(clientCheckIns.coachId, coachId));

  const approvedExcuses = await db
    .select()
    .from(excusedClients)
    .where(and(eq(excusedClients.coachId, coachId), eq(excusedClients.status, "approved")));

  const starts = await db
    .select()
    .from(rosterClientStarts)
    .where(eq(rosterClientStarts.coachId, coachId));

  const completionSet = new Set(
    completions
      .filter((c) => c.completedAt != null)
      .map((c) => `${c.clientName}|${c.dayOfWeek}|${c.weekStart}`),
  );
  const excuseSet = new Set(
    approvedExcuses.map((e) => `${e.clientName}|${e.dayOfWeek}|${e.weekStart}`),
  );
  const startMap = new Map(
    starts.map((s) => [`${s.clientName}|${s.dayOfWeek}`, s.firstWeekStart]),
  );

  const results: Array<{
    coachId: number;
    coachName: string;
    clientName: string;
    dayOfWeek: string;
    consecutiveMissed: number;
    lastMissedWeek: string;
    lastCompletedWeek: string | null;
  }> = [];

  for (const day of DAYS) {
    const clients = roster[day] ?? [];
    for (const clientName of clients) {
      const clientStart = startMap.get(`${clientName}|${day}`) ?? epochWeek;
      let missed = 0;
      let lastCompleted: string | null = null;

      for (const week of allWeeks) {
        if (week < clientStart) break;
        if (week > weekStart) continue;
        const key = `${clientName}|${day}|${week}`;
        if (completionSet.has(key) || excuseSet.has(key)) {
          if (!lastCompleted) lastCompleted = week;
          break;
        }
        missed++;
      }

      if (missed >= 1) {
        results.push({
          coachId,
          coachName,
          clientName,
          dayOfWeek: day,
          consecutiveMissed: missed,
          lastMissedWeek: weekStart,
          lastCompletedWeek: lastCompleted,
        });
      }
    }
  }

  return results;
}

/** Get the Monday (week start) of the week containing a YYYY-MM-DD date. */
function getMonday(dateStr: string): string {
  const d = new Date(dateStr + "T12:00:00+10:00"); // noon AEST to avoid DST issues
  const day = d.getUTCDay(); // 0=Sun, 1=Mon …
  const diff = day === 0 ? -6 : 1 - day;
  d.setUTCDate(d.getUTCDate() + diff);
  return d.toISOString().slice(0, 10);
}

/** Get the day-of-week key for a YYYY-MM-DD date. */
function getDayKey(dateStr: string): DayKey | null {
  const d = new Date(dateStr + "T12:00:00+10:00");
  const day = d.getUTCDay();
  const map: Record<number, DayKey> = { 1: "monday", 2: "tuesday", 3: "wednesday", 4: "thursday", 5: "friday" };
  return map[day] ?? null;
}

/** Return an array of Monday dates (YYYY-MM-DD) from startWeek to endWeek, newest first. */
function getWeeksBetween(startWeek: string, endWeek: string): string[] {
  const weeks: string[] = [];
  let current = new Date(endWeek + "T12:00:00+10:00");
  const start = new Date(startWeek + "T12:00:00+10:00");
  while (current >= start) {
    weeks.push(current.toISOString().slice(0, 10));
    current.setUTCDate(current.getUTCDate() - 7);
  }
  return weeks;
}

/** Add N days to a YYYY-MM-DD date string. */
function addDays(dateStr: string, n: number): string {
  const d = new Date(dateStr + "T12:00:00+10:00");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Require db or throw. */
async function requireDb() {
  const db = await getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Database unavailable" });
  return db;
}

// ─── tRPC Init ─────────────────────────────────────────────────────────────────

const t = initTRPC.context<TrpcContext>().create({
  transformer: superjson,
});

const publicProcedure = t.procedure;

const protectedProcedure = t.procedure.use(async ({ ctx, next }) => {
  if (!ctx.user) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: UNAUTHED_ERR_MSG });
  }
  return next({ ctx: { ...ctx, user: ctx.user } });
});

const adminProcedure = t.procedure.use(async ({ ctx, next }) => {
  if (!ctx.user) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: UNAUTHED_ERR_MSG });
  }
  if (ctx.user.role !== "admin") {
    throw new TRPCError({ code: "FORBIDDEN", message: "Admin access required" });
  }
  return next({ ctx: { ...ctx, user: ctx.user } });
});

/** Elevated access for the Client Progress section only.
 * Admins (Rich, Suzie) and head coaches (Steve) can call these. */
const headCoachProcedure = t.procedure.use(async ({ ctx, next }) => {
  if (!ctx.user) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: UNAUTHED_ERR_MSG });
  }
  const email = (ctx.user.email ?? "").toLowerCase();
  const isAdmin = ctx.user.role === "admin";
  const isHeadCoach = HEAD_COACH_EMAILS.includes(email);
  if (!isAdmin && !isHeadCoach) {
    throw new TRPCError({ code: "FORBIDDEN", message: "Head coach or admin access required" });
  }
  return next({ ctx: { ...ctx, user: ctx.user, isAdmin, isHeadCoach } });
});

// ─── Coach submission notification to manager ─────────────────────────────────

async function notifyManagerOfSubmission(coachId: number, submissionType: string, details: Record<string, unknown>) {
  const managerSlackId = ENV.managerSlackId;
  if (!managerSlackId || !ENV.slackBotToken) return;
  try {
    const db = await requireDb();
    const [coach] = await db.select().from(coaches).where(eq(coaches.id, coachId)).limit(1);
    if (!coach) return;

    const appUrl = ENV.appUrl || "https://coach.databite.com.au";
    const emojis: Record<string, string> = { morning: "🌅", followup: "📨", disengagement: "🔍" };
    const labels: Record<string, string> = { morning: "Morning Review", followup: "Follow-Up Outreach", disengagement: "Disengagement Outreach" };
    const emoji = emojis[submissionType] ?? "📋";
    const label = labels[submissionType] ?? submissionType;

    // Sales submissions come through with _isSales flag
    const isSales = !!(details as any)._isSales;
    const displayName = isSales ? ((details as any)._salesUser ?? "Sales") : coach.name;

    const MOOD_EMOJIS = ["😔", "😕", "😐", "🙂", "🤩"];
    const MOOD_LABELS = ["Not good", "Below average", "Okay", "Good", "Amazing"];

    let summary = "";
    if (isSales && submissionType === "morning") {
      const moodVal = details.moodScore as number | undefined;
      const mood = moodVal ? `${MOOD_EMOJIS[moodVal - 1]} ${MOOD_LABELS[moodVal - 1]}` : "Not set";
      const hours = details.intendedWorkingHours ?? "Not set";
      summary = `*Mood:* ${mood}\n*Intended Hours:* ${hours}`;
      if (details.morningNotes) summary += `\n*Notes:* ${details.morningNotes}`;
    } else if (submissionType === "morning") {
      const moodVal = details.moodScore as number | undefined;
      const mood = moodVal ? `${MOOD_EMOJIS[moodVal - 1]} ${MOOD_LABELS[moodVal - 1]}` : "Not set";
      const hours = details.workingHours ? `${details.workingHours}` : "Not set";
      const notes = details.morningNotes ? `${details.morningNotes}` : "";
      summary = `*Mood:* ${mood}\n*Working Hours:* ${hours}`;
      if (details.actionPlan) summary += `\n*Action Plan:* ${details.actionPlan}`;
      if (notes) summary += `\n*Notes:* ${notes}`;
    } else if (submissionType === "followup") {
      const count = details.followupMessagesSent ?? 0;
      summary = `*Messages Sent:* ${count}`;
      if (details.notes) summary += `\n*Notes:* ${details.notes}`;
    } else if (submissionType === "disengagement") {
      const count = details.disengagementMessagesSent ?? 0;
      summary = `*Outreach Sent:* ${count}`;
      if (details.notes) summary += `\n*Notes:* ${details.notes}`;
    }

    const link = isSales ? `${appUrl}/sales` : `${appUrl}/dashboard`;
    const message = `${emoji} *${displayName}* — ${label}\n\n${summary}\n\n👉 <${link}|${isSales ? "View Sales" : "View Dashboard"}>`;

    await sendSlackDM(managerSlackId, message);
    console.log(`[Slack Notify] Sent ${submissionType} notification for ${displayName}`);
  } catch (err) {
    console.error("[Slack Notify] Error notifying manager:", err);
  }
}

// ─── Checkins Router ───────────────────────────────────────────────────────────

const checkinsRouter = t.router({
  /** Upsert morning check-in for today. */
  submitMorning: protectedProcedure
    .input(
      z.object({
        coachId: z.number(),
        recordDate: z.string(),
        scheduledCount: z.number().optional(),
        completedCount: z.number().optional(),
        moodScore: z.number().min(1).max(5).optional(),
        actionPlan: z.string().optional(),
        workingHours: z.string().optional(),
        morningNotes: z.string().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const db = await requireDb();
      const existing = await db
        .select()
        .from(checkinRecords)
        .where(and(eq(checkinRecords.coachId, input.coachId), eq(checkinRecords.recordDate, input.recordDate)))
        .limit(1);

      if (existing.length > 0) {
        await db
          .update(checkinRecords)
          .set({
            scheduledCount: input.scheduledCount ?? existing[0].scheduledCount,
            completedCount: input.completedCount ?? existing[0].completedCount,
            moodScore: input.moodScore ?? existing[0].moodScore,
            actionPlan: input.actionPlan ?? existing[0].actionPlan,
            workingHours: input.workingHours ?? existing[0].workingHours,
            morningNotes: input.morningNotes ?? existing[0].morningNotes,
            morningSubmittedAt: new Date(),
          })
          .where(eq(checkinRecords.id, existing[0].id));
        notifyManagerOfSubmission(input.coachId, "morning", input).catch(() => {});
        return { id: existing[0].id, updated: true };
      }

      const [result] = await db.insert(checkinRecords).values({
        coachId: input.coachId,
        recordDate: input.recordDate,
        scheduledCount: input.scheduledCount,
        completedCount: input.completedCount,
        moodScore: input.moodScore,
        actionPlan: input.actionPlan,
        workingHours: input.workingHours,
        morningNotes: input.morningNotes,
        morningSubmittedAt: new Date(),
      });
      notifyManagerOfSubmission(input.coachId, "morning", input).catch(() => {});
      return { id: result.insertId, updated: false };
    }),

  /** Update today's record with follow-up fields. */
  submitFollowup: protectedProcedure
    .input(
      z.object({
        coachId: z.number(),
        recordDate: z.string(),
        followupMessagesSent: z.number().optional(),
        notes: z.string().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const db = await requireDb();
      const existing = await db
        .select()
        .from(checkinRecords)
        .where(and(eq(checkinRecords.coachId, input.coachId), eq(checkinRecords.recordDate, input.recordDate)))
        .limit(1);

      if (existing.length > 0) {
        await db
          .update(checkinRecords)
          .set({
            followupCount: input.followupMessagesSent ?? existing[0].followupCount,
            followupNotes: input.notes ?? existing[0].followupNotes,
            followupSubmittedAt: new Date(),
          })
          .where(eq(checkinRecords.id, existing[0].id));
        notifyManagerOfSubmission(input.coachId, "followup", input).catch(() => {});
        return { id: existing[0].id, updated: true };
      }

      const [result] = await db.insert(checkinRecords).values({
        coachId: input.coachId,
        recordDate: input.recordDate,
        followupCount: input.followupMessagesSent,
        followupNotes: input.notes,
        followupSubmittedAt: new Date(),
      });
      notifyManagerOfSubmission(input.coachId, "followup", input).catch(() => {});
      return { id: result.insertId, updated: false };
    }),

  /** Update today's record with disengagement fields. */
  submitDisengagement: protectedProcedure
    .input(
      z.object({
        coachId: z.number(),
        recordDate: z.string(),
        disengagementMessagesSent: z.number().optional(),
        notes: z.string().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const db = await requireDb();
      const existing = await db
        .select()
        .from(checkinRecords)
        .where(and(eq(checkinRecords.coachId, input.coachId), eq(checkinRecords.recordDate, input.recordDate)))
        .limit(1);

      if (existing.length > 0) {
        await db
          .update(checkinRecords)
          .set({
            disengagementCount: input.disengagementMessagesSent ?? existing[0].disengagementCount,
            disengagementNotes: input.notes ?? existing[0].disengagementNotes,
            disengagementSubmittedAt: new Date(),
          })
          .where(eq(checkinRecords.id, existing[0].id));
        notifyManagerOfSubmission(input.coachId, "disengagement", input).catch(() => {});
        return { id: existing[0].id, updated: true };
      }

      const [result] = await db.insert(checkinRecords).values({
        coachId: input.coachId,
        recordDate: input.recordDate,
        disengagementCount: input.disengagementMessagesSent,
        disengagementNotes: input.notes,
        disengagementSubmittedAt: new Date(),
      });
      notifyManagerOfSubmission(input.coachId, "disengagement", input).catch(() => {});
      return { id: result.insertId, updated: false };
    }),

  /** Get today's checkin record for a specific coach — returns structured list by submission type. */
  todayByCoach: protectedProcedure
    .input(
      z.object({
        coachId: z.number(),
        recordDate: z.string(),
      }),
    )
    .query(async ({ input }) => {
      const db = await requireDb();
      const rows = await db
        .select()
        .from(checkinRecords)
        .where(and(eq(checkinRecords.coachId, input.coachId), eq(checkinRecords.recordDate, input.recordDate)))
        .limit(1);

      if (rows.length === 0) return [];

      const rec = rows[0];
      const results: Array<{
        submissionType: "morning" | "followup" | "disengagement";
        coachId: number;
        recordDate: string;
        moodScore: number | null;
        actionPlan: string | null;
        workingHours: string | null;
        notes: string | null;
        scheduledCount: number | null;
        completedCount: number | null;
        followupCount: number | null;
        disengagementCount: number | null;
        submittedAt: Date | null;
      }> = [];

      if (rec.morningSubmittedAt) {
        results.push({
          submissionType: "morning",
          coachId: rec.coachId,
          recordDate: rec.recordDate,
          moodScore: rec.moodScore,
          actionPlan: rec.actionPlan,
          workingHours: rec.workingHours,
          notes: rec.morningNotes,
          scheduledCount: rec.scheduledCount,
          completedCount: rec.completedCount,
          followupCount: null,
          disengagementCount: null,
          submittedAt: rec.morningSubmittedAt,
        });
      }

      if (rec.followupSubmittedAt) {
        results.push({
          submissionType: "followup",
          coachId: rec.coachId,
          recordDate: rec.recordDate,
          moodScore: null,
          actionPlan: null,
          workingHours: null,
          notes: rec.followupNotes,
          scheduledCount: null,
          completedCount: null,
          followupCount: rec.followupCount,
          disengagementCount: null,
          submittedAt: rec.followupSubmittedAt,
        });
      }

      if (rec.disengagementSubmittedAt) {
        results.push({
          submissionType: "disengagement",
          coachId: rec.coachId,
          recordDate: rec.recordDate,
          moodScore: null,
          actionPlan: null,
          workingHours: null,
          notes: rec.disengagementNotes,
          scheduledCount: null,
          completedCount: null,
          followupCount: null,
          disengagementCount: rec.disengagementCount,
          submittedAt: rec.disengagementSubmittedAt,
        });
      }

      return results;
    }),

  /** Aggregated stats across coaches for a date range. */
  aggregate: adminProcedure
    .input(
      z.object({
        days: z.number().optional(),
        startDate: z.string().optional(),
        endDate: z.string().optional(),
      }),
    )
    .query(async ({ input }) => {
      const db = await requireDb();
      const today = getTodayMelbourne();
      const endDate = input.endDate ?? today;
      const startDate = input.startDate ?? (input.days ? addDays(today, -(input.days - 1)) : addDays(today, -6));

      const rows = await db
        .select()
        .from(checkinRecords)
        .where(and(gte(checkinRecords.recordDate, startDate), lte(checkinRecords.recordDate, endDate)));

      const totalRecords = rows.length;
      const morningCount = rows.filter((r) => r.morningSubmittedAt).length;
      const followupCount = rows.filter((r) => r.followupSubmittedAt).length;
      const disengagementCount = rows.filter((r) => r.disengagementSubmittedAt).length;

      const moodScores = rows.filter((r) => r.moodScore != null).map((r) => r.moodScore!);
      const avgMood = moodScores.length > 0 ? moodScores.reduce((a, b) => a + b, 0) / moodScores.length : null;

      const totalScheduled = rows.reduce((s, r) => s + (r.scheduledCount ?? 0), 0);
      const totalCompleted = rows.reduce((s, r) => s + (r.completedCount ?? 0), 0);

      return {
        startDate,
        endDate,
        totalRecords,
        morningCount,
        followupCount,
        disengagementCount,
        avgMood,
        totalScheduled,
        totalCompleted,
      };
    }),

  /** Raw records for a date range — returns flat list with submissionType markers. */
  byDateRange: adminProcedure
    .input(
      z.object({
        startDate: z.string(),
        endDate: z.string(),
      }),
    )
    .query(async ({ input }) => {
      const db = await requireDb();
      const rows = await db
        .select({
          id: checkinRecords.id,
          coachId: checkinRecords.coachId,
          recordDate: checkinRecords.recordDate,
          scheduledCount: checkinRecords.scheduledCount,
          completedCount: checkinRecords.completedCount,
          moodScore: checkinRecords.moodScore,
          actionPlan: checkinRecords.actionPlan,
          workingHours: checkinRecords.workingHours,
          morningNotes: checkinRecords.morningNotes,
          morningSubmittedAt: checkinRecords.morningSubmittedAt,
          followupCount: checkinRecords.followupCount,
          followupNotes: checkinRecords.followupNotes,
          followupSubmittedAt: checkinRecords.followupSubmittedAt,
          disengagementCount: checkinRecords.disengagementCount,
          disengagementNotes: checkinRecords.disengagementNotes,
          disengagementSubmittedAt: checkinRecords.disengagementSubmittedAt,
        })
        .from(checkinRecords)
        .where(and(gte(checkinRecords.recordDate, input.startDate), lte(checkinRecords.recordDate, input.endDate)))
        .orderBy(desc(checkinRecords.recordDate));

      // Flatten into one entry per submission type for frontend consumption
      type FlatRecord = {
        id: number;
        coachId: number;
        recordDate: string;
        submissionType: "morning" | "followup" | "disengagement";
        moodScore: number | null;
        actionPlan: string | null;
        workingHours: string | null;
        notes: string | null;
        scheduledCount: number | null;
        completedCount: number | null;
        followupCount: number | null;
        disengagementCount: number | null;
        followupMessagesSent: number | null;
        disengagementMessagesSent: number | null;
        submittedAt: Date | null;
      };

      const flat: FlatRecord[] = [];
      for (const r of rows) {
        if (r.morningSubmittedAt) {
          flat.push({
            id: r.id,
            coachId: r.coachId,
            recordDate: r.recordDate,
            submissionType: "morning",
            moodScore: r.moodScore,
            actionPlan: r.actionPlan,
            workingHours: r.workingHours,
            notes: r.morningNotes,
            scheduledCount: r.scheduledCount,
            completedCount: r.completedCount,
            followupCount: null,
            disengagementCount: null,
            followupMessagesSent: null,
            disengagementMessagesSent: null,
            submittedAt: r.morningSubmittedAt,
          });
        }
        if (r.followupSubmittedAt) {
          flat.push({
            id: r.id,
            coachId: r.coachId,
            recordDate: r.recordDate,
            submissionType: "followup",
            moodScore: null,
            actionPlan: null,
            workingHours: null,
            notes: r.followupNotes,
            scheduledCount: null,
            completedCount: null,
            followupCount: r.followupCount,
            disengagementCount: null,
            followupMessagesSent: r.followupCount,
            disengagementMessagesSent: null,
            submittedAt: r.followupSubmittedAt,
          });
        }
        if (r.disengagementSubmittedAt) {
          flat.push({
            id: r.id,
            coachId: r.coachId,
            recordDate: r.recordDate,
            submissionType: "disengagement",
            moodScore: null,
            actionPlan: null,
            workingHours: null,
            notes: r.disengagementNotes,
            scheduledCount: null,
            completedCount: null,
            followupCount: null,
            disengagementCount: r.disengagementCount,
            followupMessagesSent: null,
            disengagementMessagesSent: r.disengagementCount,
            submittedAt: r.disengagementSubmittedAt,
          });
        }
      }

      return flat;
    }),

  /** Records where moodScore <= 2 from the last 7 days. */
  lowMoodAlerts: adminProcedure.query(async () => {
    const db = await requireDb();
    const today = getTodayMelbourne();
    const weekAgo = addDays(today, -7);

    const rows = await db
      .select({
        id: checkinRecords.id,
        coachId: checkinRecords.coachId,
        recordDate: checkinRecords.recordDate,
        moodScore: checkinRecords.moodScore,
        morningNotes: checkinRecords.morningNotes,
        coachName: coaches.name,
      })
      .from(checkinRecords)
      .leftJoin(coaches, eq(checkinRecords.coachId, coaches.id))
      .where(and(gte(checkinRecords.recordDate, weekAgo), lte(checkinRecords.moodScore, 2)))
      .orderBy(desc(checkinRecords.recordDate));

    return rows;
  }),

  /** Last 10 morning notes with coach name. */
  recentNotes: adminProcedure.query(async () => {
    const db = await requireDb();

    const rows = await db
      .select({
        id: checkinRecords.id,
        coachId: checkinRecords.coachId,
        recordDate: checkinRecords.recordDate,
        morningNotes: checkinRecords.morningNotes,
        followupNotes: checkinRecords.followupNotes,
        disengagementNotes: checkinRecords.disengagementNotes,
        morningSubmittedAt: checkinRecords.morningSubmittedAt,
        followupSubmittedAt: checkinRecords.followupSubmittedAt,
        disengagementSubmittedAt: checkinRecords.disengagementSubmittedAt,
        coachName: coaches.name,
      })
      .from(checkinRecords)
      .leftJoin(coaches, eq(checkinRecords.coachId, coaches.id))
      .orderBy(desc(checkinRecords.recordDate))
      .limit(20);

    // Flatten into individual notes with type info, return last 10
    const notes: Array<{
      id: number;
      coachId: number;
      coachName: string | null;
      recordDate: string;
      note: string;
      submissionType: "morning" | "followup" | "disengagement";
      submittedAt: Date | null;
    }> = [];

    for (const r of rows) {
      if (r.morningNotes && r.morningSubmittedAt) {
        notes.push({
          id: r.id,
          coachId: r.coachId,
          coachName: r.coachName,
          recordDate: r.recordDate,
          note: r.morningNotes,
          submissionType: "morning",
          submittedAt: r.morningSubmittedAt,
        });
      }
      if (r.followupNotes && r.followupSubmittedAt) {
        notes.push({
          id: r.id,
          coachId: r.coachId,
          coachName: r.coachName,
          recordDate: r.recordDate,
          note: r.followupNotes,
          submissionType: "followup",
          submittedAt: r.followupSubmittedAt,
        });
      }
      if (r.disengagementNotes && r.disengagementSubmittedAt) {
        notes.push({
          id: r.id,
          coachId: r.coachId,
          coachName: r.coachName,
          recordDate: r.recordDate,
          note: r.disengagementNotes,
          submissionType: "disengagement",
          submittedAt: r.disengagementSubmittedAt,
        });
      }
    }

    // Sort by submittedAt desc, take 10
    notes.sort((a, b) => {
      const aTime = a.submittedAt?.getTime() ?? 0;
      const bTime = b.submittedAt?.getTime() ?? 0;
      return bTime - aTime;
    });

    return notes.slice(0, 10);
  }),
});

// ─── Client Checkins Router ────────────────────────────────────────────────────

const clientCheckinsRouter = t.router({
  /** For a coach + week, get roster from Google Sheets, get completions from DB, compute stats. */
  getRosterWeeklyStats: protectedProcedure
    .input(
      z.object({
        coachId: z.number().optional(),
        weekStart: z.string().optional(),
        weekStarts: z.array(z.string()).optional(),
        startDate: z.string().optional(),
        endDate: z.string().optional(),
        excludeHidden: z.boolean().optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const db = await requireDb();

      // Support both weekStart (single) and weekStarts (array)
      const weekStartList = input.weekStarts && input.weekStarts.length > 0
        ? input.weekStarts
        : input.weekStart ? [input.weekStart] : [];
      if (weekStartList.length === 0) throw new TRPCError({ code: "BAD_REQUEST", message: "weekStart or weekStarts required" });
      const weekStart = weekStartList[0];

      // Get all coaches if no specific coachId
      const isAdmin = ctx.user?.role === "admin";
      let coachList: Array<{ id: number; name: string }>;
      if (input.coachId) {
        const [coach] = await db.select().from(coaches).where(eq(coaches.id, input.coachId)).limit(1);
        if (coach && HIDDEN_COACH_NAMES.includes(coach.name) && !isAdmin) coachList = [];
        else coachList = coach ? [{ id: coach.id, name: coach.name }] : [];
      } else {
        const all = await db
          .select({ id: coaches.id, name: coaches.name })
          .from(coaches)
          .where(eq(coaches.isActive, 1));
        coachList = all.filter(c => !EXCLUDED_FROM_STATS.includes(c.name));
        // Admin toggle: exclude hidden coaches (Rich) from this query's aggregate
        if (input.excludeHidden) {
          coachList = coachList.filter(c => !HIDDEN_COACH_NAMES.includes(c.name));
        }
      }

      const results: Array<{
        coachId: number;
        coachName: string;
        weekStart: string;
        scheduled: number;
        completed: number;
        excused: number;
        clientSubmitted: number;
        pct: number;
      }> = [];

      const currentWeekMon = getMonday(getTodayMelbourne());

      for (const ws of weekStartList) {
        const isPastWeek = ws < currentWeekMon;
        for (const coach of coachList) {
          // Skip coaches whose stats inclusion date is after this week (aggregate queries only)
          if (!input.coachId) {
            const includeFrom = STATS_INCLUSION_DATE[coach.name];
            if (includeFrom && ws < includeFrom) continue;
          }
          const stats = await computeCoachWeekStats(db, coach.id, coach.name, ws, { preferSnapshot: isPastWeek });
          results.push({
            coachId: coach.id,
            coachName: coach.name,
            weekStart: ws,
            scheduled: stats.scheduled,
            completed: stats.completed,
            excused: stats.excused,
            clientSubmitted: stats.clientSubmitted,
            pct: Math.round(engagementPct(stats.completed, stats.scheduled, stats.excused)),
          });
        }
      }

      return results;
    }),

  /** Daily breakdown for activity report. */
  getRosterDailyStats: adminProcedure
    .input(
      z.object({
        weekStart: z.string().optional(),
        startDate: z.string().optional(),
        endDate: z.string().optional(),
      }),
    )
    .query(async ({ input }) => {
      // Support both weekStart and startDate/endDate
      if (!input.weekStart && input.startDate) {
        input.weekStart = input.startDate;
      }
      if (!input.weekStart) throw new TRPCError({ code: "BAD_REQUEST", message: "weekStart or startDate required" });
      const db = await requireDb();
      const allCoaches = await db
        .select({ id: coaches.id, name: coaches.name })
        .from(coaches)
        .where(eq(coaches.isActive, 1));
      const coachList = allCoaches.filter(c => !EXCLUDED_FROM_STATS.includes(c.name));

      const results: Array<{
        coachId: number;
        coachName: string;
        day: string;
        scheduled: number;
        completed: number;
      }> = [];

      for (const coach of coachList) {
        const roster = await fetchRosterForCoach(coach.name);
        for (const day of DAYS) {
          const clients = roster[day] ?? [];
          const completions = await db
            .select()
            .from(clientCheckIns)
            .where(
              and(
                eq(clientCheckIns.coachId, coach.id),
                eq(clientCheckIns.weekStart, input.weekStart),
                eq(clientCheckIns.dayOfWeek, day),
              ),
            );
          const completed = completions.filter((c) => c.completedAt != null).length;
          results.push({
            coachId: coach.id,
            coachName: coach.name,
            day,
            scheduled: clients.length,
            completed,
          });
        }
      }

      return results;
    }),

  /** Compare actual check-in times vs stated working hours. Accepts { startDate, endDate } or { date }. */
  getActivityReport: adminProcedure
    .input(z.object({
      date: z.string().optional(),
      startDate: z.string().optional(),
      endDate: z.string().optional(),
    }))
    .query(async ({ input }) => {
      const db = await requireDb();
      const startDate = input.startDate ?? input.date;
      const endDate = input.endDate ?? input.date;
      if (!startDate || !endDate) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "startDate/endDate or date required" });
      }

      // Get all checkin records for the date range
      const records = await db
        .select({
          coachId: checkinRecords.coachId,
          recordDate: checkinRecords.recordDate,
          workingHours: checkinRecords.workingHours,
          actionPlan: checkinRecords.actionPlan,
          morningNotes: checkinRecords.morningNotes,
          moodScore: checkinRecords.moodScore,
          morningSubmittedAt: checkinRecords.morningSubmittedAt,
          followupSubmittedAt: checkinRecords.followupSubmittedAt,
          disengagementSubmittedAt: checkinRecords.disengagementSubmittedAt,
          coachName: coaches.name,
        })
        .from(checkinRecords)
        .leftJoin(coaches, eq(checkinRecords.coachId, coaches.id))
        .where(
          and(
            gte(checkinRecords.recordDate, startDate),
            lte(checkinRecords.recordDate, endDate),
          ),
        )
        .orderBy(desc(checkinRecords.recordDate));

      // For each record, get all client check-in completion timestamps for that date
      const results = [];
      for (const r of records) {
        const weekStart = getMonday(r.recordDate);
        const dayKey = getDayKey(r.recordDate);
        const completions = dayKey
          ? await db
              .select()
              .from(clientCheckIns)
              .where(
                and(
                  eq(clientCheckIns.coachId, r.coachId),
                  eq(clientCheckIns.weekStart, weekStart),
                  eq(clientCheckIns.dayOfWeek, dayKey),
                ),
              )
          : [];

        const coachCompletions = completions.filter((c) => c.completedAt != null);
        const allTimestamps = coachCompletions
          .map((c) => c.completedAt!)
          .sort((a, b) => a.getTime() - b.getTime());

        const firstCheckIn = allTimestamps.length > 0 ? allTimestamps[0] : null;
        const lastCheckIn = allTimestamps.length > 0 ? allTimestamps[allTimestamps.length - 1] : null;
        const durationMins =
          firstCheckIn && lastCheckIn
            ? Math.round((lastCheckIn.getTime() - firstCheckIn.getTime()) / 60000)
            : null;

        results.push({
          coachId: r.coachId,
          coachName: r.coachName,
          date: r.recordDate,
          workingHours: r.workingHours,
          actionPlan: r.actionPlan,
          morningNotes: r.morningNotes,
          moodScore: r.moodScore,
          firstCheckIn,
          lastCheckIn,
          allTimestamps,
          checkInCount: coachCompletions.length,
          durationMins,
        });
      }

      return results;
    }),

  /** Compute disengaged clients — missed 1+ consecutive weeks. */
  getAllDisengagedClients: protectedProcedure.query(async ({ ctx }) => {
    const db = await requireDb();
    const today = getTodayMelbourne();
    const currentWeek = getMonday(today);
    // Only count PRIOR completed weeks — current week is still in progress
    const lastWeek = (() => { const d = new Date(currentWeek + "T00:00:00"); d.setDate(d.getDate() - 7); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`; })();
    const epochWeek = getMonday(CLIENT_CHECKINS_EPOCH);

    const allCoaches = await db
      .select({ id: coaches.id, name: coaches.name })
      .from(coaches)
      .where(eq(coaches.isActive, 1));
    const coachList = allCoaches.filter(c => !EXCLUDED_FROM_STATS.includes(c.name));

    const allWeeks = getWeeksBetween(epochWeek, lastWeek); // newest first, excludes current week

    type DisengagedClient = {
      coachId: number;
      coachName: string;
      clientName: string;
      dayOfWeek: string;
      consecutiveMissedWeeks: number;
      lastCompletedWeek: string | null;
    };

    const disengaged: DisengagedClient[] = [];

    for (const coach of coachList) {
      const roster = await fetchRosterForCoach(coach.name);

      // Get all completions for this coach
      const completions = await db
        .select()
        .from(clientCheckIns)
        .where(and(eq(clientCheckIns.coachId, coach.id)));

      // Get approved excuses
      const approvedExcuses = await db
        .select()
        .from(excusedClients)
        .where(and(eq(excusedClients.coachId, coach.id), eq(excusedClients.status, "approved")));

      // Get paused clients — excluded from disengagement
      const paused = await db
        .select()
        .from(pausedClients)
        .where(and(eq(pausedClients.coachId, coach.id), isNull(pausedClients.resumedAt)));
      const pausedSet = new Set(paused.map((p) => p.clientName));

      // Get start dates
      const starts = await db
        .select()
        .from(rosterClientStarts)
        .where(eq(rosterClientStarts.coachId, coach.id));

      // Build completion set with fuzzy name matching (DB may have suffixes like "(UPFRONT - 6 May)")
      const completionSet = new Set<string>();
      for (const c of completions) {
        if (c.completedAt == null) continue;
        completionSet.add(`${c.clientName}|${c.dayOfWeek}|${c.weekStart}`);
        const baseName = c.clientName.replace(/\s*\(.*\)\s*$/, "").trim();
        if (baseName !== c.clientName) completionSet.add(`${baseName}|${c.dayOfWeek}|${c.weekStart}`);
      }
      // Build excuse set — day-independent (excuse covers the whole week) + fuzzy name matching
      const excuseSet = new Set<string>();
      for (const e of approvedExcuses) {
        excuseSet.add(`${e.clientName}|${e.weekStart}`);
        const baseName = e.clientName.replace(/\s*\(.*\)\s*$/, "").trim();
        if (baseName !== e.clientName) excuseSet.add(`${baseName}|${e.weekStart}`);
      }
      const startMap = new Map(
        starts.map((s) => [`${s.clientName}|${s.dayOfWeek}`, s.firstWeekStart]),
      );

      for (const day of DAYS) {
        const clients = roster[day] ?? [];
        for (const clientName of clients) {
          // Skip paused clients
          if (pausedSet.has(clientName)) continue;

          // If client has no start date, check if they have ANY completion — if not, they're brand new, skip them
          const clientStartKey = `${clientName}|${day}`;
          const clientStart = startMap.get(clientStartKey);
          if (!clientStart) {
            // No start record — check if this client has ever had a completion
            const hasAnyCompletion = Array.from(completionSet).some(k => k.startsWith(`${clientName}|${day}|`));
            const baseName = clientName.replace(/\s*\(.*\)\s*$/, "").trim();
            const hasBaseCompletion = baseName !== clientName && Array.from(completionSet).some(k => k.startsWith(`${baseName}|${day}|`));
            if (!hasAnyCompletion && !hasBaseCompletion) continue; // brand new client, skip
          }
          const effectiveStart = clientStart ?? epochWeek;
          let missed = 0;
          let lastCompleted: string | null = null;

          // Iterate weeks newest to oldest
          for (const week of allWeeks) {
            if (week < effectiveStart) break; // client wasn't on roster yet
            if (week > currentWeek) continue;

            const compKey = `${clientName}|${day}|${week}`;
            const excKey = `${clientName}|${week}`;
            const baseName = clientName.replace(/\s*\(.*\)\s*$/, "").trim();
            const baseExcKey = baseName !== clientName ? `${baseName}|${week}` : null;
            if (completionSet.has(compKey) || excuseSet.has(excKey) || (baseExcKey && excuseSet.has(baseExcKey))) {
              if (!lastCompleted) lastCompleted = week;
              break; // stop counting consecutive misses
            }
            missed++;
          }

          if (missed >= 1) {
            disengaged.push({
              coachId: coach.id,
              coachName: coach.name,
              clientName,
              dayOfWeek: day,
              consecutiveMissedWeeks: missed,
              lastCompletedWeek: lastCompleted,
            });
          }
        }
      }
    }

    return disengaged;
  }),

  /** Consecutive missed weeks per client. */
  getAllMissedStreaks: protectedProcedure.query(async ({ ctx }) => {
    const db = await requireDb();
    const today = getTodayMelbourne();
    const currentWeek = getMonday(today);
    // Only count PRIOR completed weeks — current week is still in progress
    const lastWeek = (() => { const d = new Date(currentWeek + "T00:00:00"); d.setDate(d.getDate() - 7); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`; })();
    const epochWeek = getMonday(CLIENT_CHECKINS_EPOCH);

    const allCoaches = await db
      .select({ id: coaches.id, name: coaches.name })
      .from(coaches)
      .where(eq(coaches.isActive, 1));
    const coachList = allCoaches.filter(c => !EXCLUDED_FROM_STATS.includes(c.name));

    const allWeeks = getWeeksBetween(epochWeek, lastWeek);

    type MissedStreak = {
      coachId: number;
      coachName: string;
      clientName: string;
      dayOfWeek: string;
      consecutiveMissed: number;
    };

    const streaks: MissedStreak[] = [];

    for (const coach of coachList) {
      const roster = await fetchRosterForCoach(coach.name);

      // Exclude paused clients
      const paused = await db.select().from(pausedClients)
        .where(and(eq(pausedClients.coachId, coach.id), isNull(pausedClients.resumedAt)));
      const pausedSet = new Set(paused.map(p => p.clientName));

      const completions = await db
        .select()
        .from(clientCheckIns)
        .where(eq(clientCheckIns.coachId, coach.id));

      const approvedExcuses = await db
        .select()
        .from(excusedClients)
        .where(and(eq(excusedClients.coachId, coach.id), eq(excusedClients.status, "approved")));

      // Build completion set with fuzzy name matching
      const completionSet = new Set<string>();
      for (const c of completions) {
        if (c.completedAt == null) continue;
        completionSet.add(`${c.clientName}|${c.dayOfWeek}|${c.weekStart}`);
        const baseName = c.clientName.replace(/\s*\(.*\)\s*$/, "").trim();
        if (baseName !== c.clientName) completionSet.add(`${baseName}|${c.dayOfWeek}|${c.weekStart}`);
      }
      // Day-independent excuse matching + fuzzy names
      const excuseSet = new Set<string>();
      for (const e of approvedExcuses) {
        excuseSet.add(`${e.clientName}|${e.weekStart}`);
        const baseName = e.clientName.replace(/\s*\(.*\)\s*$/, "").trim();
        if (baseName !== e.clientName) excuseSet.add(`${baseName}|${e.weekStart}`);
      }

      for (const day of DAYS) {
        const clients = roster[day] ?? [];
        for (const clientName of clients) {
          if (pausedSet.has(clientName)) continue;
          // Skip brand new clients with no completion history
          const hasAnyComp = Array.from(completionSet).some(k => k.startsWith(`${clientName}|${day}|`));
          const baseName = clientName.replace(/\s*\(.*\)\s*$/, "").trim();
          const hasBaseComp = baseName !== clientName && Array.from(completionSet).some(k => k.startsWith(`${baseName}|${day}|`));
          if (!hasAnyComp && !hasBaseComp) continue;
          let missed = 0;
          for (const week of allWeeks) {
            const compKey = `${clientName}|${day}|${week}`;
            const excKey = `${clientName}|${week}`;
            const baseExcKey = baseName !== clientName ? `${baseName}|${week}` : null;
            if (completionSet.has(compKey) || excuseSet.has(excKey) || (baseExcKey && excuseSet.has(baseExcKey))) break;
            missed++;
          }
          if (missed >= 2) {
            streaks.push({
              coachId: coach.id,
              coachName: coach.name,
              clientName,
              dayOfWeek: day,
              consecutiveMissed: missed,
            });
          }
        }
      }
    }

    return streaks;
  }),

  /** All morning submissions for today. */
  getAllTodayMorning: adminProcedure.query(async () => {
    const db = await requireDb();
    const today = getTodayMelbourne();

    const rows = await db
      .select({
        id: checkinRecords.id,
        coachId: checkinRecords.coachId,
        recordDate: checkinRecords.recordDate,
        scheduledCount: checkinRecords.scheduledCount,
        completedCount: checkinRecords.completedCount,
        moodScore: checkinRecords.moodScore,
        actionPlan: checkinRecords.actionPlan,
        workingHours: checkinRecords.workingHours,
        morningNotes: checkinRecords.morningNotes,
        morningSubmittedAt: checkinRecords.morningSubmittedAt,
        coachName: coaches.name,
      })
      .from(checkinRecords)
      .leftJoin(coaches, eq(checkinRecords.coachId, coaches.id))
      .where(and(eq(checkinRecords.recordDate, today), sql`${checkinRecords.morningSubmittedAt} IS NOT NULL`));

    return rows;
  }),

  /** New clients from roster_client_starts — includes computed weeksOnRoster. */
  getClientTenure: headCoachProcedure.query(async () => {
    const db = await requireDb();
    const today = getTodayMelbourne();
    const currentMonday = getMonday(today);

    const rows = await db
      .select({
        id: rosterClientStarts.id,
        coachId: rosterClientStarts.coachId,
        coachName: rosterClientStarts.coachName,
        clientName: rosterClientStarts.clientName,
        dayOfWeek: rosterClientStarts.dayOfWeek,
        firstWeekStart: rosterClientStarts.firstWeekStart,
      })
      .from(rosterClientStarts)
      .orderBy(desc(rosterClientStarts.firstWeekStart));

    return rows.map((r) => {
      const startDate = new Date(r.firstWeekStart + "T12:00:00+10:00");
      const currentDate = new Date(currentMonday + "T12:00:00+10:00");
      const weeksOnRoster = Math.max(1, Math.round((currentDate.getTime() - startDate.getTime()) / (7 * 86400000)) + 1);
      return { ...r, weeksOnRoster };
    });
  }),

  /** Working hours analysis. */
  getCoachHoursBreakdown: adminProcedure
    .input(
      z.object({
        startDate: z.string(),
        endDate: z.string(),
      }),
    )
    .query(async ({ input }) => {
      const db = await requireDb();

      // Stated hours from morning check-ins
      const stated = await db
        .select({
          coachId: checkinRecords.coachId,
          recordDate: checkinRecords.recordDate,
          workingHours: checkinRecords.workingHours,
          coachName: coaches.name,
        })
        .from(checkinRecords)
        .leftJoin(coaches, eq(checkinRecords.coachId, coaches.id))
        .where(
          and(
            gte(checkinRecords.recordDate, input.startDate),
            lte(checkinRecords.recordDate, input.endDate),
            sql`${checkinRecords.workingHours} IS NOT NULL`,
            sql`${checkinRecords.workingHours} != ''`,
          ),
        )
        .orderBy(asc(checkinRecords.recordDate));

      // Actual hours: derive from client check-in completion timestamps
      // Start = earliest completedAt that day, End = latest completedAt that day
      const weekStart = getMonday(input.startDate);
      const completions = await db
        .select()
        .from(clientCheckIns)
        .where(
          and(
            gte(clientCheckIns.weekStart, weekStart),
            sql`${clientCheckIns.completedAt} IS NOT NULL`,
          ),
        );

      // Group by coachId + date (Melbourne)
      type ActualKey = string; // `${coachId}|${yyyy-mm-dd}`
      const actualMap = new Map<ActualKey, { start: Date; end: Date }>();
      for (const c of completions) {
        if (!c.completedAt) continue;
        const d = c.completedAt instanceof Date ? c.completedAt : new Date(c.completedAt as any);
        const dateStr = new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Melbourne" }).format(d);
        if (dateStr < input.startDate || dateStr > input.endDate) continue;
        const key = `${c.coachId}|${dateStr}`;
        const existing = actualMap.get(key);
        if (!existing) actualMap.set(key, { start: d, end: d });
        else {
          if (d < existing.start) existing.start = d;
          if (d > existing.end) existing.end = d;
        }
      }

      const formatHHMM = (d: Date) => {
        const parts = new Intl.DateTimeFormat("en-AU", {
          timeZone: "Australia/Melbourne", hour: "numeric", minute: "2-digit", hour12: true,
        }).formatToParts(d);
        const h = parts.find(p => p.type === "hour")?.value ?? "";
        const m = parts.find(p => p.type === "minute")?.value ?? "";
        const a = (parts.find(p => p.type === "dayPeriod")?.value ?? "").toLowerCase();
        return `${h}:${m}${a}`;
      };

      // Merge actual hours into rows
      return stated.map(r => {
        const key = `${r.coachId}|${r.recordDate}`;
        const actual = actualMap.get(key);
        return {
          ...r,
          statedHours: r.workingHours,
          actualStart: actual ? formatHHMM(actual.start) : null,
          actualEnd: actual ? formatHHMM(actual.end) : null,
          actualHours: actual ? `${formatHHMM(actual.start)}-${formatHHMM(actual.end)}` : null,
        };
      });
    }),

  /** Per-day stats for a week. */
  getDailyActivityBreakdown: adminProcedure
    .input(
      z.object({
        weekStart: z.string(),
      }),
    )
    .query(async ({ input }) => {
      const db = await requireDb();
      const allCoachRows = await db
        .select({ id: coaches.id, name: coaches.name })
        .from(coaches)
        .where(eq(coaches.isActive, 1));
      const coachList = allCoachRows.filter(c => !EXCLUDED_FROM_STATS.includes(c.name));

      const todayMon = getMonday(getTodayMelbourne());
      const isPastWeek = input.weekStart < todayMon;

      const statsPerCoach = await Promise.all(coachList.map(async (coach) => ({
        coach,
        stats: await computeCoachWeekStats(db, coach.id, coach.name, input.weekStart, { preferSnapshot: isPastWeek }),
      })));

      const result: Array<{
        day: string;
        date: string;
        coaches: Array<{ coachId: number; coachName: string; scheduled: number; completed: number; excused: number }>;
      }> = [];
      for (let i = 0; i < DAYS.length; i++) {
        const day = DAYS[i];
        const dateStr = addDays(input.weekStart, i);
        result.push({
          day,
          date: dateStr,
          coaches: statsPerCoach.map(({ coach, stats }) => ({
            coachId: coach.id,
            coachName: coach.name,
            scheduled: stats.scheduledByDay[day] ?? 0,
            completed: stats.completedByDay[day] ?? 0,
            excused: stats.excusedByDay[day] ?? 0,
          })),
        });
      }

      const enrichedDaily = statsPerCoach.map(({ coach, stats }) => {
        const overallEngagementPct = engagementPct(stats.completed, stats.scheduled, stats.excused);
        const engagementByDay: Record<string, number> = {};
        for (const day of DAYS) {
          const s = stats.scheduledByDay[day] ?? 0;
          const comp = stats.completedByDay[day] ?? 0;
          engagementByDay[day] = s > 0 ? Math.round((comp / s) * 100) : 0;
        }
        return {
          coachId: coach.id,
          coachName: coach.name,
          totalScheduled: stats.scheduled,
          totalCompleted: stats.completed,
          totalExcused: stats.excused,
          scheduledByDay: stats.scheduledByDay,
          completedByDay: stats.completedByDay,
          scheduledByWeek: {} as Record<string, number>,
          completedByWeek: {} as Record<string, number>,
          engagementByWeek: {} as Record<string, number>,
          overallEngagementPct,
          weeklyAvg: overallEngagementPct,
          engagementByDay,
        };
      });

      return {
        coaches: enrichedDaily,
        days: result,
      };
    }),

  /** Excuse counts per coach for a week. */
  getExcuseCountsByCoach: adminProcedure
    .input(
      z.object({
        weekStart: z.string().optional(),
      }).optional(),
    )
    .query(async ({ input }) => {
      const db = await requireDb();
      const weekStart = input?.weekStart ?? getTodayMelbourne().slice(0, 8) + "01";

      const rows = await db
        .select({
          coachId: excusedClients.coachId,
          coachName: excusedClients.coachName,
          status: excusedClients.status,
        })
        .from(excusedClients)
        .where(eq(excusedClients.weekStart, weekStart));

      // Group by coach
      const byCoach = new Map<number, { coachName: string; pending: number; approved: number; rejected: number }>();
      for (const r of rows) {
        if (!byCoach.has(r.coachId)) {
          byCoach.set(r.coachId, { coachName: r.coachName, pending: 0, approved: 0, rejected: 0 });
        }
        const entry = byCoach.get(r.coachId)!;
        if (r.status === "pending") entry.pending++;
        else if (r.status === "approved") entry.approved++;
        else if (r.status === "rejected") entry.rejected++;
      }

      return Array.from(byCoach.entries()).map(([coachId, data]) => ({
        coachId,
        ...data,
      }));
    }),

  /** All pending excuse requests. */
  getPendingExcuses: adminProcedure.query(async () => {
    const db = await requireDb();

    const rows = await db
      .select()
      .from(excusedClients)
      .where(eq(excusedClients.status, "pending"))
      .orderBy(desc(excusedClients.submittedAt));

    return rows;
  }),

  /** Coach performance metrics over time. */
  getPerformanceReport: adminProcedure
    .input(
      z.object({
        days: z.number().optional(),
        coachId: z.number().optional(),
        startDate: z.string().optional(),
        endDate: z.string().optional(),
      }),
    )
    .query(async ({ input }) => {
      const db = await requireDb();
      const today = getTodayMelbourne();
      const numDays = input.days ?? (input.startDate && input.endDate
        ? Math.ceil((new Date(input.endDate).getTime() - new Date(input.startDate).getTime()) / 86400000)
        : 28);
      const startDate = addDays(today, -numDays);
      const startWeek = getMonday(startDate);
      const endWeek = getMonday(today);

      const weeks = getWeeksBetween(startWeek, endWeek).reverse(); // oldest first

      let coachList: Array<{ id: number; name: string }>;
      if (input.coachId) {
        const [coach] = await db.select().from(coaches).where(eq(coaches.id, input.coachId)).limit(1);
        coachList = coach ? [{ id: coach.id, name: coach.name }] : [];
      } else {
        const allRows = await db
          .select({ id: coaches.id, name: coaches.name })
          .from(coaches)
          .where(eq(coaches.isActive, 1));
        coachList = allRows.filter(c => !EXCLUDED_FROM_STATS.includes(c.name));
      }

      const weeklyData: Array<{
        weekStart: string;
        coaches: Array<{
          coachId: number;
          coachName: string;
          scheduled: number;
          completed: number;
          excused: number;
          pct: number;
        }>;
      }> = [];

      const todayMon = getMonday(today);

      for (const week of weeks) {
        const coachEntries: Array<{
          coachId: number;
          coachName: string;
          scheduled: number;
          completed: number;
          excused: number;
          pct: number;
        }> = [];

        const isPastWeek = week < todayMon;
        for (const coach of coachList) {
          const stats = await computeCoachWeekStats(db, coach.id, coach.name, week, { preferSnapshot: isPastWeek });
          const pct = Math.round(engagementPct(stats.completed, stats.scheduled, stats.excused));
          coachEntries.push({ coachId: coach.id, coachName: coach.name, scheduled: stats.scheduled, completed: stats.completed, excused: stats.excused, pct });
        }

        weeklyData.push({ weekStart: week, coaches: coachEntries });
      }

      // Pivot: the frontend expects { coaches: [{ coachName, totalScheduled, totalCompleted, scheduledByWeek, completedByWeek, engagementByWeek }] }
      const coachMap = new Map<number, {
        coachId: number;
        coachName: string;
        totalScheduled: number;
        totalCompleted: number;
        totalExcused: number;
        scheduledByWeek: Record<string, number>;
        completedByWeek: Record<string, number>;
        engagementByWeek: Record<string, number>;
        scheduledByDay: Record<string, number>;
        completedByDay: Record<string, number>;
      }>();

      for (const wd of weeklyData) {
        for (const ce of wd.coaches) {
          if (!coachMap.has(ce.coachId)) {
            coachMap.set(ce.coachId, {
              coachId: ce.coachId,
              coachName: ce.coachName,
              totalScheduled: 0,
              totalCompleted: 0,
              totalExcused: 0,
              scheduledByWeek: {},
              completedByWeek: {},
              engagementByWeek: {},
              scheduledByDay: {},
              completedByDay: {},
            });
          }
          const entry = coachMap.get(ce.coachId)!;
          entry.totalScheduled += ce.scheduled;
          entry.totalCompleted += ce.completed;
          entry.totalExcused += ce.excused;
          entry.scheduledByWeek[wd.weekStart] = ce.scheduled;
          entry.completedByWeek[wd.weekStart] = ce.completed;
          entry.engagementByWeek[wd.weekStart] = ce.pct;
        }
      }

      // Add computed fields the frontend expects
      const enrichedCoaches = [...coachMap.values()].map(c => {
        const eff = Math.max(c.totalScheduled - (c.totalExcused ?? 0), 1);
        const overallEngagementPct = c.totalScheduled > 0
          ? Math.round((c.totalCompleted / eff) * 1000) / 10
          : 0;
        const weekCount = Object.keys(c.engagementByWeek).length;
        const weeklyAvg = weekCount > 0
          ? Math.round(Object.values(c.engagementByWeek).reduce((s, v) => s + v, 0) / weekCount * 10) / 10
          : 0;
        return {
          ...c,
          overallEngagementPct,
          weeklyAvg,
          engagementByDay: {} as Record<string, number>,
        };
      });

      return {
        coaches: enrichedCoaches,
        weeks: weeks,
        weeklyData,
      };
    }),

  /** Clients not yet completed today. */
  getTodayPendingClients: protectedProcedure
    .input(
      z.object({
        coachId: z.number(),
        date: z.string(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const db = await requireDb();
      const weekStart = getMonday(input.date);
      const dayKey = getDayKey(input.date);
      if (!dayKey) return [];

      const [coach] = await db.select().from(coaches).where(eq(coaches.id, input.coachId)).limit(1);
      if (!coach) return [];
      if (HIDDEN_COACH_NAMES.includes(coach.name) && ctx.user?.role !== "admin") return [];

      const roster = await fetchRosterForCoach(coach.name);
      const todayClients = roster[dayKey] ?? [];

      // Get completions for today
      const completions = await db
        .select()
        .from(clientCheckIns)
        .where(
          and(
            eq(clientCheckIns.coachId, input.coachId),
            eq(clientCheckIns.weekStart, weekStart),
            eq(clientCheckIns.dayOfWeek, dayKey),
          ),
        );

      const completedSet = new Set(
        completions.filter((c) => c.completedAt != null).map((c) => c.clientName),
      );

      // Get approved excuses
      const excuses = await db
        .select()
        .from(excusedClients)
        .where(
          and(
            eq(excusedClients.coachId, input.coachId),
            eq(excusedClients.weekStart, weekStart),
            eq(excusedClients.dayOfWeek, dayKey),
            eq(excusedClients.status, "approved"),
          ),
        );

      const excusedSet = new Set(excuses.map((e) => e.clientName));

      return todayClients.filter((name) => !completedSet.has(name) && !excusedSet.has(name));
    }),

  /** Mark a client check-in as completed. */
  markComplete: protectedProcedure
    .input(
      z.object({
        coachId: z.number(),
        coachName: z.string(),
        clientName: z.string(),
        dayOfWeek: z.enum(["monday", "tuesday", "wednesday", "thursday", "friday"]),
        weekStart: z.string(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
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
            completedByUserId: ctx.user.id,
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
        completedByUserId: ctx.user.id,
      });
      return { id: result.insertId };
    }),

  /** Undo a completion. */
  undoComplete: protectedProcedure
    .input(
      z.object({
        coachId: z.number(),
        clientName: z.string(),
        dayOfWeek: z.enum(["monday", "tuesday", "wednesday", "thursday", "friday"]),
        weekStart: z.string(),
      }),
    )
    .mutation(async ({ input }) => {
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

      return { success: true };
    }),

  /** Toggle the clientSubmitted flag. */
  toggleClientSubmitted: protectedProcedure
    .input(
      z.object({
        coachId: z.number().optional(),
        clientName: z.string(),
        dayOfWeek: z.enum(["monday", "tuesday", "wednesday", "thursday", "friday"]),
        weekStart: z.string(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();

      // Resolve coachId: if not provided, look up from user's linked coach
      let coachId = input.coachId;
      if (!coachId) {
        const [myCoach] = await db.select().from(coaches).where(eq(coaches.userId, ctx.user.id)).limit(1);
        if (!myCoach) throw new TRPCError({ code: "BAD_REQUEST", message: "No coach profile linked" });
        coachId = myCoach.id;
      }

      const [coach] = await db.select().from(coaches).where(eq(coaches.id, coachId)).limit(1);
      if (!coach) throw new TRPCError({ code: "NOT_FOUND", message: "Coach not found" });

      // Find existing row
      const existing = await db
        .select()
        .from(clientCheckIns)
        .where(
          and(
            eq(clientCheckIns.coachId, coachId),
            eq(clientCheckIns.clientName, input.clientName),
            eq(clientCheckIns.dayOfWeek, input.dayOfWeek),
            eq(clientCheckIns.weekStart, input.weekStart),
          ),
        )
        .limit(1);

      if (existing.length > 0) {
        const newVal = existing[0].clientSubmitted === 1 ? 0 : 1;
        await db
          .update(clientCheckIns)
          .set({
            clientSubmitted: newVal,
            clientSubmittedAt: newVal === 1 ? new Date() : null,
          })
          .where(eq(clientCheckIns.id, existing[0].id));
        return { id: existing[0].id, clientSubmitted: newVal === 1 };
      }

      // Create new row with clientSubmitted = true
      const [result] = await db.insert(clientCheckIns).values({
        coachId,
        coachName: coach.name,
        clientName: input.clientName,
        dayOfWeek: input.dayOfWeek,
        weekStart: input.weekStart,
        clientSubmitted: 1,
        clientSubmittedAt: new Date(),
      });
      return { id: result.insertId, clientSubmitted: true };
    }),

  /** Submit a valid excuse request. */
  submitExcuse: protectedProcedure
    .input(
      z.object({
        coachId: z.number(),
        coachName: z.string(),
        clientName: z.string(),
        dayOfWeek: z.enum(["monday", "tuesday", "wednesday", "thursday", "friday"]),
        weekStart: z.string(),
        reason: z.string().min(1),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();

      // Check for existing excuse
      const existing = await db
        .select()
        .from(excusedClients)
        .where(
          and(
            eq(excusedClients.coachId, input.coachId),
            eq(excusedClients.clientName, input.clientName),
            eq(excusedClients.dayOfWeek, input.dayOfWeek),
            eq(excusedClients.weekStart, input.weekStart),
          ),
        )
        .limit(1);

      if (existing.length > 0) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "An excuse has already been submitted for this client/day/week",
        });
      }

      const [result] = await db.insert(excusedClients).values({
        coachId: input.coachId,
        coachName: input.coachName,
        clientName: input.clientName,
        dayOfWeek: input.dayOfWeek,
        weekStart: input.weekStart,
        reason: input.reason,
        status: "pending",
        submittedByUserId: ctx.user.id,
      });

      // Notify manager via Slack
      const managerSlackId = ENV.managerSlackId;
      if (managerSlackId && ENV.slackBotToken) {
        const appUrl = ENV.appUrl || "https://coach.databite.com.au";
        const message =
          `⚠️ *Valid Excuse Request*\n` +
          `*Coach:* ${input.coachName}\n` +
          `*Client:* ${input.clientName}\n` +
          `*Day:* ${input.dayOfWeek}\n` +
          `*Reason:* ${input.reason}\n\n` +
          `👉 <${appUrl}/client-checkins|Approve or reject>`;
        sendSlackDM(managerSlackId, message).catch(err => console.error("[Slack Notify] DM error:", err));
      }

      // Notify manager via Telegram
      if (ENV.telegramBotToken && ENV.telegramManagerChatId) {
        const tgMessage =
          `⚠️ Valid Excuse Request\n\n` +
          `Coach: ${input.coachName}\n` +
          `Client: ${input.clientName}\n` +
          `Day: ${input.dayOfWeek}\n` +
          `Reason: ${input.reason}\n\n` +
          `Open the app to approve or reject.`;
        fetch(`https://api.telegram.org/bot${ENV.telegramBotToken}/sendMessage`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: ENV.telegramManagerChatId, text: tgMessage }),
        }).catch(err => console.error("[Telegram Notify] error:", err));
      }

      return { id: result.insertId };
    }),

  /** Approve or reject an excuse. */
  reviewExcuse: adminProcedure
    .input(
      z.object({
        id: z.number(),
        status: z.enum(["approved", "rejected"]),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();

      await db
        .update(excusedClients)
        .set({
          status: input.status,
          reviewedByUserId: ctx.user.id,
          reviewedAt: new Date(),
        })
        .where(eq(excusedClients.id, input.id));

      return { success: true };
    }),

  /** Trigger Typeform backfill for current week. */
  syncTypeform: protectedProcedure.mutation(async () => {
    const results = await runTypeformBackfill();
    return results;
  }),

  /** Get ALL client check-in rows for a given week (across all coaches). */
  getWeekStatusAll: protectedProcedure
    .input(z.object({ weekStart: z.string() }))
    .query(async ({ ctx, input }) => {
      const db = await requireDb();
      const rows = await db
        .select()
        .from(clientCheckIns)
        .where(eq(clientCheckIns.weekStart, input.weekStart));
      // Admins can see hidden coach rows (for their own roster view)
      // Non-admins never see hidden coach data
      const isAdmin = ctx.user?.role === "admin";
      const filtered = isAdmin ? rows : rows.filter(r => !HIDDEN_COACH_NAMES.includes(r.coachName));
      return filtered.map((r) => ({
        id: r.id,
        coachId: r.coachId,
        coachName: r.coachName,
        clientName: r.clientName,
        dayOfWeek: r.dayOfWeek,
        weekStart: r.weekStart,
        completedAt: r.completedAt,
        completedByUserId: r.completedByUserId,
        clientSubmitted: r.clientSubmitted,
        clientSubmittedAt: r.clientSubmittedAt,
      }));
    }),

  /** Get the Google Sheets roster for a specific coach. */
  getRosterByCoach: protectedProcedure
    .input(z.object({ coachId: z.number(), weekStart: z.string().optional() }))
    .query(async ({ ctx, input }) => {
      const db = await requireDb();
      const [coach] = await db
        .select()
        .from(coaches)
        .where(eq(coaches.id, input.coachId))
        .limit(1);
      if (!coach) throw new TRPCError({ code: "NOT_FOUND", message: "Coach not found" });
      if (HIDDEN_COACH_NAMES.includes(coach.name) && ctx.user?.role !== "admin") {
        throw new TRPCError({ code: "NOT_FOUND", message: "Coach not found" });
      }
      const roster = await fetchRosterForCoach(coach.name);
      return roster as Record<DayKey, string[]>;
    }),

  /** Get active pauses for a coach. */
  getActivePauses: protectedProcedure
    .input(z.object({ coachId: z.number() }))
    .query(async ({ ctx, input }) => {
      const db = await requireDb();
      const [coach] = await db.select().from(coaches).where(eq(coaches.id, input.coachId)).limit(1);
      if (coach && HIDDEN_COACH_NAMES.includes(coach.name) && ctx.user?.role !== "admin") return [];
      const rows = await db
        .select()
        .from(pausedClients)
        .where(and(eq(pausedClients.coachId, input.coachId), isNull(pausedClients.resumedAt)));
      return rows.map((r) => r.clientName);
    }),

  /** Pause a client — excludes from disengagement tracking. */
  pauseClient: protectedProcedure
    .input(z.object({ coachId: z.number(), clientName: z.string() }))
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();
      // Check if already paused
      const [existing] = await db
        .select()
        .from(pausedClients)
        .where(and(eq(pausedClients.coachId, input.coachId), eq(pausedClients.clientName, input.clientName), isNull(pausedClients.resumedAt)))
        .limit(1);
      if (existing) {
        throw new TRPCError({ code: "CONFLICT", message: "Client is already paused" });
      }
      await db.insert(pausedClients).values({
        coachId: input.coachId,
        clientName: input.clientName,
        pausedByUserId: ctx.user.id,
      });
      return { ok: true };
    }),

  /** Resume a paused client. */
  resumeClient: protectedProcedure
    .input(z.object({ coachId: z.number(), clientName: z.string() }))
    .mutation(async ({ input }) => {
      const db = await requireDb();
      await db
        .update(pausedClients)
        .set({ resumedAt: sql`NOW()` })
        .where(and(eq(pausedClients.coachId, input.coachId), eq(pausedClients.clientName, input.clientName), isNull(pausedClients.resumedAt)));
      return { ok: true };
    }),

  /** Get excuses for a given week, optionally filtered by coach. */
  getExcusesForWeek: protectedProcedure
    .input(z.object({ weekStart: z.string(), coachId: z.number().optional() }))
    .query(async ({ ctx, input }) => {
      const db = await requireDb();
      const conditions = [eq(excusedClients.weekStart, input.weekStart)];
      if (input.coachId != null) {
        conditions.push(eq(excusedClients.coachId, input.coachId));
      }
      const rows = await db
        .select()
        .from(excusedClients)
        .where(and(...conditions));
      // If querying a specific coach, return all (admin already checked upstream)
      // If aggregate (no coachId), filter out hidden coaches for non-admins
      if (input.coachId != null) return rows;
      if (ctx.user?.role === "admin") return rows;
      const hiddenCoaches = await db.select({ id: coaches.id, name: coaches.name }).from(coaches).where(eq(coaches.isActive, 1));
      const hiddenIds = new Set(hiddenCoaches.filter(c => HIDDEN_COACH_NAMES.includes(c.name)).map(c => c.id));
      return rows.filter(r => !hiddenIds.has(r.coachId));
    }),

  /** Get clients with upcoming UPFRONT end dates (parsed from client names). */
  /** Import weekly stats snapshots (admin only — for importing Manus historical data). */
  importWeeklySnapshots: adminProcedure
    .input(z.array(z.object({
      coachId: z.number(),
      coachName: z.string(),
      weekStart: z.string(),
      scheduled: z.number(),
      completed: z.number(),
      engagementPct: z.number(),
    })))
    .mutation(async ({ input }) => {
      const db = await requireDb();
      let imported = 0;
      for (const r of input) {
        const snap = { scheduled: r.scheduled, completed: r.completed, missed: r.scheduled - r.completed, engagementPct: r.engagementPct, source: "manus" };
        const existing = await db.select().from(rosterWeeklySnapshots)
          .where(and(eq(rosterWeeklySnapshots.coachId, r.coachId), eq(rosterWeeklySnapshots.weekStart, r.weekStart)))
          .limit(1);
        if (existing.length > 0) {
          await db.update(rosterWeeklySnapshots).set({ snapshotJson: snap as any }).where(eq(rosterWeeklySnapshots.id, existing[0].id));
        } else {
          await db.insert(rosterWeeklySnapshots).values({ coachId: r.coachId, coachName: r.coachName, weekStart: r.weekStart, snapshotJson: snap as any });
        }
        imported++;
      }
      return { imported };
    }),

  getUpfrontAlertsAll: protectedProcedure.query(async () => {
    const db = await requireDb();
    const coachList = await db
      .select({ id: coaches.id, name: coaches.name })
      .from(coaches)
      .where(eq(coaches.isActive, 1));

    const months: Record<string, number> = { jan:0,feb:1,mar:2,apr:3,may:4,jun:5,jul:6,aug:7,sep:8,oct:9,nov:10,dec:11 };
    const now = new Date();

    const alerts: Array<{
      coachId: number;
      coachName: string;
      clientName: string;
      dayOfWeek: string;
      offerType: string;
      endDate: string;
      daysLeft: number;
    }> = [];

    for (const coach of coachList) {
      const roster = await fetchRawRosterForCoach(coach.name);
      for (const day of DAYS) {
        const clients = roster[day] ?? [];
        for (const clientName of clients) {
          // Match UPFRONT or DEC OFFER followed by a date
          const matchUpfront = clientName.match(/UPFRONT\s*[-–—]\s*(\d{1,2}[\s/.-]+\w+[\s/.-]*\d{0,4})/i);
          const matchDec = clientName.match(/DEC\s*OFFER\s*[-–—]?\s*(\d{1,2}[\s/.-]+\w+[\s/.-]*\d{0,4})/i);
          const match = matchUpfront || matchDec;
          const offerType = matchUpfront ? "UPFRONT" : matchDec ? "DEC OFFER" : null;
          if (!match || !offerType) continue;

          const raw = match[1].trim();
          let parsed: Date | null = null;

          // Try "12 Apr 2026" or "12 Apr" or "12 APRIL 26"
          const namedMonth = raw.match(/^(\d{1,2})\s+(\w{3,})\s*(\d{2,4})?$/i);
          if (namedMonth) {
            const d = parseInt(namedMonth[1]);
            const m = months[namedMonth[2].toLowerCase().slice(0, 3)];
            const y = namedMonth[3] ? (namedMonth[3].length === 2 ? 2000 + parseInt(namedMonth[3]) : parseInt(namedMonth[3])) : now.getFullYear();
            if (m !== undefined) parsed = new Date(y, m, d);
          }
          // Try "12/04/2026" or "12/04"
          if (!parsed) {
            const slashed = raw.match(/^(\d{1,2})[/.-](\d{1,2})[/.-]?(\d{2,4})?$/);
            if (slashed) {
              const d = parseInt(slashed[1]);
              const m = parseInt(slashed[2]) - 1;
              const y = slashed[3] ? (slashed[3].length === 2 ? 2000 + parseInt(slashed[3]) : parseInt(slashed[3])) : now.getFullYear();
              parsed = new Date(y, m, d);
            }
          }

          if (parsed && !isNaN(parsed.getTime())) {
            if (parsed < now && !raw.match(/\d{4}/)) parsed.setFullYear(parsed.getFullYear() + 1);
            const daysLeft = Math.ceil((parsed.getTime() - now.getTime()) / 86400000);
            const endDate = `${parsed.getFullYear()}-${String(parsed.getMonth()+1).padStart(2,"0")}-${String(parsed.getDate()).padStart(2,"0")}`;
            // Show alerts from 14 days before to 7 days after
            if (daysLeft <= 14 && daysLeft >= -7) {
              alerts.push({ coachId: coach.id, coachName: coach.name, clientName, dayOfWeek: day, offerType, endDate, daysLeft });
            }
          }
        }
      }
    }

    return alerts.sort((a, b) => a.daysLeft - b.daysLeft);
  }),

  /** Public: client self-check-in. Finds the client by name (case-insensitive) and marks submitted. */
  clientSelfCheckin: publicProcedure
    .input(
      z.object({
        clientName: z.string().min(1),
      }),
    )
    .mutation(async ({ input }) => {
      const db = await requireDb();

      // Determine current week (Melbourne time) and day of week
      const melbNow = new Date(new Date().toLocaleString("en-US", { timeZone: "Australia/Melbourne" }));
      const dayIdx = melbNow.getDay(); // 0=Sun
      const diff = melbNow.getDate() - dayIdx + (dayIdx === 0 ? -6 : 1);
      const monday = new Date(melbNow);
      monday.setDate(diff);
      const weekStart = `${monday.getFullYear()}-${String(monday.getMonth() + 1).padStart(2, "0")}-${String(monday.getDate()).padStart(2, "0")}`;

      const dayNames = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;
      const todayName = dayNames[melbNow.getDay()];
      if (!["monday", "tuesday", "wednesday", "thursday", "friday"].includes(todayName)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Check-ins are only available Monday to Friday." });
      }
      const dayOfWeek = todayName as "monday" | "tuesday" | "wednesday" | "thursday" | "friday";

      // Find client in any active coach's roster for today
      const allCoaches = await db.select().from(coaches).where(eq(coaches.isActive, 1));
      let foundCoach: { id: number; name: string } | null = null;
      let foundClientName: string | null = null;
      const searchName = input.clientName.toLowerCase().trim();

      for (const coach of allCoaches) {
        const roster = await fetchRosterForCoach(coach.name);
        const dayClients: string[] = (roster as Record<string, string[]>)[dayOfWeek] ?? [];
        const match = dayClients.find((c) => c.toLowerCase().includes(searchName));
        if (match) {
          foundCoach = { id: coach.id, name: coach.name };
          foundClientName = match;
          break;
        }
      }

      if (!foundCoach || !foundClientName) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Could not find your name on today's roster. Please check with your coach." });
      }

      // Upsert check-in row with clientSubmitted = true
      const existing = await db
        .select()
        .from(clientCheckIns)
        .where(
          and(
            eq(clientCheckIns.coachId, foundCoach.id),
            eq(clientCheckIns.clientName, foundClientName),
            eq(clientCheckIns.dayOfWeek, dayOfWeek),
            eq(clientCheckIns.weekStart, weekStart),
          ),
        )
        .limit(1);

      if (existing.length > 0) {
        if (existing[0].clientSubmitted === 1) {
          return { alreadySubmitted: true, clientName: foundClientName, coachName: foundCoach.name, dayOfWeek };
        }
        await db
          .update(clientCheckIns)
          .set({ clientSubmitted: 1, clientSubmittedAt: new Date() })
          .where(eq(clientCheckIns.id, existing[0].id));
        return { alreadySubmitted: false, clientName: foundClientName, coachName: foundCoach.name, dayOfWeek };
      }

      await db.insert(clientCheckIns).values({
        coachId: foundCoach.id,
        coachName: foundCoach.name,
        clientName: foundClientName,
        dayOfWeek,
        weekStart,
        clientSubmitted: 1,
        clientSubmittedAt: new Date(),
      });

      return { alreadySubmitted: false, clientName: foundClientName, coachName: foundCoach.name, dayOfWeek };
    }),
});

// ─── Coaches Router ────────────────────────────────────────────────────────────

const coachesRouter = t.router({
  /** All active coaches. */
  list: protectedProcedure.query(async ({ ctx }) => {
    const db = await requireDb();
    const all = await db.select().from(coaches).where(eq(coaches.isActive, 1)).orderBy(asc(coaches.name));
    if (ctx.user?.role === "admin") return all;
    return all.filter(c => !HIDDEN_COACH_NAMES.includes(c.name));
  }),

  /** Coach profile linked to current user. */
  myCoach: protectedProcedure.query(async ({ ctx }) => {
    const db = await requireDb();
    const [coach] = await db
      .select()
      .from(coaches)
      .where(eq(coaches.userId, ctx.user.id))
      .limit(1);
    return coach ?? null;
  }),

  /** Coaches with no userId linked. */
  unclaimed: protectedProcedure.query(async () => {
    const db = await requireDb();
    return db
      .select()
      .from(coaches)
      .where(and(eq(coaches.isActive, 1), isNull(coaches.userId)));
  }),

  /** Submission streaks per coach. */
  streaks: protectedProcedure.query(async () => {
    const db = await requireDb();
    const today = getTodayMelbourne();

    const coachList = await db
      .select({ id: coaches.id, name: coaches.name })
      .from(coaches)
      .where(eq(coaches.isActive, 1));

    const results: Array<{
      coachId: number;
      coachName: string;
      currentStreak: number;
      longestStreak: number;
    }> = [];

    for (const coach of coachList) {
      // Get all records for this coach ordered by date desc
      const records = await db
        .select({ recordDate: checkinRecords.recordDate, morningSubmittedAt: checkinRecords.morningSubmittedAt })
        .from(checkinRecords)
        .where(eq(checkinRecords.coachId, coach.id))
        .orderBy(desc(checkinRecords.recordDate));

      const submittedDates = new Set(
        records.filter((r) => r.morningSubmittedAt).map((r) => r.recordDate),
      );

      // Calculate current streak (consecutive weekdays ending at today or yesterday)
      let current = 0;
      let checkDate = today;
      // If today has no submission yet, start checking from yesterday
      if (!submittedDates.has(checkDate)) {
        checkDate = addDays(checkDate, -1);
      }
      while (true) {
        // Skip weekends
        const dayOfWeek = getDayKey(checkDate);
        if (!dayOfWeek) {
          checkDate = addDays(checkDate, -1);
          continue;
        }
        if (submittedDates.has(checkDate)) {
          current++;
          checkDate = addDays(checkDate, -1);
        } else {
          break;
        }
        // Safety: don't go back more than 365 days
        if (current > 365) break;
      }

      // Calculate longest streak
      const sortedDates = Array.from(submittedDates).sort();
      let longest = 0;
      let streak = 0;
      let prevDate = "";
      for (const d of sortedDates) {
        if (!prevDate) {
          streak = 1;
        } else {
          // Check if this is the next weekday after prevDate
          let expected = addDays(prevDate, 1);
          while (expected <= d && !getDayKey(expected)) {
            expected = addDays(expected, 1);
          }
          if (expected === d) {
            streak++;
          } else {
            streak = 1;
          }
        }
        longest = Math.max(longest, streak);
        prevDate = d;
      }

      results.push({
        coachId: coach.id,
        coachName: coach.name,
        currentStreak: current,
        longestStreak: longest,
      });
    }

    return results;
  }),

  /** Create new coach. */
  create: adminProcedure
    .input(
      z.object({
        name: z.string().min(1),
        email: z.string().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const db = await requireDb();
      const [result] = await db.insert(coaches).values({
        name: input.name,
        email: input.email,
      });
      return { id: result.insertId };
    }),

  /** Update coach. */
  update: adminProcedure
    .input(
      z.object({
        id: z.number(),
        name: z.string().optional(),
        email: z.string().optional(),
        isActive: z.number().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const db = await requireDb();
      const { id, ...updates } = input;
      const setObj: Record<string, any> = {};
      if (updates.name !== undefined) setObj.name = updates.name;
      if (updates.email !== undefined) setObj.email = updates.email;
      if (updates.isActive !== undefined) setObj.isActive = updates.isActive;

      if (Object.keys(setObj).length > 0) {
        await db.update(coaches).set(setObj).where(eq(coaches.id, id));
      }
      return { success: true };
    }),

  /** Link current user to a coach profile. */
  claimProfile: protectedProcedure
    .input(
      z.object({
        coachId: z.number(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();

      // Check not already claimed
      const [existing] = await db
        .select()
        .from(coaches)
        .where(eq(coaches.id, input.coachId))
        .limit(1);

      if (!existing) throw new TRPCError({ code: "NOT_FOUND", message: "Coach not found" });
      if (existing.userId) {
        throw new TRPCError({ code: "CONFLICT", message: "This coach profile is already claimed" });
      }

      await db
        .update(coaches)
        .set({ userId: ctx.user.id, email: ctx.user.email })
        .where(eq(coaches.id, input.coachId));

      return { success: true };
    }),

  /** Link a user to a coach (admin). */
  linkUser: adminProcedure
    .input(
      z.object({
        coachId: z.number(),
        userId: z.number(),
      }),
    )
    .mutation(async ({ input }) => {
      const db = await requireDb();
      await db.update(coaches).set({ userId: input.userId }).where(eq(coaches.id, input.coachId));
      return { success: true };
    }),

  /** Update coach's Slack/reminder settings. */
  updateSlackConfig: adminProcedure
    .input(
      z.object({
        id: z.number().optional(),
        coachId: z.number().optional(),
        slackUserId: z.string().optional(),
        timezone: z.string().optional(),
        reminderTimes: z.array(z.string()).optional(),
        workdays: z.union([z.array(z.string()), z.array(z.number())]).optional(),
        remindersEnabled: z.union([z.number(), z.boolean()]).optional(),
        leaveStartDate: z.string().nullable().optional(),
        leaveEndDate: z.string().nullable().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const db = await requireDb();
      const id = input.id ?? input.coachId;
      if (!id) throw new TRPCError({ code: "BAD_REQUEST", message: "id or coachId required" });
      const setObj: Record<string, any> = {};
      if (input.slackUserId !== undefined) setObj.slackUserId = input.slackUserId;
      if (input.timezone !== undefined) setObj.timezone = input.timezone;
      if (input.reminderTimes !== undefined) setObj.reminderTimes = input.reminderTimes;
      if (input.workdays !== undefined) setObj.workdays = input.workdays;
      if (input.remindersEnabled !== undefined) setObj.remindersEnabled = typeof input.remindersEnabled === "boolean" ? (input.remindersEnabled ? 1 : 0) : input.remindersEnabled;
      if (input.leaveStartDate !== undefined) setObj.leaveStartDate = input.leaveStartDate;
      if (input.leaveEndDate !== undefined) setObj.leaveEndDate = input.leaveEndDate;

      if (Object.keys(setObj).length > 0) {
        await db.update(coaches).set(setObj).where(eq(coaches.id, id));
      }
      return { success: true };
    }),
});

// ─── Performance Router ────────────────────────────────────────────────────────

const performanceRouter = t.router({
  /** Business-wide and per-coach green/yellow/red counts vs 70% target. */
  kpiSummary: protectedProcedure.query(async ({ ctx }) => {
    const db = await requireDb();

    const allCoachRows = await db
      .select({ id: coaches.id, name: coaches.name })
      .from(coaches)
      .where(eq(coaches.isActive, 1));
    // Head coaches and non-admins never see hidden coaches (Rich)
    const isAdmin = ctx.user?.role === "admin";
    const coachList = isAdmin ? allCoachRows : allCoachRows.filter(c => !HIDDEN_COACH_NAMES.includes(c.name));

    const allRatings = await db.select().from(clientRatings);

    const TARGET = 70; // 70% green target

    const coachStats = coachList.map((coach) => {
      const coachRatings = allRatings.filter((r) => r.coachId === coach.id);
      const green = coachRatings.filter((r) => r.rating === "green").length;
      const yellow = coachRatings.filter((r) => r.rating === "yellow").length;
      const red = coachRatings.filter((r) => r.rating === "red").length;
      const total = green + yellow + red;
      const greenPct = total > 0 ? Math.round((green / total) * 100) : 0;

      return {
        coachId: coach.id,
        coachName: coach.name,
        green,
        yellow,
        red,
        total,
        greenPct,
        meetsTarget: greenPct >= TARGET,
      };
    });

    const totalGreen = coachStats.reduce((s, c) => s + c.green, 0);
    const totalYellow = coachStats.reduce((s, c) => s + c.yellow, 0);
    const totalRed = coachStats.reduce((s, c) => s + c.red, 0);
    const totalAll = totalGreen + totalYellow + totalRed;
    const overallGreenPct = totalAll > 0 ? Math.round((totalGreen / totalAll) * 100) : 0;

    return {
      target: TARGET,
      overall: {
        green: totalGreen,
        yellow: totalYellow,
        red: totalRed,
        total: totalAll,
        greenPct: overallGreenPct,
        meetsTarget: overallGreenPct >= TARGET,
      },
      coaches: coachStats,
    };
  }),

  /** Get roster for a coach (from Google Sheets). Accepts coachName or coachId. */
  rosterForCoach: protectedProcedure
    .input(
      z.object({
        coachName: z.string().optional(),
        coachId: z.number().optional(),
        weekStart: z.string().optional(),
      }),
    )
    .query(async ({ input }) => {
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
          }
        }
      }
      const allClients = new Set<string>();
      for (const day of DAYS) {
        for (const c of roster[day] ?? []) allClients.add(c);
      }
      return { ...roster, clients: [...allClients].sort(), rawNameMap };
    }),

  /** Move a client from one day to another for a specific week. */
  moveClientDay: protectedProcedure
    .input(z.object({
      coachId: z.number(),
      weekStart: z.string(),
      clientName: z.string(),
      newDay: z.enum(["monday", "tuesday", "wednesday", "thursday", "friday"]),
    }))
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();
      // Upsert the override
      const existing = await db.select().from(rosterDayOverrides).where(and(
        eq(rosterDayOverrides.coachId, input.coachId),
        eq(rosterDayOverrides.weekStart, input.weekStart),
        eq(rosterDayOverrides.clientName, input.clientName),
      )).limit(1);
      if (existing.length > 0) {
        await db.update(rosterDayOverrides)
          .set({ dayOfWeek: input.newDay, createdByUserId: ctx.user.id })
          .where(eq(rosterDayOverrides.id, existing[0].id));
      } else {
        await db.insert(rosterDayOverrides).values({
          coachId: input.coachId,
          weekStart: input.weekStart,
          clientName: input.clientName,
          dayOfWeek: input.newDay,
          createdByUserId: ctx.user.id,
        });
      }
      // Move any existing check-in row to the new day
      const checkins = await db.select().from(clientCheckIns).where(and(
        eq(clientCheckIns.coachId, input.coachId),
        eq(clientCheckIns.weekStart, input.weekStart),
        eq(clientCheckIns.clientName, input.clientName),
      ));
      for (const c of checkins) {
        if (c.dayOfWeek !== input.newDay) {
          // Check if there's already a row on the new day (rare but possible)
          const conflict = checkins.find(x => x.dayOfWeek === input.newDay);
          if (conflict) {
            // Delete the old day row, keep the new day row
            await db.delete(clientCheckIns).where(eq(clientCheckIns.id, c.id));
          } else {
            await db.update(clientCheckIns).set({ dayOfWeek: input.newDay }).where(eq(clientCheckIns.id, c.id));
          }
        }
      }
      return { ok: true };
    }),

  /** Remove a client's day override for a specific week. */
  resetClientDay: protectedProcedure
    .input(z.object({
      coachId: z.number(),
      weekStart: z.string(),
      clientName: z.string(),
    }))
    .mutation(async ({ input }) => {
      const db = await requireDb();
      await db.delete(rosterDayOverrides).where(and(
        eq(rosterDayOverrides.coachId, input.coachId),
        eq(rosterDayOverrides.weekStart, input.weekStart),
        eq(rosterDayOverrides.clientName, input.clientName),
      ));
      return { ok: true };
    }),

  /** All client ratings.
   * Head coaches (Steve) get this too but with hidden coaches (Rich) filtered out. */
  allRatings: headCoachProcedure.query(async ({ ctx }) => {
    const db = await requireDb();
    const rows = await db.select().from(clientRatings).orderBy(asc(clientRatings.coachId), asc(clientRatings.clientName));
    if (ctx.isAdmin) return rows;
    // Head coach: exclude hidden coaches
    const hiddenCoachRows = await db.select({ id: coaches.id, name: coaches.name }).from(coaches).where(eq(coaches.isActive, 1));
    const hiddenIds = new Set(hiddenCoachRows.filter(c => HIDDEN_COACH_NAMES.includes(c.name)).map(c => c.id));
    return rows.filter(r => !hiddenIds.has(r.coachId));
  }),

  /** Milestone contact status for all clients (for showing contacted badges on Client Progress). */
  milestoneStatusAll: protectedProcedure.query(async () => {
    const db = await requireDb();
    const rows = await db.select({
      clientName: onboardingClients.clientName,
      coach: onboardingClients.coach,
      m2: onboardingClients.milestone2ContactedAt,
      m4: onboardingClients.milestone4ContactedAt,
      m8: onboardingClients.milestone8ContactedAt,
      m12: onboardingClients.milestone12ContactedAt,
    }).from(onboardingClients);
    return rows.map(r => ({
      clientName: r.clientName,
      coachName: r.coach,
      milestone2: r.m2,
      milestone4: r.m4,
      milestone8: r.m8,
      milestone12: r.m12,
    }));
  }),

  /** Ratings for current user's coach. */
  myRatings: protectedProcedure.query(async ({ ctx }) => {
    const db = await requireDb();
    const [myCoach] = await db.select().from(coaches).where(eq(coaches.userId, ctx.user.id)).limit(1);
    if (!myCoach) return [];

    return db
      .select()
      .from(clientRatings)
      .where(eq(clientRatings.coachId, myCoach.id))
      .orderBy(asc(clientRatings.clientName));
  }),

  /** Aggregated weekly summary. */
  getWeeklySummary: adminProcedure
    .input(
      z.object({
        weekStart: z.string(),
        excludeHidden: z.boolean().optional(),
      }),
    )
    .query(async ({ input }) => {
      const db = await requireDb();
      const allCoachRows = await db
        .select({ id: coaches.id, name: coaches.name, workdays: coaches.workdays })
        .from(coaches)
        .where(eq(coaches.isActive, 1));
      let coachList = allCoachRows.filter(c => !EXCLUDED_FROM_STATS.includes(c.name));
      // Filter coaches whose stats inclusion date is after this week
      coachList = coachList.filter(c => {
        const includeFrom = STATS_INCLUSION_DATE[c.name];
        return !includeFrom || input.weekStart >= includeFrom;
      });
      if (input.excludeHidden) {
        coachList = coachList.filter(c => !HIDDEN_COACH_NAMES.includes(c.name));
      }

      const coachSummaries: Array<{
        coachId: number;
        coachName: string;
        scheduled: number;
        completed: number;
        excused: number;
        pct: number;
        moodScores: number[];
        avgMood: number | null;
        morningSubmitted: boolean;
        followupSubmitted: boolean;
        disengagementSubmitted: boolean;
      }> = [];

      // Check if this is a past week with snapshots
      const todayMelb = getTodayMelbourne();
      const currentWeekMon = getMonday(todayMelb);
      const isPastWeek = input.weekStart < currentWeekMon;

      const snapshots = isPastWeek
        ? await db.select().from(rosterWeeklySnapshots).where(eq(rosterWeeklySnapshots.weekStart, input.weekStart))
        : [];
      const snapMap = new Map(snapshots.map(s => [s.coachId, s.snapshotJson as any]));

      for (const coach of coachList) {
        const snap = snapMap.get(coach.id);
        let scheduled: number;
        let completed: number;
        let excusedCount: number;
        let effectiveScheduled: number;

        if (isPastWeek && snap?.scheduled != null) {
          // Use snapshot for scheduled but LIVE completed + excuse counts (late check-ins count)
          scheduled = snap.scheduled;
          const liveCompletions = await db.select().from(clientCheckIns).where(and(
            eq(clientCheckIns.coachId, coach.id), eq(clientCheckIns.weekStart, input.weekStart),
          ));
          completed = liveCompletions.filter(c => c.completedAt != null).length;
          const liveExcuses = await db.select().from(excusedClients).where(and(
            eq(excusedClients.coachId, coach.id), eq(excusedClients.weekStart, input.weekStart), eq(excusedClients.status, "approved"),
          ));
          excusedCount = liveExcuses.length;
          effectiveScheduled = Math.max(scheduled - excusedCount, 0);
        } else {
          // Live calculation for current week (exclude paused clients)
          const roster = await fetchRosterForCoach(coach.name);
          const paused = await db.select().from(pausedClients)
            .where(and(eq(pausedClients.coachId, coach.id), isNull(pausedClients.resumedAt)));
          const pausedSet = new Set(paused.map(p => p.clientName));
          scheduled = 0;
          for (const day of DAYS) scheduled += (roster[day] ?? []).filter(c => !pausedSet.has(c)).length;

          const completions = await db
            .select()
            .from(clientCheckIns)
            .where(and(eq(clientCheckIns.coachId, coach.id), eq(clientCheckIns.weekStart, input.weekStart)));
          completed = completions.filter((c) => c.completedAt != null).length;

          const excuses = await db
            .select()
            .from(excusedClients)
            .where(
              and(
                eq(excusedClients.coachId, coach.id),
                eq(excusedClients.weekStart, input.weekStart),
                eq(excusedClients.status, "approved"),
              ),
            );
          excusedCount = excuses.length;
          effectiveScheduled = Math.max(scheduled - excusedCount, 0);
        }
        const pct = effectiveScheduled > 0 ? Math.round((completed / effectiveScheduled) * 1000) / 10 : 0;

        // Get checkin records for the week (Monday to Friday)
        const weekEnd = addDays(input.weekStart, 4);
        const records = await db
          .select()
          .from(checkinRecords)
          .where(
            and(
              eq(checkinRecords.coachId, coach.id),
              gte(checkinRecords.recordDate, input.weekStart),
              lte(checkinRecords.recordDate, weekEnd),
            ),
          );

        const moods = records.filter((r) => r.moodScore != null).map((r) => r.moodScore!);
        const avgMood = moods.length > 0 ? moods.reduce((a, b) => a + b, 0) / moods.length : null;

        coachSummaries.push({
          coachId: coach.id,
          coachName: coach.name,
          scheduled,
          completed,
          excused: excusedCount,
          pct,
          moodScores: moods,
          avgMood,
          morningSubmitted: records.some((r) => r.morningSubmittedAt),
          followupSubmitted: records.some((r) => r.followupSubmittedAt),
          disengagementSubmitted: records.some((r) => r.disengagementSubmittedAt),
        });
      }

      const totalScheduled = coachSummaries.reduce((s, c) => s + c.scheduled, 0);
      const totalCompleted = coachSummaries.reduce((s, c) => s + c.completed, 0);
      const totalExcused = coachSummaries.reduce((s, c) => s + c.excused, 0);
      const effectiveTotal = Math.max(totalScheduled - totalExcused, 0);
      const overallPct = effectiveTotal > 0 ? Math.round((totalCompleted / effectiveTotal) * 1000) / 10 : 0;

      // ── Coach Activity data ──
      const weekEnd = addDays(input.weekStart, 4);
      const allRecords = await db
        .select()
        .from(checkinRecords)
        .where(
          and(
            gte(checkinRecords.recordDate, input.weekStart),
            lte(checkinRecords.recordDate, weekEnd),
          ),
        );

      // Determine how many weekdays have elapsed so far this week (for current/partial weeks)
      const today = getTodayMelbourne();
      let elapsedWeekdays = 5;
      if (weekEnd > today) {
        const todayDate = new Date(today + "T12:00:00+10:00");
        const weekStartDate = new Date(input.weekStart + "T12:00:00+10:00");
        const diff = Math.floor((todayDate.getTime() - weekStartDate.getTime()) / 86400000) + 1;
        elapsedWeekdays = Math.max(1, Math.min(5, diff));
      }

      const coachActivity = coachList.map((coach) => {
        const coachRecords = allRecords.filter((r) => r.coachId === coach.id);
        const morningDays = coachRecords.filter((r) => r.morningSubmittedAt).length;
        const followupDays = coachRecords.filter((r) => r.followupSubmittedAt).length;
        const totalFollowupMsgs = coachRecords.reduce((s, r) => s + (r.followupCount ?? 0), 0);
        const totalDisengagementMsgs = coachRecords.reduce((s, r) => s + (r.disengagementCount ?? 0), 0);

        // Parse per-coach workdays (e.g. [2,5] for Tue/Fri) — default Mon-Fri
        let coachWorkdays: number[] = [1, 2, 3, 4, 5];
        if (coach.workdays) {
          try {
            const parsed = (typeof coach.workdays === "string" ? JSON.parse(coach.workdays) : coach.workdays) as number[];
            if (Array.isArray(parsed) && parsed.length > 0) coachWorkdays = parsed.filter(d => d >= 1 && d <= 5);
          } catch { /* use default */ }
        }
        // For partial weeks, only count coach workdays that have elapsed
        const workdayCount = weekEnd > today
          ? coachWorkdays.filter(d => d <= elapsedWeekdays).length
          : coachWorkdays.length;

        return {
          coachId: coach.id,
          coachName: coach.name,
          morningDays,
          workdayCount: Math.max(1, workdayCount),
          followupDays,
          totalFollowupMsgs,
          totalDisengagementMsgs,
        };
      });

      // ── Engagement stats per coach ──
      const engagementStats = coachSummaries.map((c) => ({
        coachId: c.coachId,
        coachName: c.coachName,
        scheduled: c.scheduled,
        completed: c.completed,
        missed: c.scheduled - c.completed,
        engagementPct: c.pct,
      }));

      // ── Disengaged clients this week ──
      const disengagedThisWeek: Array<{
        coachId: number;
        coachName: string;
        clientName: string;
        consecutiveMissed: number;
      }> = [];
      for (const coach of coachList) {
        const results = await computeDisengagedClients(coach.id, coach.name, input.weekStart);
        for (const r of results) {
          disengagedThisWeek.push({
            coachId: r.coachId,
            coachName: r.coachName,
            clientName: r.clientName,
            consecutiveMissed: r.consecutiveMissed,
          });
        }
      }

      // ── Engagement trend (compare to previous week — use snapshots if available) ──
      const prevWeekStart = addDays(input.weekStart, -7);
      const prevSnapshots = await db.select().from(rosterWeeklySnapshots)
        .where(eq(rosterWeeklySnapshots.weekStart, prevWeekStart));
      const prevSnapMap = new Map(prevSnapshots.map(s => [s.coachId, s.snapshotJson as any]));

      let prevTotalScheduled = 0;
      let prevTotalCompleted = 0;
      for (const coach of coachList) {
        const prevSnap = prevSnapMap.get(coach.id);
        if (prevSnap?.scheduled != null) {
          prevTotalScheduled += prevSnap.scheduled;
          prevTotalCompleted += prevSnap.completed ?? 0;
        } else {
          const roster = await fetchRosterForCoach(coach.name);
          let scheduled = 0;
          for (const day of DAYS) scheduled += (roster[day] ?? []).length;
          const completions = await db
            .select()
            .from(clientCheckIns)
            .where(and(eq(clientCheckIns.coachId, coach.id), eq(clientCheckIns.weekStart, prevWeekStart)));
          const completed = completions.filter((c) => c.completedAt != null).length;
          prevTotalScheduled += scheduled;
          prevTotalCompleted += completed;
        }
      }
      const prevPct = prevTotalScheduled > 0 ? Math.round((prevTotalCompleted / prevTotalScheduled) * 100) : 0;
      const engagementTrend = overallPct - prevPct;

      // ── Disengaged trend ──
      let prevDisengagedCount = 0;
      for (const coach of coachList) {
        const results = await computeDisengagedClients(coach.id, coach.name, prevWeekStart);
        prevDisengagedCount += results.length;
      }
      const disengagedTrend = disengagedThisWeek.length - prevDisengagedCount;

      // ── Client Health (from clientRatings table) ──
      const allRatings = await db.select().from(clientRatings);
      const green = allRatings.filter((r) => r.rating === "green").length;
      const yellow = allRatings.filter((r) => r.rating === "yellow").length;
      const red = allRatings.filter((r) => r.rating === "red").length;
      const totalRated = green + yellow + red;
      const greenPct = totalRated > 0 ? Math.round((green / totalRated) * 100) : 0;

      return {
        weekStart: input.weekStart,
        totalScheduled,
        totalCompleted,
        overallEngagementPct: overallPct,
        engagementTrend,
        disengagedThisWeek,
        disengagedTrend,
        coachActivity,
        engagementStats,
        clientHealth: {
          total: totalRated,
          green,
          yellow,
          red,
          greenPct,
        },
        // Keep legacy shape too
        overall: {
          scheduled: totalScheduled,
          completed: totalCompleted,
          excused: totalExcused,
          pct: overallPct,
        },
        coaches: coachSummaries,
      };
    }),

  /** Set client rating. */
  setRating: protectedProcedure
    .input(
      z.object({
        coachId: z.number(),
        clientName: z.string(),
        rating: z.enum(["green", "yellow", "red", "blue"]),
        notes: z.string().nullable().optional(),
      }),
    )
    .mutation(async ({ input }) => {
      const db = await requireDb();

      // Upsert
      const existing = await db
        .select()
        .from(clientRatings)
        .where(
          and(eq(clientRatings.coachId, input.coachId), eq(clientRatings.clientName, input.clientName)),
        )
        .limit(1);

      if (existing.length > 0) {
        await db
          .update(clientRatings)
          .set({ rating: input.rating, notes: input.notes ?? existing[0].notes })
          .where(eq(clientRatings.id, existing[0].id));
        return { id: existing[0].id };
      }

      const [result] = await db.insert(clientRatings).values({
        coachId: input.coachId,
        clientName: input.clientName,
        rating: input.rating,
        notes: input.notes ?? null,
      });
      return { id: result.insertId };
    }),

  /** Remove a client rating. */
  clearRating: protectedProcedure
    .input(
      z.object({
        coachId: z.number(),
        clientName: z.string(),
      }),
    )
    .mutation(async ({ input }) => {
      const db = await requireDb();
      await db
        .delete(clientRatings)
        .where(
          and(eq(clientRatings.coachId, input.coachId), eq(clientRatings.clientName, input.clientName)),
        );
      return { success: true };
    }),

  /** Clear all ratings, or for a specific coach if coachId provided.
   * Head coaches can reset — but their reset excludes hidden coaches (Rich). */
  resetAllRatings: headCoachProcedure
    .input(z.object({ coachId: z.number().optional() }).optional())
    .mutation(async ({ ctx, input }) => {
      const db = await requireDb();

      // Head coaches cannot reset the hidden coach's ratings
      if (!ctx.isAdmin && input?.coachId) {
        const [target] = await db.select().from(coaches).where(eq(coaches.id, input.coachId)).limit(1);
        if (target && HIDDEN_COACH_NAMES.includes(target.name)) {
          throw new TRPCError({ code: "FORBIDDEN", message: "Cannot reset this coach's ratings" });
        }
      }

      // Compute hidden coach IDs so we can exclude them from head-coach reset scope
      let hiddenIds = new Set<number>();
      if (!ctx.isAdmin) {
        const activeCoaches = await db.select({ id: coaches.id, name: coaches.name }).from(coaches).where(eq(coaches.isActive, 1));
        hiddenIds = new Set(activeCoaches.filter(c => HIDDEN_COACH_NAMES.includes(c.name)).map(c => c.id));
      }

      // Backup ratings before clearing (for undo) — scoped to the caller's permissions
      let ratingsToBackup;
      if (input?.coachId) {
        ratingsToBackup = await db.select().from(clientRatings).where(eq(clientRatings.coachId, input.coachId));
      } else {
        const all = await db.select().from(clientRatings);
        ratingsToBackup = ctx.isAdmin ? all : all.filter(r => !hiddenIds.has(r.coachId));
      }

      const backupSnapshot = {
        _isRatingBackup: true,
        ratings: ratingsToBackup.map(r => ({
          coachId: r.coachId,
          clientName: r.clientName,
          rating: r.rating,
          notes: r.notes,
        })),
      };
      const [backupResult] = await db.insert(sweepReports).values({
        title: `[Rating Backup] ${new Date().toISOString()}`,
        createdByUserId: ctx.user.id,
        createdByName: ctx.user.name ?? "System Backup",
        snapshotJson: backupSnapshot,
        weekStart: new Date().toISOString().slice(0, 10),
        scopeType: input?.coachId ? "coach" : "all",
        scopeCoachId: input?.coachId ?? null,
      });

      // Now clear — respecting the same scoping rules
      if (input?.coachId) {
        await db.delete(clientRatings).where(eq(clientRatings.coachId, input.coachId));
      } else if (ctx.isAdmin) {
        await db.delete(clientRatings);
      } else {
        // Head coach: delete all EXCEPT hidden coaches
        for (const r of ratingsToBackup) {
          await db.delete(clientRatings).where(
            and(eq(clientRatings.coachId, r.coachId), eq(clientRatings.clientName, r.clientName)),
          );
        }
      }

      return { success: true, backupId: backupResult.insertId, backedUp: ratingsToBackup.length };
    }),

  /** Undo a rating reset by restoring from backup. */
  undoResetRatings: headCoachProcedure
    .input(z.object({ backupId: z.number() }))
    .mutation(async ({ input }) => {
      const db = await requireDb();

      const [backup] = await db.select().from(sweepReports).where(eq(sweepReports.id, input.backupId)).limit(1);
      if (!backup) throw new TRPCError({ code: "NOT_FOUND", message: "Backup not found" });

      const snapshot = backup.snapshotJson as any;
      if (!snapshot?._isRatingBackup || !snapshot?.ratings) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Not a valid rating backup" });
      }

      // Restore each rating
      let restored = 0;
      for (const r of snapshot.ratings) {
        // Upsert — check if rating already exists
        const existing = await db.select().from(clientRatings)
          .where(and(eq(clientRatings.coachId, r.coachId), eq(clientRatings.clientName, r.clientName)))
          .limit(1);
        if (existing.length > 0) {
          await db.update(clientRatings)
            .set({ rating: r.rating, notes: r.notes })
            .where(eq(clientRatings.id, existing[0].id));
        } else {
          await db.insert(clientRatings).values({
            coachId: r.coachId,
            clientName: r.clientName,
            rating: r.rating,
            notes: r.notes,
          });
        }
        restored++;
      }

      // Clean up the backup record
      await db.delete(sweepReports).where(eq(sweepReports.id, input.backupId));

      return { success: true, restored };
    }),
});

// ─── Sweep Report Router ───────────────────────────────────────────────────────

const sweepReportRouter = t.router({
  /** Create sweep report snapshot. */
  create: headCoachProcedure
    .input(
      z.object({
        title: z.string(),
        weekStart: z.string(),
        coachId: z.number().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();

      // Head coach cannot create a sweep for a hidden coach (Rich)
      if (!ctx.isAdmin && input.coachId) {
        const [target] = await db.select().from(coaches).where(eq(coaches.id, input.coachId)).limit(1);
        if (target && HIDDEN_COACH_NAMES.includes(target.name)) {
          throw new TRPCError({ code: "FORBIDDEN", message: "Cannot create sweep for this coach" });
        }
      }

      // Build snapshot data — aggregate current performance data
      let coachList = input.coachId
        ? await db.select().from(coaches).where(eq(coaches.id, input.coachId))
        : await db.select().from(coaches).where(eq(coaches.isActive, 1));
      // Head coach team-wide sweeps exclude hidden coaches
      if (!ctx.isAdmin && !input.coachId) {
        coachList = coachList.filter(c => !HIDDEN_COACH_NAMES.includes(c.name));
      }

      const snapshot: Record<string, any> = { coaches: [] };

      for (const coach of coachList) {
        const roster = await fetchRosterForCoach(coach.name);
        let scheduled = 0;
        for (const day of DAYS) scheduled += (roster[day] ?? []).length;

        const completions = await db
          .select()
          .from(clientCheckIns)
          .where(and(eq(clientCheckIns.coachId, coach.id), eq(clientCheckIns.weekStart, input.weekStart)));
        const completed = completions.filter((c) => c.completedAt != null).length;

        const excuses = await db
          .select()
          .from(excusedClients)
          .where(
            and(
              eq(excusedClients.coachId, coach.id),
              eq(excusedClients.weekStart, input.weekStart),
              eq(excusedClients.status, "approved"),
            ),
          );

        const ratings = await db
          .select()
          .from(clientRatings)
          .where(eq(clientRatings.coachId, coach.id));

        const green = ratings.filter((r) => r.rating === "green").length;
        const yellow = ratings.filter((r) => r.rating === "yellow").length;
        const red = ratings.filter((r) => r.rating === "red").length;
        const blue = ratings.filter((r) => r.rating === "blue").length;

        snapshot.coaches.push({
          coachId: coach.id,
          coachName: coach.name,
          scheduled,
          completed,
          excused: excuses.length,
          pct: scheduled > 0 ? Math.round((completed / Math.max(scheduled - excuses.length, 1)) * 100) : 0,
          ratings: { green, yellow, red, blue },
          roster,
          ratingDetails: ratings.map((r) => ({
            clientName: r.clientName,
            rating: r.rating,
            notes: r.notes,
          })),
        });
      }

      const [result] = await db.insert(sweepReports).values({
        title: input.title,
        createdByUserId: ctx.user.id,
        createdByName: ctx.user.name ?? ctx.user.email ?? "Unknown",
        snapshotJson: snapshot,
        weekStart: input.weekStart,
        scopeType: input.coachId ? "coach" : "all",
        scopeCoachId: input.coachId ?? null,
      });

      return { id: result.insertId };
    }),

  /** Mark report as saved. */
  save: headCoachProcedure
    .input(z.object({ id: z.number() }))
    .mutation(async ({ input }) => {
      const db = await requireDb();
      await db.update(sweepReports).set({ isSaved: 1 }).where(eq(sweepReports.id, input.id));
      return { success: true };
    }),

  /** Get report by ID (public for sharing). */
  getById: publicProcedure
    .input(z.object({ id: z.number() }))
    .query(async ({ input }) => {
      const db = await requireDb();
      const [report] = await db.select().from(sweepReports).where(eq(sweepReports.id, input.id)).limit(1);
      if (!report) throw new TRPCError({ code: "NOT_FOUND", message: "Report not found" });
      return report;
    }),

  /** All reports. */
  list: headCoachProcedure.query(async () => {
    const db = await requireDb();
    return db.select().from(sweepReports).orderBy(desc(sweepReports.createdAt));
  }),

  /** Saved reports only. */
  listSaved: headCoachProcedure.query(async () => {
    const db = await requireDb();
    return db
      .select()
      .from(sweepReports)
      .where(eq(sweepReports.isSaved, 1))
      .orderBy(desc(sweepReports.createdAt));
  }),

  /** Compare two reports. */
  compare: adminProcedure
    .input(
      z.object({
        idA: z.number(),
        idB: z.number(),
      }),
    )
    .query(async ({ input }) => {
      const db = await requireDb();
      const [reportA] = await db.select().from(sweepReports).where(eq(sweepReports.id, input.idA)).limit(1);
      const [reportB] = await db.select().from(sweepReports).where(eq(sweepReports.id, input.idB)).limit(1);

      if (!reportA || !reportB) {
        throw new TRPCError({ code: "NOT_FOUND", message: "One or both reports not found" });
      }

      return { reportA, reportB };
    }),
});

// ─── Users Router ──────────────────────────────────────────────────────────────

const usersRouter = t.router({
  /** All users. */
  list: adminProcedure.query(async () => {
    const db = await requireDb();
    return db
      .select({
        id: users.id,
        name: users.name,
        email: users.email,
        role: users.role,
        profileImageUrl: users.profileImageUrl,
        createdAt: users.createdAt,
      })
      .from(users)
      .orderBy(asc(users.name));
  }),

  /** Change user role. */
  updateRole: adminProcedure
    .input(
      z.object({
        id: z.number(),
        role: z.string(),
      }),
    )
    .mutation(async ({ input }) => {
      const db = await requireDb();
      await db.update(users).set({ role: input.role }).where(eq(users.id, input.id));
      return { success: true };
    }),
});

// ─── Kudos Router ──────────────────────────────────────────────────────────────

const kudosRouter = t.router({
  /** Send kudos — also sends Slack DM to the coach. */
  send: adminProcedure
    .input(
      z.object({
        coachId: z.number(),
        message: z.string().min(1),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();

      const [result] = await db.insert(kudos).values({
        fromUserId: ctx.user.id,
        coachId: input.coachId,
        message: input.message,
      });

      // Send Slack DM if coach has a Slack user ID
      const [coach] = await db.select().from(coaches).where(eq(coaches.id, input.coachId)).limit(1);
      if (coach?.slackUserId) {
        const senderName = ctx.user.name ?? ctx.user.email ?? "Your manager";
        const slackMsg = `\u2728 *Kudos from ${senderName}!*\n\n${input.message}`;
        await sendSlackDM(coach.slackUserId, slackMsg).catch((err) =>
          console.error("[Kudos] Slack DM failed:", err),
        );
      }

      return { id: result.insertId };
    }),

  /** Recent kudos. */
  history: adminProcedure.query(async () => {
    const db = await requireDb();
    return db
      .select({
        id: kudos.id,
        fromUserId: kudos.fromUserId,
        coachId: kudos.coachId,
        message: kudos.message,
        createdAt: kudos.createdAt,
        coachName: coaches.name,
      })
      .from(kudos)
      .leftJoin(coaches, eq(kudos.coachId, coaches.id))
      .orderBy(desc(kudos.createdAt))
      .limit(50);
  }),
});

// ─── Sales Router ──────────────────────────────────────────────────────────────

const salesRouter = t.router({
  /** Submit or update morning check-in. */
  submitMorning: protectedProcedure
    .input(z.object({
      recordDate: z.string(),
      moodScore: z.number().min(1).max(5).optional(),
      intendedWorkingHours: z.string().optional(),
      morningNotes: z.string().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();
      const existing = await db.select().from(salesCheckins)
        .where(and(eq(salesCheckins.userId, ctx.user.id), eq(salesCheckins.recordDate, input.recordDate)))
        .limit(1);

      if (existing.length > 0) {
        await db.update(salesCheckins).set({
          moodScore: input.moodScore ?? existing[0].moodScore,
          intendedWorkingHours: input.intendedWorkingHours ?? existing[0].intendedWorkingHours,
          morningNotes: input.morningNotes ?? existing[0].morningNotes,
          morningSubmittedAt: new Date(),
        }).where(eq(salesCheckins.id, existing[0].id));
      } else {
        await db.insert(salesCheckins).values({
          userId: ctx.user.id,
          userName: ctx.user.name ?? ctx.user.email ?? "Unknown",
          recordDate: input.recordDate,
          moodScore: input.moodScore,
          intendedWorkingHours: input.intendedWorkingHours,
          morningNotes: input.morningNotes,
          morningSubmittedAt: new Date(),
        });
      }

      // Notify manager
      notifyManagerOfSubmission(0, "morning", {
        ...input,
        _salesUser: ctx.user.name ?? ctx.user.email,
        _isSales: true,
      }).catch(() => {});

      return { success: true };
    }),

  /** Submit or update evening check-in. */
  submitEvening: protectedProcedure
    .input(z.object({
      recordDate: z.string(),
      howDayWent: z.string().optional(),
      salesMade: z.number().optional(),
      intendedHoursNextDay: z.string().optional(),
      eveningNotes: z.string().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();
      const existing = await db.select().from(salesCheckins)
        .where(and(eq(salesCheckins.userId, ctx.user.id), eq(salesCheckins.recordDate, input.recordDate)))
        .limit(1);

      if (existing.length > 0) {
        await db.update(salesCheckins).set({
          howDayWent: input.howDayWent ?? existing[0].howDayWent,
          salesMade: input.salesMade ?? existing[0].salesMade,
          intendedHoursNextDay: input.intendedHoursNextDay ?? existing[0].intendedHoursNextDay,
          eveningNotes: input.eveningNotes ?? existing[0].eveningNotes,
          eveningSubmittedAt: new Date(),
        }).where(eq(salesCheckins.id, existing[0].id));
      } else {
        await db.insert(salesCheckins).values({
          userId: ctx.user.id,
          userName: ctx.user.name ?? ctx.user.email ?? "Unknown",
          recordDate: input.recordDate,
          howDayWent: input.howDayWent,
          salesMade: input.salesMade,
          intendedHoursNextDay: input.intendedHoursNextDay,
          eveningNotes: input.eveningNotes,
          eveningSubmittedAt: new Date(),
        });
      }

      // Notify manager
      const managerSlackId = ENV.managerSlackId;
      if (managerSlackId && ENV.slackBotToken) {
        const appUrl = ENV.appUrl || "https://coach.databite.com.au";
        const name = ctx.user.name ?? ctx.user.email ?? "Sales";
        let summary = "";
        if (input.howDayWent) summary += `*How day went:* ${input.howDayWent}\n`;
        if (input.salesMade != null) summary += `*Sales made:* ${input.salesMade}\n`;
        if (input.intendedHoursNextDay) summary += `*Tomorrow's hours:* ${input.intendedHoursNextDay}\n`;
        if (input.eveningNotes) summary += `*Notes:* ${input.eveningNotes}`;
        const message = `🌙 *${name}* — Evening Check-In\n\n${summary}\n\n👉 <${appUrl}/sales|View Sales>`;
        sendSlackDM(managerSlackId, message).catch(err => console.error("[Slack Notify] DM error:", err));
      }

      return { success: true };
    }),

  /** Get today's check-in for the current user. */
  getToday: protectedProcedure
    .input(z.object({ recordDate: z.string() }))
    .query(async ({ input, ctx }) => {
      const db = await requireDb();
      const [record] = await db.select().from(salesCheckins)
        .where(and(eq(salesCheckins.userId, ctx.user.id), eq(salesCheckins.recordDate, input.recordDate)))
        .limit(1);
      return record ?? null;
    }),

  /** Get all check-ins (admin view). */
  getAll: adminProcedure
    .input(z.object({ startDate: z.string().optional(), endDate: z.string().optional() }).optional())
    .query(async ({ input }) => {
      const db = await requireDb();
      const conditions = [];
      if (input?.startDate) conditions.push(gte(salesCheckins.recordDate, input.startDate));
      if (input?.endDate) conditions.push(lte(salesCheckins.recordDate, input.endDate));
      return db.select().from(salesCheckins)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(salesCheckins.recordDate));
    }),
});

// ─── Audits Router ─────────────────────────────────────────────────────────────

const auditsRouter = t.router({
  /** Get current week's audit for the logged-in coach. */
  getMyAudit: protectedProcedure
    .input(z.object({ weekStart: z.string() }))
    .query(async ({ input, ctx }) => {
      const db = await requireDb();
      // Find audit by userId → coachId mapping
      const [myCoach] = await db.select().from(coaches).where(eq(coaches.userId, ctx.user.id)).limit(1);
      const coachId = ctx.user.role === "admin" ? null : myCoach?.id;
      if (!coachId && ctx.user.role !== "admin") return null;
      if (coachId) {
        const [audit] = await db.select().from(fridayAudits)
          .where(and(eq(fridayAudits.coachId, coachId), eq(fridayAudits.weekStart, input.weekStart)))
          .limit(1);
        return audit ?? null;
      }
      return null;
    }),

  /** Get all audits for a week (admin view). */
  getAllForWeek: adminProcedure
    .input(z.object({ weekStart: z.string() }))
    .query(async ({ input }) => {
      const db = await requireDb();
      return db.select().from(fridayAudits).where(eq(fridayAudits.weekStart, input.weekStart));
    }),

  /** Admin: mark audit as reviewed. */
  markReviewed: adminProcedure
    .input(z.object({ auditId: z.number() }))
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();
      await db.update(fridayAudits).set({ reviewedAt: new Date(), reviewedByUserId: ctx.user.id }).where(eq(fridayAudits.id, input.auditId));
      return { success: true };
    }),

  /** Admin: add a client to an existing audit. */
  addClientToAudit: adminProcedure
    .input(z.object({ auditId: z.number(), clientName: z.string(), day: z.string() }))
    .mutation(async ({ input }) => {
      const db = await requireDb();
      const [audit] = await db.select().from(fridayAudits).where(eq(fridayAudits.id, input.auditId)).limit(1);
      if (!audit) throw new TRPCError({ code: "NOT_FOUND" });
      const clients = audit.selectedClients as any[];
      clients.push({ name: input.clientName, day: input.day, submitted: false });
      await db.update(fridayAudits).set({ selectedClients: clients, allSubmittedAt: null }).where(eq(fridayAudits.id, input.auditId));
      return { success: true };
    }),

  /** Manually trigger audit (admin — for testing). */
  triggerNow: adminProcedure.mutation(async () => {
    const { sendFridayAudit } = await import("./slackFridayAudit");
    await sendFridayAudit();
    return { triggered: true };
  }),

  /** Trigger Monday digest (admin — for testing). */
  triggerMondayDigest: adminProcedure.mutation(async () => {
    const { sendMondayDigest } = await import("./slackMondayDigest");
    await sendMondayDigest();
    return { triggered: true };
  }),

  /** Get audit history (admin view). */
  getHistory: adminProcedure
    .input(z.object({ limit: z.number().optional() }).optional())
    .query(async ({ input }) => {
      const db = await requireDb();
      const currentWeek = getMonday(getTodayMelbourne());
      return db.select().from(fridayAudits)
        .where(ne(fridayAudits.weekStart, currentWeek))
        .orderBy(desc(fridayAudits.createdAt))
        .limit(input?.limit ?? 20);
    }),

  /** Submit audit for one client (coach submits Loom/notes for a single selected client). */
  submitClient: protectedProcedure
    .input(z.object({
      auditId: z.number(),
      clientName: z.string(),
      loomLink: z.string().optional(),
      notes: z.string().optional(),
      rating: z.enum(["green", "yellow", "red", "blue"]).optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();
      const [audit] = await db.select().from(fridayAudits)
        .where(eq(fridayAudits.id, input.auditId)).limit(1);
      if (!audit) throw new TRPCError({ code: "NOT_FOUND", message: "Audit not found" });

      const clients = audit.selectedClients as Array<{ name: string; day: string; loomLink?: string; notes?: string; rating?: string; submitted?: boolean }>;
      const idx = clients.findIndex(c => c.name === input.clientName);
      if (idx === -1) throw new TRPCError({ code: "BAD_REQUEST", message: "Client not in audit" });

      clients[idx] = { ...clients[idx], loomLink: input.loomLink, notes: input.notes, rating: input.rating, submitted: true };
      const allDone = clients.every(c => c.submitted);

      await db.update(fridayAudits).set({
        selectedClients: clients,
        ...(allDone ? { allSubmittedAt: new Date() } : {}),
      }).where(eq(fridayAudits.id, input.auditId));

      // Notify manager when all 3 are done
      if (allDone) {
        const managerSlackId = ENV.managerSlackId;
        if (managerSlackId && ENV.slackBotToken) {
          const ratingEmojis: Record<string, string> = { green: "🟢 On Track", yellow: "🟡 Neutral", red: "🔴 Off Track", blue: "🔵 New" };
          const summary = clients.map(c =>
            `• *${c.name}* (${c.day}) — ${ratingEmojis[c.rating ?? ""] ?? "No rating"}${c.loomLink ? ` — <${c.loomLink}|Loom/Fireflies>` : ""}${c.notes ? `\n  _${c.notes}_` : ""}`
          ).join("\n");
          const message = `✅ *${audit.coachName}* completed their Friday audit\n\n${summary}`;
          sendSlackDM(managerSlackId, message).catch(() => {});
        }
      }

      return { allDone };
    }),
});

// ─── Onboarding Router ─────────────────────────────────────────────────────────

const onboardingRouter = t.router({
  list: adminProcedure
    .input(z.object({
      status: z.enum(["onboarding", "active", "cancelled", "completed"]).optional(),
      coach: z.string().optional(),
    }).optional())
    .query(async ({ input }) => {
      const db = await requireDb();
      let query = db.select().from(onboardingClients);
      const conditions: any[] = [];
      if (input?.status === "completed") {
        conditions.push(ne(onboardingClients.status, "onboarding"));
      } else if (input?.status) {
        conditions.push(eq(onboardingClients.status, input.status));
      }
      if (input?.coach) conditions.push(eq(onboardingClients.coach, input.coach));
      const orderCol = input?.status === "completed" ? desc(onboardingClients.datePaid) : asc(onboardingClients.dateDue);
      const rows = conditions.length > 0
        ? await query.where(and(...conditions)).orderBy(orderCol)
        : await query.orderBy(orderCol);

      const todayMon = getMonday(getTodayMelbourne());
      return rows.map(r => {
        let weekNumber: number | null = null;
        if (r.sentToClient && r.status === "active") {
          const startMon = getMonday(r.sentToClient);
          const diff = new Date(todayMon + "T00:00:00").getTime() - new Date(startMon + "T00:00:00").getTime();
          weekNumber = Math.floor(diff / (7 * 86400000)) + 1;
        }
        return { ...r, weekNumber };
      });
    }),

  create: adminProcedure
    .input(z.object({
      clientName: z.string().min(1),
      coach: z.string().optional(),
      datePaid: z.string().optional(),
      dateDue: z.string().optional(),
      salesPerson: z.string().optional(),
      paymentType: z.string().optional(),
      leadSource: z.enum(["marketing", "organic", "referral", "returning"]).optional(),
      referredBy: z.string().optional(),
      referrerRelation: z.string().optional(),
      referrerType: z.string().optional(),
      returningFinishedAt: z.string().optional(),
      notes: z.string().optional(),
    }))
    .mutation(async ({ input }) => {
      const db = await requireDb();
      const paymentType = (input.paymentType as any) ?? "subscription";
      const [result] = await db.insert(onboardingClients).values({
        clientName: input.clientName,
        coach: input.coach ?? null,
        datePaid: input.datePaid ?? null,
        dateDue: input.dateDue ?? null,
        salesPerson: input.salesPerson ?? null,
        leadSource: input.leadSource ?? null,
        referredBy: input.leadSource === "referral" ? (input.referredBy?.trim() || null) : null,
        referrerRelation: input.leadSource === "referral" ? (input.referrerRelation?.trim() || null) : null,
        referrerType: input.leadSource === "referral" ? (input.referrerType?.trim() || null) : null,
        returningFinishedAt: input.leadSource === "returning" ? (input.returningFinishedAt || null) : null,
        paymentType,
        // Upfront = paid in full = no subscription risk → auto-tick the subscription column
        // so coaches see at a glance which clients don't need a recurring payment chase.
        subscription: paymentType === "upfront" ? 1 : 0,
        notes: input.notes ?? null,
        status: "onboarding",
      });
      return { id: result.insertId };
    }),

  update: adminProcedure
    .input(z.object({
      id: z.number(),
      clientName: z.string().optional(),
      coach: z.string().nullable().optional(),
      datePaid: z.string().nullable().optional(),
      dateDue: z.string().nullable().optional(),
      appInviteSent: z.boolean().optional(),
      contractSent: z.boolean().optional(),
      requestedPhotos: z.string().nullable().optional(),
      mealPlan: z.boolean().optional(),
      training: z.union([z.boolean(), z.number()]).optional(),
      sentToRich: z.boolean().optional(),
      welcomeVideo: z.boolean().optional(),
      sentToClient: z.string().nullable().optional(),
      subscription: z.boolean().optional(),
      assignedDay: z.enum(["monday", "tuesday", "wednesday", "thursday", "friday"]).nullable().optional(),
      paymentType: z.enum(["subscription", "upfront"]).nullable().optional(),
      salesPerson: z.string().nullable().optional(),
      leadSource: z.enum(["marketing", "organic", "referral", "returning"]).nullable().optional(),
      referredBy: z.string().nullable().optional(),
      referrerRelation: z.string().nullable().optional(),
      referrerType: z.string().nullable().optional(),
      returningFinishedAt: z.string().nullable().optional(),
      notes: z.string().nullable().optional(),
      status: z.enum(["onboarding", "active", "cancelled"]).optional(),
    }))
    .mutation(async ({ input }) => {
      const db = await requireDb();
      const { id, ...fields } = input;
      const update: Record<string, any> = {};
      if (fields.clientName !== undefined) update.clientName = fields.clientName;
      if (fields.coach !== undefined) update.coach = fields.coach;
      if (fields.datePaid !== undefined) update.datePaid = fields.datePaid;
      if (fields.dateDue !== undefined) update.dateDue = fields.dateDue;
      if (fields.appInviteSent !== undefined) update.appInviteSent = fields.appInviteSent ? 1 : 0;
      if (fields.contractSent !== undefined) update.contractSent = fields.contractSent ? 1 : 0;
      if (fields.requestedPhotos !== undefined) update.requestedPhotos = fields.requestedPhotos;
      if (fields.mealPlan !== undefined) update.mealPlan = fields.mealPlan ? 1 : 0;
      if (fields.training !== undefined) update.training = typeof fields.training === "number" ? fields.training : fields.training ? 1 : 0;
      if (fields.sentToRich !== undefined) update.sentToRich = fields.sentToRich ? 1 : 0;
      if (fields.welcomeVideo !== undefined) update.welcomeVideo = fields.welcomeVideo ? 1 : 0;
      if (fields.sentToClient !== undefined) update.sentToClient = fields.sentToClient;
      if (fields.subscription !== undefined) update.subscription = fields.subscription ? 1 : 0;
      if (fields.assignedDay !== undefined) update.assignedDay = fields.assignedDay;
      if (fields.paymentType !== undefined) update.paymentType = fields.paymentType;
      if (fields.salesPerson !== undefined) update.salesPerson = fields.salesPerson;
      if (fields.leadSource !== undefined) update.leadSource = fields.leadSource;
      if (fields.referredBy !== undefined) update.referredBy = fields.referredBy?.trim() || null;
      if (fields.referrerRelation !== undefined) update.referrerRelation = fields.referrerRelation?.trim() || null;
      if (fields.referrerType !== undefined) update.referrerType = fields.referrerType?.trim() || null;
      if (fields.returningFinishedAt !== undefined) update.returningFinishedAt = fields.returningFinishedAt || null;
      if (fields.leadSource !== undefined && fields.leadSource !== "returning") update.returningFinishedAt = null;
      // Switching away from "referral" clears the referrer details so they can't go stale.
      if (fields.leadSource !== undefined && fields.leadSource !== "referral") {
        update.referredBy = null; update.referrerRelation = null; update.referrerType = null;
      }
      if (fields.notes !== undefined) update.notes = fields.notes;
      if (fields.status !== undefined) update.status = fields.status;
      if (Object.keys(update).length === 0) return { ok: true };
      await db.update(onboardingClients).set(update).where(eq(onboardingClients.id, id));
      return { ok: true };
    }),

  cancel: adminProcedure
    .input(z.object({ id: z.number() }))
    .mutation(async ({ input }) => {
      const db = await requireDb();
      await db.update(onboardingClients)
        .set({ status: "cancelled" })
        .where(eq(onboardingClients.id, input.id));
      return { ok: true };
    }),

  finalise: adminProcedure
    .input(z.object({
      id: z.number(),
      coachId: z.number(),
      coachName: z.string(),
      dayOfWeek: z.enum(["monday", "tuesday", "wednesday", "thursday", "friday"]),
      paymentType: z.enum(["subscription", "upfront"]),
      upfrontWeeks: z.number().optional(),
    }))
    .mutation(async ({ input }) => {
      const db = await requireDb();
      const [client] = await db.select().from(onboardingClients).where(eq(onboardingClients.id, input.id)).limit(1);
      if (!client) throw new TRPCError({ code: "NOT_FOUND" });

      const today = getTodayMelbourne();

      // Mark onboarding as active + set sent to client date.
      // Also persist paymentType + subscription so the Milestones page (which
      // reads from onboardingClients) sees the correct upfront flag — the
      // finalise dropdown can override the original Add Client selection.
      await db.update(onboardingClients).set({
        status: "active",
        coach: input.coachName,
        sentToClient: today,
        paymentType: input.paymentType,
        subscription: input.paymentType === "upfront" ? 1 : 0,
      }).where(eq(onboardingClients.id, input.id));

      // Add to roster
      const cleanName = client.clientName.replace(/\s*\(.*\)\s*$/, "").trim();
      try {
        await db.insert(rosterAssignments).values({
          coachId: input.coachId,
          coachName: input.coachName,
          clientName: cleanName,
          dayOfWeek: input.dayOfWeek,
          paymentType: input.paymentType,
          upfrontWeeks: input.upfrontWeeks ?? null,
          rosterStartDate: today,
          isActive: 1,
        });
      } catch (err: any) {
        if (err.message?.includes("Duplicate")) {
          await db.update(rosterAssignments).set({
            isActive: 1,
            paymentType: input.paymentType,
            upfrontWeeks: input.upfrontWeeks ?? null,
            rosterStartDate: today,
          }).where(and(
            eq(rosterAssignments.coachId, input.coachId),
            eq(rosterAssignments.clientName, cleanName),
            eq(rosterAssignments.dayOfWeek, input.dayOfWeek),
          ));
        } else throw err;
      }

      return { ok: true };
    }),

  alertWelcomeVideo: adminProcedure
    .input(z.object({ id: z.number(), note: z.string().optional() }))
    .mutation(async ({ input }) => {
      const db = await requireDb();
      const [client] = await db.select().from(onboardingClients).where(eq(onboardingClients.id, input.id)).limit(1);
      if (!client) throw new TRPCError({ code: "NOT_FOUND" });

      const noteSection = input.note?.trim() ? `\n\n📝 *Note:* ${input.note.trim()}` : "";
      const msg = `🎬 *Welcome video needed*\n\n*${client.clientName}*${client.coach ? ` → *${client.coach}*` : ""}${noteSection}\n\nPlease record and send their welcome video.`;
      await sendSlackDM(ONBOARDING_SLACK_CHANNEL, msg);
      const today = getTodayMelbourne();
      await db.update(onboardingClients).set({ videoAlertSentAt: today }).where(eq(onboardingClients.id, input.id));
      return { ok: true };
    }),

  reactivate: adminProcedure
    .input(z.object({ id: z.number() }))
    .mutation(async ({ input }) => {
      const db = await requireDb();
      await db.update(onboardingClients)
        .set({ status: "active", cancelledAt: null })
        .where(eq(onboardingClients.id, input.id));
      return { ok: true };
    }),

  salesStats: adminProcedure.query(async () => {
    const db = await requireDb();
    const rows = await db.select().from(onboardingClients);

    // Historical overrides — verified totals from Rich's records
    const OVERRIDES: Record<string, number> = {
      "2025-01": 28, "2025-02": 30, "2025-03": 50, "2025-04": 60,
      "2025-05": 30, "2025-06": 55, "2025-07": 63, "2025-08": 65,
      "2025-09": 40, "2025-10": 70, "2025-11": 40, "2025-12": 49,
      "2026-01": 51, "2026-02": 37, "2026-03": 34,
    };

    // Seller baselines — verified counts that new DB entries add on top of
    const SELLER_BASELINES: Record<string, Record<string, number>> = {
      "2026-04": { Suzie: 5 },
    };

    type Ref = { client: string; referredBy: string | null; relation: string | null; referrerType: string | null };
    const byMonth: Record<string, { total: number; bySeller: Record<string, number>; bySource?: Record<string, number>; referrals?: Ref[] }> = {};
    for (const r of rows) {
      const d = r.datePaid || "";
      const month = d ? d.slice(0, 7) : null;
      if (!month || month < "2025-01") continue; // Only 2025+ data
      if (!byMonth[month]) byMonth[month] = { total: 0, bySeller: {} };
      byMonth[month].total++;
      const src = (r as any).leadSource as string | null;
      if (src) {
        byMonth[month].bySource ??= {};
        byMonth[month].bySource![src] = (byMonth[month].bySource![src] || 0) + 1;
      }
      if (src === "referral") {
        (byMonth[month].referrals ??= []).push({
          client: r.clientName,
          referredBy: (r as any).referredBy ?? null,
          relation: (r as any).referrerRelation ?? null,
          referrerType: (r as any).referrerType ?? null,
        });
      }
      const seller = r.salesPerson || "Unassigned";
      byMonth[month].bySeller[seller] = (byMonth[month].bySeller[seller] || 0) + 1;
    }

    // Apply overrides for historical months (total only, keep live bySeller)
    for (const [month, total] of Object.entries(OVERRIDES)) {
      if (!byMonth[month]) byMonth[month] = { total, bySeller: {} };
      else byMonth[month].total = total;
    }

    // Add seller baselines on top of live DB counts
    for (const [month, sellers] of Object.entries(SELLER_BASELINES)) {
      if (!byMonth[month]) byMonth[month] = { total: 0, bySeller: {} };
      for (const [seller, baseline] of Object.entries(sellers)) {
        byMonth[month].bySeller[seller] = (byMonth[month].bySeller[seller] || 0) + baseline;
      }
    }

    // Remove "Unassigned" from display — only show named sellers
    for (const data of Object.values(byMonth)) {
      delete data.bySeller["Unassigned"];
      delete data.bySeller[""];
    }

    // Only return 2025 and 2026
    return Object.entries(byMonth)
      .filter(([month]) => month >= "2025-01" && month <= "2026-12")
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([month, data]) => ({ month, ...data }));
  }),

  undoVideoAlert: adminProcedure
    .input(z.object({ id: z.number() }))
    .mutation(async ({ input }) => {
      const db = await requireDb();
      await db.update(onboardingClients).set({ videoAlertSentAt: null }).where(eq(onboardingClients.id, input.id));
      return { ok: true };
    }),

  deleteClient: adminProcedure
    .input(z.object({ id: z.number() }))
    .mutation(async ({ input }) => {
      const db = await requireDb();
      await db.delete(onboardingClients).where(eq(onboardingClients.id, input.id));
      return { ok: true };
    }),

  importFromSheet: adminProcedure
    .mutation(async () => {
      const db = await requireDb();

      const sheetClients = await fetchOnboardingClients();

      const allCoaches = await db.select().from(coaches).where(eq(coaches.isActive, 1));
      const rosterNames = new Set<string>();
      for (const coach of allCoaches) {
        try {
          const roster = await fetchRosterForCoach(coach.name);
          for (const day of DAYS) {
            for (const name of (roster[day] ?? [])) {
              rosterNames.add(name.toLowerCase().trim());
            }
          }
        } catch {}
      }

      let imported = 0, skipped = 0;
      for (const row of sheetClients) {
        const cleanName = row.clientName.replace(/\s*\(.*\)\s*$/, "").trim();
        const isOnRoster = rosterNames.has(cleanName.toLowerCase());
        const status = !row.sentToClient ? "onboarding" : isOnRoster ? "active" : "cancelled";

        try {
          // UPSERT: on duplicate (clientName, coach) update synced fields so
          // re-running the import corrects stale statuses (e.g. clients that
          // were flagged "cancelled" because the roster fetch failed at the
          // time of an earlier import). Milestone progress fields are NOT
          // touched — only the sheet-sourced columns.
          await db.execute(sql`INSERT INTO onboarding_clients
            (clientName, coach, status, datePaid, dateDue, appInviteSent, contractSent, requestedPhotos, mealPlan, training, sentToRich, welcomeVideo, sentToClient, subscription, notes)
            VALUES (${row.clientName}, ${row.coach || null}, ${status}, ${row.datePaid}, ${row.dateDue},
              ${row.appInviteSent ? 1 : 0}, ${row.contractSent ? 1 : 0}, ${row.requestedPhotos},
              ${row.mealPlan ? 1 : 0}, ${row.training ? 1 : 0}, ${row.sentToRich ? 1 : 0},
              ${row.welcomeVideo ? 1 : 0}, ${row.sentToClient}, ${row.subscription ? 1 : 0},
              ${row.notes || null})
            ON DUPLICATE KEY UPDATE
              status = VALUES(status),
              datePaid = VALUES(datePaid),
              dateDue = VALUES(dateDue),
              appInviteSent = VALUES(appInviteSent),
              contractSent = VALUES(contractSent),
              requestedPhotos = VALUES(requestedPhotos),
              mealPlan = VALUES(mealPlan),
              training = VALUES(training),
              sentToRich = VALUES(sentToRich),
              welcomeVideo = VALUES(welcomeVideo),
              sentToClient = VALUES(sentToClient),
              subscription = VALUES(subscription),
              notes = VALUES(notes)`);
          imported++;
        } catch (err: any) {
          throw err;
        }
      }

      const [counts] = await db.execute(sql`SELECT status, COUNT(*) as c FROM onboarding_clients GROUP BY status`);
      return { imported, skipped, counts };
    }),
});

// ─── Roster Router ─────────────────────────────────────────────────────────────

// ─── Milestones Router ─────────────────────────────────────────────────────────

// The client's current program week from their start date (same maths as the
// milestone weekNumber). Used to stamp a Current rating/note with "added wk N".
function computeCurrentWeek(sentToClient: string | null | undefined): number | null {
  if (!sentToClient) return null;
  const startMon = getMonday(sentToClient);
  const todayMon = getMonday(getTodayMelbourne());
  const wk = Math.floor((new Date(todayMon + "T00:00:00").getTime() - new Date(startMon + "T00:00:00").getTime()) / (7 * 86400000)) + 1;
  return wk < 1 ? 1 : wk;
}

const MILESTONES = [
  { week: 2, label: "Check-in", description: "How are they settling in?" },
  { week: 4, label: "First Milestone", description: "Celebrate their first month" },
  { week: 8, label: "On-Track Check", description: "Are they on track?" },
  { week: 12, label: "Progress Review", description: "End of minimum commitment" },
  // 26-week-minimum clients only (name tagged "(26 wk)" on the roster or in the DB)
  { week: 16, label: "26-wk Check-in", description: "Week 16 check-in (26-week clients)", only26: true },
  { week: 20, label: "26-wk Check-in", description: "Week 20 check-in (26-week clients)", only26: true },
  { week: 24, label: "26-wk Review", description: "Week 24 review ahead of their 26-week finish", only26: true },
] as Array<{ week: number; label: string; description: string; only26?: boolean }>;

/** True when a name/tag marks a 26-week minimum client, e.g. "Jane Smith (26 wk)". */
const is26WeekTag = (s?: string | null) => !!s && /\b26\s*(wk|wks|week|weeks)\b/i.test(s);

const milestonesRouter = t.router({
  getAll: adminProcedure.query(async () => {
    const db = await requireDb();
    const clients = await db.select().from(onboardingClients)
      .where(and(eq(onboardingClients.status, "active"), isNull(onboardingClients.cancelledAt)));

    // Cross-reference each client name against the live roster to catch:
    //   1. PENDING cancellations — clients with a finish-date tag like "(15/12)"
    //      in their roster entry. DB doesn't flip to cancelled until they've
    //      actually finished, so this is the earlier signal.
    //   2. ALREADY-FINISHED clients — anyone whose name no longer appears on any
    //      coach's roster. They're effectively gone and shouldn't show up in
    //      milestone outreach. (Only applied when the coach's roster fetched
    //      successfully — a temporary Sheets API failure must not hide live clients.)
    const coachNames = [...new Set(clients.map(c => c.coach).filter(Boolean) as string[])];
    const cancellationByName: Record<string, string> = {};
    const pausedByName: Record<string, string> = {};
    const is26ByName = new Set<string>();
    const rosterNames = new Set<string>();
    const fetchedCoaches = new Set<string>();
    await Promise.all(coachNames.map(async (coachName) => {
      try {
        const raw = await fetchRawRosterForCoach(coachName);
        fetchedCoaches.add(coachName);
        for (const day of ["monday", "tuesday", "wednesday", "thursday", "friday"] as const) {
          for (const rawName of raw[day]) {
            const cleanName = rawName
              .replace(/\s*\(.*\)\s*$/, "")               // strip trailing (anything)
              .replace(/\s*UPFRONT.*$/i, "")              // strip inline "UPFRONT ..." or "UPFRONT - 22/04"
              .replace(/\s*DEC\s*OFFER.*$/i, "")          // strip inline "DEC OFFER ..."
              .replace(/\s*PAUSE.*$/i, "")                // strip inline "PAUSED ..." or "PAUSE - 22/04"
              .replace(/\s*[-–—]\s*\d{1,2}[\s/.-]+\w+.*$/, "") // strip trailing "- 22/04" date suffix
              .trim()
              .toLowerCase();
            if (cleanName) rosterNames.add(cleanName);
            const dateMatch = rawName.match(/\(([^)]+)\)/);
            const dateTag = dateMatch?.[1]?.trim();
            if (!dateTag) continue;
            const isUpfrontOrDec = /UPFRONT|DEC.OFFER/i.test(dateTag);
            const isPause = /PAUSE/i.test(dateTag);
            if (isPause) {
              pausedByName[cleanName] = dateTag;
              continue; // paused is not cancellation
            }
            // "26 wk" / "14 wks" / "26 weeks" = subscription length, NOT a cancellation date.
            const isSubscriptionLength = /\b\d+\s*(wk|wks|week|weeks)\b/i.test(dateTag);
            if (is26WeekTag(dateTag)) is26ByName.add(cleanName);
            if (isSubscriptionLength) continue;
            const isCancellation = !isUpfrontOrDec && /\d/.test(dateTag);
            if (!isCancellation) continue;
            cancellationByName[cleanName] = dateTag;
          }
        }
      } catch { /* roster fetch errors don't break milestones */ }
    }));

    const todayMon = getMonday(getTodayMelbourne());
    return clients.map(c => {
      const nameKey = c.clientName ? c.clientName.replace(/\s*\(.*\)\s*$/, "").trim().toLowerCase() : "";
      const is26Week = is26WeekTag(c.clientName) || is26ByName.has(nameKey);
      const applicable = MILESTONES.filter(m => !m.only26 || is26Week);
      let weekNumber: number | null = null;
      let currentMilestone: typeof MILESTONES[number] | null = null;
      if (c.sentToClient) {
        const startMon = getMonday(c.sentToClient);
        const diff = new Date(todayMon + "T00:00:00").getTime() - new Date(startMon + "T00:00:00").getTime();
        weekNumber = Math.floor(diff / (7 * 86400000)) + 1;
        currentMilestone = applicable.find(m => m.week === weekNumber) ?? null;
      }
      const nextMilestone = weekNumber ? applicable.find(m => m.week > weekNumber!) ?? null : applicable[0];
      // Always one entry per milestone column; applies=false → cell left blank (non-26-wk clients at 16/20/24).
      const milestoneHistory = MILESTONES.map(m => ({
        week: m.week,
        applies: !m.only26 || is26Week,
        label: m.label,
        contactedAt: (c as any)[`milestone${m.week}ContactedAt`] ?? null,
        rating: (c as any)[`milestone${m.week}Rating`] ?? null,
        notes: (c as any)[`milestone${m.week}Notes`] ?? null,
      }));
      // Strip parenthetical suffixes ("(26 wk)", "(UPFRONT - 27 JUL)" etc.)
      // so DB names with these tags still match the cleaned roster names.
      const cleanName = c.clientName
        ? c.clientName.replace(/\s*\(.*\)\s*$/, "").trim().toLowerCase()
        : "";
      const cancellationDate = cleanName ? cancellationByName[cleanName] ?? null : null;
      const pausedDate = cleanName ? pausedByName[cleanName] ?? null : null;
      const isUpfront = c.paymentType === 'upfront';
      return {
        id: c.id,
        clientName: c.clientName,
        coach: c.coach ? c.coach.replace(/[\s ]+/g, ' ').trim() : c.coach,
        sentToClient: c.sentToClient,
        paymentType: isUpfront ? 'upfront' : c.paymentType,
        cancellationDate,
        pausedDate,
        weekNumber,
        is26Week,
        currentMilestone,
        nextMilestone,
        milestoneHistory,
        // "Current" column — a standalone rating/note set any time, on its OWN
        // columns, fully independent of the milestone data (no cross-contamination).
        generalRating: (c as any).currentRating ?? null,
        generalNotes: (c as any).currentNote ?? null,
        generalWeek: (c as any).currentWeek ?? null,
      };
    }).filter(c => {
      if (c.weekNumber == null || c.weekNumber <= 0 || c.weekNumber > 26) return false; // show clients up to week 26
      // Drop clients who are no longer on the roster (finished/gone) — but only
      // when we successfully fetched their coach's roster. Otherwise we'd
      // accidentally hide active clients during a Sheets API hiccup.
      if (c.coach && fetchedCoaches.has(c.coach)) {
        const cleanName = c.clientName
          ? c.clientName.replace(/\s*\(.*\)\s*$/, "").trim().toLowerCase()
          : "";
        if (!rosterNames.has(cleanName)) return false;
      }
      return true;
    });
  }),

  getAlerts: adminProcedure.query(async () => {
    const db = await requireDb();
    const clients = await db.select().from(onboardingClients)
      .where(and(eq(onboardingClients.status, "active"), isNull(onboardingClients.cancelledAt)));

    // Roster cross-reference — same as getAll. Pulls pending cancellations
    // (date-tagged names) AND filters out anyone who's already finished and
    // dropped off the roster.
    const coachNames = [...new Set(clients.map(c => c.coach).filter(Boolean) as string[])];
    const cancellationByName: Record<string, string> = {};
    const pausedByName: Record<string, string> = {};
    const is26ByName = new Set<string>();
    const rosterNames = new Set<string>();
    const fetchedCoaches = new Set<string>();
    await Promise.all(coachNames.map(async (coachName) => {
      try {
        const raw = await fetchRawRosterForCoach(coachName);
        fetchedCoaches.add(coachName);
        for (const day of ["monday", "tuesday", "wednesday", "thursday", "friday"] as const) {
          for (const rawName of raw[day]) {
            const cleanName = rawName
              .replace(/\s*\(.*\)\s*$/, "")               // strip trailing (anything)
              .replace(/\s*UPFRONT.*$/i, "")              // strip inline "UPFRONT ..." or "UPFRONT - 22/04"
              .replace(/\s*DEC\s*OFFER.*$/i, "")          // strip inline "DEC OFFER ..."
              .replace(/\s*PAUSE.*$/i, "")                // strip inline "PAUSED ..." or "PAUSE - 22/04"
              .replace(/\s*[-–—]\s*\d{1,2}[\s/.-]+\w+.*$/, "") // strip trailing "- 22/04" date suffix
              .trim()
              .toLowerCase();
            if (cleanName) rosterNames.add(cleanName);
            const dateMatch = rawName.match(/\(([^)]+)\)/);
            const dateTag = dateMatch?.[1]?.trim();
            if (!dateTag) continue;
            const isUpfrontOrDec = /UPFRONT|DEC.OFFER/i.test(dateTag);
            const isPause = /PAUSE/i.test(dateTag);
            if (isPause) {
              pausedByName[cleanName] = dateTag;
              continue; // paused is not cancellation
            }
            // "26 wk" / "14 wks" / "26 weeks" = subscription length, NOT a cancellation date.
            const isSubscriptionLength = /\b\d+\s*(wk|wks|week|weeks)\b/i.test(dateTag);
            if (is26WeekTag(dateTag)) is26ByName.add(cleanName);
            if (isSubscriptionLength) continue;
            const isCancellation = !isUpfrontOrDec && /\d/.test(dateTag);
            if (!isCancellation) continue;
            cancellationByName[cleanName] = dateTag;
          }
        }
      } catch { /* roster fetch errors don't break milestones */ }
    }));

    const todayMon = getMonday(getTodayMelbourne());
    const alerts: Record<number, { milestone: typeof MILESTONES[number]; clients: Array<{ id: number; clientName: string; coach: string | null; sentToClient: string | null; weekNumber: number; paymentType: string | null; cancellationDate: string | null; pausedDate: string | null }> }> = {};

    for (const m of MILESTONES) alerts[m.week] = { milestone: m, clients: [] };

    for (const c of clients) {
      if (!c.sentToClient) continue;
      // Skip clients who have dropped off the roster (only when we successfully
      // fetched their coach's roster — don't hide them on a Sheets API failure).
      if (c.coach && fetchedCoaches.has(c.coach)) {
        // Strip parenthetical suffixes ("(26 wk)", "(UPFRONT - 27 JUL)") before
        // matching — roster names are already cleaned, so a raw DB name like
        // "Alex Smith (26 wk)" would otherwise miss and be wrongly hidden.
        const cleanName = c.clientName ? c.clientName.replace(/\s*\(.*\)\s*$/, "").trim().toLowerCase() : "";
        if (!rosterNames.has(cleanName)) continue;
      }
      const startMon = getMonday(c.sentToClient);
      const diff = new Date(todayMon + "T00:00:00").getTime() - new Date(startMon + "T00:00:00").getTime();
      const weekNumber = Math.floor(diff / (7 * 86400000)) + 1;
      const is26Week = is26WeekTag(c.clientName)
        || is26ByName.has(c.clientName ? c.clientName.replace(/\s*\(.*\)\s*$/, "").trim().toLowerCase() : "");
      if (alerts[weekNumber] && (!alerts[weekNumber].milestone.only26 || is26Week)) {
        const contactedAt = (c as any)[`milestone${weekNumber}ContactedAt`] ?? null;
        const rating = (c as any)[`milestone${weekNumber}Rating`] ?? null;
        const notes = (c as any)[`milestone${weekNumber}Notes`] ?? null;
        const lowerName = c.clientName ? c.clientName.replace(/\s*\(.*\)\s*$/, "").trim().toLowerCase() : "";
        const cancellationDate = lowerName ? cancellationByName[lowerName] ?? null : null;
        const pausedDate = lowerName ? pausedByName[lowerName] ?? null : null;
        const isUpfront = c.paymentType === 'upfront';
        alerts[weekNumber].clients.push({ id: c.id, clientName: c.clientName, coach: c.coach, sentToClient: c.sentToClient, weekNumber, paymentType: isUpfront ? 'upfront' : c.paymentType, cancellationDate, pausedDate, contactedAt, rating, notes } as any);
      }
    }

    return MILESTONES.map(m => ({ ...alerts[m.week] })).filter(a => a.clients.length > 0);
  }),

  markContacted: adminProcedure
    .input(z.object({ id: z.number(), week: z.number().refine(w => MILESTONES.some(m => m.week === w)), undo: z.boolean().optional() }))
    .mutation(async ({ input }) => {
      const db = await requireDb();
      if (input.undo) {
        const atField = `milestone${input.week}ContactedAt` as any;
        const ratingField = `milestone${input.week}Rating` as any;
        const notesField = `milestone${input.week}Notes` as any;
        await db.update(onboardingClients).set({ [atField]: null, [ratingField]: null, [notesField]: null }).where(eq(onboardingClients.id, input.id));
      } else {
        const field = `milestone${input.week}ContactedAt` as any;
        const today = getTodayMelbourne();
        await db.update(onboardingClients).set({ [field]: today }).where(eq(onboardingClients.id, input.id));
      }
      return { ok: true };
    }),

  setRating: adminProcedure
    .input(z.object({ id: z.number(), week: z.number().refine(w => MILESTONES.some(m => m.week === w)), rating: z.enum(["green", "yellow", "red", "blue"]) }))
    .mutation(async ({ input }) => {
      const db = await requireDb();
      const field = `milestone${input.week}Rating` as any;
      await db.update(onboardingClients).set({ [field]: input.rating }).where(eq(onboardingClients.id, input.id));

      // Sync to general clientRatings (Client Progress page)
      const [client] = await db.select().from(onboardingClients).where(eq(onboardingClients.id, input.id)).limit(1);
      if (client && client.coach) {
        const [coach] = await db.select().from(coaches).where(eq(coaches.name, client.coach)).limit(1);
        if (coach) {
          const existing = await db.select().from(clientRatings).where(
            and(eq(clientRatings.coachId, coach.id), eq(clientRatings.clientName, client.clientName)),
          ).limit(1);
          const notesField = `milestone${input.week}Notes` as any;
          const milestoneNotes = (client as any)[notesField] ?? null;
          if (existing.length > 0) {
            await db.update(clientRatings)
              .set({ rating: input.rating, notes: milestoneNotes ?? existing[0].notes })
              .where(eq(clientRatings.id, existing[0].id));
          } else {
            await db.insert(clientRatings).values({
              coachId: coach.id, clientName: client.clientName,
              rating: input.rating, notes: milestoneNotes,
            });
          }
        }
      }
      return { ok: true };
    }),

  setNotes: adminProcedure
    .input(z.object({ id: z.number(), week: z.number().refine(w => MILESTONES.some(m => m.week === w)), notes: z.string() }))
    .mutation(async ({ input }) => {
      const db = await requireDb();
      const field = `milestone${input.week}Notes` as any;
      const cleanNotes = input.notes || null;
      await db.update(onboardingClients).set({ [field]: cleanNotes }).where(eq(onboardingClients.id, input.id));

      // Sync notes to general clientRatings (Client Progress page)
      const [client] = await db.select().from(onboardingClients).where(eq(onboardingClients.id, input.id)).limit(1);
      if (client && client.coach && cleanNotes != null) {
        const [coach] = await db.select().from(coaches).where(eq(coaches.name, client.coach)).limit(1);
        if (coach) {
          const existing = await db.select().from(clientRatings).where(
            and(eq(clientRatings.coachId, coach.id), eq(clientRatings.clientName, client.clientName)),
          ).limit(1);
          const ratingField = `milestone${input.week}Rating` as any;
          const currentRating = (client as any)[ratingField] as "green" | "yellow" | "red" | "blue" | null;
          if (existing.length > 0) {
            await db.update(clientRatings)
              .set({ notes: cleanNotes, ...(currentRating ? { rating: currentRating } : {}) })
              .where(eq(clientRatings.id, existing[0].id));
          } else if (currentRating) {
            // Only create if we have a rating to attach the notes to
            await db.insert(clientRatings).values({
              coachId: coach.id, clientName: client.clientName,
              rating: currentRating, notes: cleanNotes,
            });
          }
        }
      }
      return { ok: true };
    }),

  // The client's current week (from their start date), used to stamp a Current
  // rating/note with "added wk N". Returns null if we can't work it out.
  // (helper hoisted below as computeCurrentWeek)

  // "Current" rating — NOT tied to a milestone week. Writes to this client's OWN
  // currentRating/currentNote/currentWeek columns, completely separate from the
  // milestone fields + clientRatings, so milestone notes never bleed in here.
  // Stamps currentWeek with the week the client is in right now.
  setGeneralRating: adminProcedure
    .input(z.object({ id: z.number(), rating: z.enum(["green", "yellow", "red", "blue"]) }))
    .mutation(async ({ input }) => {
      const db = await requireDb();
      const [client] = await db.select().from(onboardingClients).where(eq(onboardingClients.id, input.id)).limit(1);
      if (!client) return { ok: false };
      const week = computeCurrentWeek(client.sentToClient);
      await db.update(onboardingClients)
        .set({ currentRating: input.rating, ...(week != null ? { currentWeek: week } : {}) } as any)
        .where(eq(onboardingClients.id, input.id));
      return { ok: true };
    }),

  // "Current" note — same OWN columns, independent of milestones. Also stamps
  // currentWeek so you can see which week you left the note in.
  setGeneralNote: adminProcedure
    .input(z.object({ id: z.number(), notes: z.string() }))
    .mutation(async ({ input }) => {
      const db = await requireDb();
      const cleanNotes = input.notes || null;
      const [client] = await db.select().from(onboardingClients).where(eq(onboardingClients.id, input.id)).limit(1);
      if (!client) return { ok: false };
      const week = computeCurrentWeek(client.sentToClient);
      await db.update(onboardingClients)
        .set({ currentNote: cleanNotes, ...(cleanNotes != null && week != null ? { currentWeek: week } : {}) } as any)
        .where(eq(onboardingClients.id, input.id));
      return { ok: true };
    }),

  // Clear the whole "Current" entry (rating + note + week) for a client.
  clearGeneral: adminProcedure
    .input(z.object({ id: z.number() }))
    .mutation(async ({ input }) => {
      const db = await requireDb();
      await db.update(onboardingClients)
        .set({ currentRating: null, currentNote: null, currentWeek: null } as any)
        .where(eq(onboardingClients.id, input.id));
      return { ok: true };
    }),

  /**
   * Pull the Client Progress "sweep" (clientRatings: 🟢🟡🔴 + notes set per
   * client) INTO the milestone fields. For every ACTIVE client currently AT a
   * milestone week (2/4/8/12), mark that milestone contacted and copy across
   * the sweep's rating + notes. This is the reverse of setRating/setNotes,
   * which already push milestone edits back out to Client Progress.
   *
   * Matching is by coach + cleaned client name (suffixes like "(26 wk)" /
   * "(UPFRONT - 27 JUL)" stripped on both sides). Clients not at a milestone
   * week, or without a sweep rating, are left untouched.
   */
  syncFromSweep: adminProcedure
    .input(z.object({ coachId: z.number().optional() }).optional())
    .mutation(async ({ input }) => {
      const db = await requireDb();

      const ratings = input?.coachId
        ? await db.select().from(clientRatings).where(eq(clientRatings.coachId, input.coachId))
        : await db.select().from(clientRatings);
      if (ratings.length === 0) return { count: 0, updated: [] as Array<{ clientName: string; week: number; rating: string }> };

      const coachRows = await db.select().from(coaches);
      const coachNameById = new Map<number, string>(coachRows.map((c) => [c.id, c.name]));

      const clients = await db.select().from(onboardingClients)
        .where(and(eq(onboardingClients.status, "active"), isNull(onboardingClients.cancelledAt)));

      const normCoach = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim().toLowerCase();
      const cleanName = (n: string | null | undefined) => (n ?? "")
        .replace(/\s*\(.*\)\s*$/, "")
        .replace(/\s*UPFRONT.*$/i, "")
        .replace(/\s*DEC\s*OFFER.*$/i, "")
        .replace(/\s*PAUSE.*$/i, "")
        .replace(/\s*[-–—]\s*\d{1,2}[\s/.-]+\w+.*$/, "")
        .trim()
        .toLowerCase();

      const ratingByKey = new Map<string, (typeof ratings)[number]>();
      for (const r of ratings) {
        ratingByKey.set(normCoach(coachNameById.get(r.coachId)) + "|" + cleanName(r.clientName), r);
      }

      const todayMon = getMonday(getTodayMelbourne());
      const today = getTodayMelbourne();
      const MILESTONE_WEEKS = [2, 4, 8, 12];
      const MILESTONE_WEEKS_26 = [16, 20, 24]; // only for clients tagged "(26 wk)"
      const updated: Array<{ clientName: string; week: number; rating: string }> = [];

      for (const cl of clients) {
        if (!cl.sentToClient) continue;
        const startMon = getMonday(cl.sentToClient);
        const week = Math.floor((new Date(todayMon + "T00:00:00").getTime() - new Date(startMon + "T00:00:00").getTime()) / (7 * 86400000)) + 1;
        if (!MILESTONE_WEEKS.includes(week) && !(MILESTONE_WEEKS_26.includes(week) && is26WeekTag(cl.clientName))) continue;

        const r = ratingByKey.get(normCoach(cl.coach) + "|" + cleanName(cl.clientName));
        if (!r) continue;

        const ratingField = `milestone${week}Rating` as any;
        const notesField = `milestone${week}Notes` as any;
        const contactedField = `milestone${week}ContactedAt` as any;
        const set: Record<string, any> = { [ratingField]: r.rating, [notesField]: r.notes ?? null };
        // Mark contacted only if not already — don't overwrite an existing contact date.
        if (!(cl as any)[contactedField]) set[contactedField] = today;

        await db.update(onboardingClients).set(set).where(eq(onboardingClients.id, cl.id));
        updated.push({ clientName: cl.clientName, week, rating: r.rating });
      }

      return { count: updated.length, updated };
    }),
});

const rosterRouter = t.router({
  list: adminProcedure
    .input(z.object({ coachId: z.number().optional() }).optional())
    .query(async ({ input }) => {
      const db = await requireDb();
      const conditions: any[] = [eq(rosterAssignments.isActive, 1)];
      if (input?.coachId) conditions.push(eq(rosterAssignments.coachId, input.coachId));
      return db.select().from(rosterAssignments)
        .where(and(...conditions))
        .orderBy(rosterAssignments.coachName, rosterAssignments.dayOfWeek, rosterAssignments.clientName);
    }),

  assign: adminProcedure
    .input(z.object({
      coachId: z.number(),
      coachName: z.string(),
      clientName: z.string(),
      dayOfWeek: z.enum(["monday", "tuesday", "wednesday", "thursday", "friday"]),
      paymentType: z.enum(["subscription", "upfront"]).optional(),
      upfrontWeeks: z.number().optional(),
    }))
    .mutation(async ({ input }) => {
      const db = await requireDb();
      const today = getTodayMelbourne();
      try {
        await db.insert(rosterAssignments).values({
          coachId: input.coachId,
          coachName: input.coachName,
          clientName: input.clientName,
          dayOfWeek: input.dayOfWeek,
          paymentType: input.paymentType ?? "subscription",
          upfrontWeeks: input.upfrontWeeks ?? null,
          rosterStartDate: today,
          isActive: 1,
        });
      } catch (err: any) {
        if (err.message?.includes("Duplicate")) {
          await db.update(rosterAssignments)
            .set({
              isActive: 1,
              paymentType: input.paymentType ?? "subscription",
              upfrontWeeks: input.upfrontWeeks ?? null,
              rosterStartDate: today,
            })
            .where(and(
              eq(rosterAssignments.coachId, input.coachId),
              eq(rosterAssignments.clientName, input.clientName),
              eq(rosterAssignments.dayOfWeek, input.dayOfWeek),
            ));
        } else throw err;
      }
      return { ok: true };
    }),

  unassign: adminProcedure
    .input(z.object({ id: z.number() }))
    .mutation(async ({ input }) => {
      const db = await requireDb();
      await db.update(rosterAssignments)
        .set({ isActive: 0 })
        .where(eq(rosterAssignments.id, input.id));
      return { ok: true };
    }),

  move: adminProcedure
    .input(z.object({
      id: z.number(),
      dayOfWeek: z.enum(["monday", "tuesday", "wednesday", "thursday", "friday"]),
    }))
    .mutation(async ({ input }) => {
      const db = await requireDb();
      await db.update(rosterAssignments)
        .set({ dayOfWeek: input.dayOfWeek })
        .where(eq(rosterAssignments.id, input.id));
      return { ok: true };
    }),
});

// ─── App Router ────────────────────────────────────────────────────────────────

export const appRouter = t.router({
  checkins: checkinsRouter,
  clientCheckins: clientCheckinsRouter,
  coaches: coachesRouter,
  performance: performanceRouter,
  sweepReport: sweepReportRouter,
  users: usersRouter,
  kudos: kudosRouter,
  sales: salesRouter,
  audits: auditsRouter,
  onboarding: onboardingRouter,
  roster: rosterRouter,
  milestones: milestonesRouter,
});

export type AppRouter = typeof appRouter;
