import { drizzle } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";
import { eq, and, gte, lte, inArray } from "drizzle-orm";
import { ENV } from "./env";
import * as schema from "../drizzle/schema";
import {
  coaches,
  checkinRecords,
  clientCheckIns,
  excusedClients,
  clientRatings,
} from "../drizzle/schema";

let db: ReturnType<typeof drizzle> | null = null;

/**
 * Get or create the database connection.
 *
 * Uses a pool so dropped/idle-killed connections are transparently replaced —
 * a single `createConnection` would go permanently dead after MySQL's wait_timeout.
 */
export async function getDb() {
  if (db) return db;

  if (!ENV.databaseUrl) {
    console.error("DATABASE_URL is not set");
    return null;
  }

  try {
    const pool = mysql.createPool({
      uri: ENV.databaseUrl,
      connectionLimit: 10,
      enableKeepAlive: true,
      keepAliveInitialDelay: 10_000,
      idleTimeout: 60_000,
    });
    db = drizzle(pool, { schema, mode: "default" });
    return db;
  } catch (error) {
    console.error("Failed to connect to database:", error);
    return null;
  }
}

/**
 * Idempotently ensure the "Current" column fields exist on onboarding_clients.
 * Additive + nullable only — never drops or alters existing data. Safe to run
 * on every boot; it no-ops once the columns are present. Wrapped so a failure
 * can never crash startup.
 */
export async function ensureCurrentColumns(): Promise<void> {
  if (!ENV.databaseUrl) return;
  let conn: mysql.Connection | undefined;
  try {
    conn = await mysql.createConnection({ uri: ENV.databaseUrl });
    const [rows] = await conn.query(
      "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'onboarding_clients'",
    );
    const existing = new Set((rows as any[]).map(r => r.COLUMN_NAME));
    const needed = [
      { name: "currentRating", ddl: "ADD COLUMN `currentRating` varchar(16) NULL" },
      { name: "currentNote", ddl: "ADD COLUMN `currentNote` text NULL" },
      { name: "currentWeek", ddl: "ADD COLUMN `currentWeek` int NULL" },
      { name: "leadSource", ddl: "ADD COLUMN `leadSource` varchar(32) NULL" },
      { name: "referredBy", ddl: "ADD COLUMN `referredBy` varchar(256) NULL" },
      { name: "referrerRelation", ddl: "ADD COLUMN `referrerRelation` varchar(128) NULL" },
      { name: "referrerType", ddl: "ADD COLUMN `referrerType` varchar(64) NULL" },
      { name: "returningFinishedAt", ddl: "ADD COLUMN `returningFinishedAt` varchar(10) NULL" },
      { name: "milestone16ContactedAt", ddl: "ADD COLUMN `milestone16ContactedAt` varchar(10) NULL" },
      { name: "milestone16Rating", ddl: "ADD COLUMN `milestone16Rating` varchar(16) NULL" },
      { name: "milestone16Notes", ddl: "ADD COLUMN `milestone16Notes` text NULL" },
      { name: "milestone20ContactedAt", ddl: "ADD COLUMN `milestone20ContactedAt` varchar(10) NULL" },
      { name: "milestone20Rating", ddl: "ADD COLUMN `milestone20Rating` varchar(16) NULL" },
      { name: "milestone20Notes", ddl: "ADD COLUMN `milestone20Notes` text NULL" },
      { name: "milestone24ContactedAt", ddl: "ADD COLUMN `milestone24ContactedAt` varchar(10) NULL" },
      { name: "milestone24Rating", ddl: "ADD COLUMN `milestone24Rating` varchar(16) NULL" },
      { name: "milestone24Notes", ddl: "ADD COLUMN `milestone24Notes` text NULL" },
    ];
    const missing = needed.filter(n => !existing.has(n.name));
    if (missing.length === 0) return;
    await conn.query("ALTER TABLE `onboarding_clients` " + missing.map(m => m.ddl).join(", "));
    console.log(`[schema] added onboarding columns: ${missing.map(m => m.name).join(", ")}`);
  } catch (err) {
    console.error("[schema] ensureCurrentColumns failed (non-fatal):", err);
  } finally {
    if (conn) await conn.end().catch(() => {});
  }
}

/**
 * Idempotently create what the Claude connector (/mcp) needs:
 *   - three tables for its sign-in (clients, one-time codes, tokens)
 *   - three nullable columns on client_check_ins recording that a completion
 *     came from Claude (completedVia, loomUrl, completionNote)
 *
 * Additive only — never drops or alters existing data. Safe to run on every
 * boot. Wrapped so a failure can never crash startup; if it does fail the
 * connector reports errors instead of the app going down.
 */
export async function ensureConnectorSchema(): Promise<void> {
  if (!ENV.databaseUrl) return;
  let conn: mysql.Connection | undefined;
  try {
    conn = await mysql.createConnection({ uri: ENV.databaseUrl });

    await conn.query(`CREATE TABLE IF NOT EXISTS \`mcp_oauth_clients\` (
      \`clientId\` varchar(64) NOT NULL,
      \`clientName\` varchar(256) NULL,
      \`redirectUris\` text NOT NULL,
      \`createdAt\` bigint NOT NULL,
      PRIMARY KEY (\`clientId\`)
    )`);

    await conn.query(`CREATE TABLE IF NOT EXISTS \`mcp_oauth_codes\` (
      \`codeHash\` varchar(64) NOT NULL,
      \`grantId\` varchar(64) NOT NULL,
      \`clientId\` varchar(64) NOT NULL,
      \`userId\` int NOT NULL,
      \`coachId\` int NULL,
      \`redirectUri\` varchar(512) NOT NULL,
      \`codeChallenge\` varchar(128) NOT NULL,
      \`scopes\` varchar(256) NOT NULL,
      \`resource\` varchar(512) NOT NULL,
      \`expiresAt\` bigint NOT NULL,
      \`usedAt\` bigint NULL,
      PRIMARY KEY (\`codeHash\`)
    )`);

    await conn.query(`CREATE TABLE IF NOT EXISTS \`mcp_oauth_tokens\` (
      \`id\` int NOT NULL AUTO_INCREMENT,
      \`tokenHash\` varchar(64) NOT NULL,
      \`tokenType\` varchar(16) NOT NULL,
      \`grantId\` varchar(64) NOT NULL,
      \`clientId\` varchar(64) NOT NULL,
      \`userId\` int NOT NULL,
      \`coachId\` int NULL,
      \`scopes\` varchar(256) NOT NULL,
      \`resource\` varchar(512) NOT NULL,
      \`expiresAt\` bigint NOT NULL,
      \`revokedAt\` bigint NULL,
      \`rotatedAt\` bigint NULL,
      \`createdAt\` bigint NOT NULL,
      PRIMARY KEY (\`id\`),
      UNIQUE KEY \`uq_mcp_token_hash\` (\`tokenHash\`),
      KEY \`idx_mcp_token_grant\` (\`grantId\`)
    )`);

    const [rows] = await conn.query(
      "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'client_check_ins'",
    );
    const existing = new Set((rows as any[]).map(r => r.COLUMN_NAME));
    const needed = [
      { name: "completedVia", ddl: "ADD COLUMN `completedVia` varchar(32) NULL" },
      { name: "loomUrl", ddl: "ADD COLUMN `loomUrl` varchar(512) NULL" },
      { name: "completionNote", ddl: "ADD COLUMN `completionNote` text NULL" },
    ];
    const missing = needed.filter(n => !existing.has(n.name));
    if (existing.size > 0 && missing.length > 0) {
      await conn.query("ALTER TABLE `client_check_ins` " + missing.map(m => m.ddl).join(", "));
      console.log(`[schema] added check-in columns: ${missing.map(m => m.name).join(", ")}`);
    }
  } catch (err) {
    console.error("[schema] ensureConnectorSchema failed (non-fatal):", err);
  } finally {
    if (conn) await conn.end().catch(() => {});
  }
}

// ─── Helper functions used by Slack / Typeform / PDF modules ──────────────────

/** Get all coaches. */
export async function getAllCoaches() {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(coaches);
}

/** Get the Monday (YYYY-MM-DD) of the week containing a date. */
function getMonday(date: Date): string {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  const dow = d.getDay();
  const diff = dow === 0 ? -6 : 1 - dow;
  d.setDate(d.getDate() + diff);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${dd}`;
}

/**
 * Get last week's check-in summary.
 * Returns records normalised to the shape expected by slackWeeklySummary:
 *   { coachId, coachName, submissionType, scheduledCheckins, completedCheckins, moodScore, followupMessagesSent }
 */
export async function getLastWeekSummary() {
  const db = await getDb();
  if (!db) return null;

  const now = new Date();
  const lastMonday = new Date(now);
  lastMonday.setDate(now.getDate() - 7);
  const startDate = getMonday(lastMonday);
  const endDateObj = new Date(startDate + "T00:00:00");
  endDateObj.setDate(endDateObj.getDate() + 4);
  const endDate = endDateObj.toISOString().slice(0, 10);

  const rows = await db
    .select()
    .from(checkinRecords)
    .where(and(gte(checkinRecords.recordDate, startDate), lte(checkinRecords.recordDate, endDate)));

  if (rows.length === 0) return null;

  // Look up coach names
  const allCoaches = await db.select().from(coaches);
  const coachMap = new Map(allCoaches.map(c => [c.id, c.name]));

  // Flatten each checkin row into separate "submission type" records
  type FlatRecord = {
    coachId: number;
    coachName: string;
    submissionType: "morning" | "followup" | "disengagement";
    scheduledCheckins: number | null;
    completedCheckins: number | null;
    moodScore: number | null;
    followupMessagesSent: number | null;
  };
  const records: FlatRecord[] = [];

  for (const r of rows) {
    const coachName = coachMap.get(r.coachId) ?? `Coach #${r.coachId}`;
    if (r.morningSubmittedAt) {
      records.push({
        coachId: r.coachId,
        coachName,
        submissionType: "morning",
        scheduledCheckins: r.scheduledCount,
        completedCheckins: r.completedCount,
        moodScore: r.moodScore,
        followupMessagesSent: null,
      });
    }
    if (r.followupSubmittedAt) {
      records.push({
        coachId: r.coachId,
        coachName,
        submissionType: "followup",
        scheduledCheckins: null,
        completedCheckins: null,
        moodScore: null,
        followupMessagesSent: r.followupCount,
      });
    }
  }

  return { records, startDate, endDate };
}

/** Get all client check-ins for a given week (all coaches). */
export async function getAllClientCheckInsForWeek(weekStart: string) {
  const db = await getDb();
  if (!db) return [];
  return db
    .select()
    .from(clientCheckIns)
    .where(eq(clientCheckIns.weekStart, weekStart));
}

/** Get client check-ins for a specific coach and week. */
export async function getClientCheckInsForWeek(coachId: number, weekStart: string) {
  const db = await getDb();
  if (!db) return [];
  return db
    .select()
    .from(clientCheckIns)
    .where(and(eq(clientCheckIns.coachId, coachId), eq(clientCheckIns.weekStart, weekStart)));
}

/** Get all performance ratings (client ratings). */
export async function getAllPerformanceRatings() {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(clientRatings);
}

/**
 * Get checkin records for a date range.
 * Returns rows normalised with submissionType / followupMessagesSent / disengagementMessagesSent.
 */
export async function getCheckinRecordsByDateRange(startDate: string, endDate: string) {
  const db = await getDb();
  if (!db) return [];

  const rows = await db
    .select()
    .from(checkinRecords)
    .where(and(gte(checkinRecords.recordDate, startDate), lte(checkinRecords.recordDate, endDate)));

  // Look up coach names
  const allCoaches = await db.select().from(coaches);
  const coachMap = new Map(allCoaches.map(c => [c.id, c.name]));

  type FlatRecord = {
    coachId: number;
    coachName: string;
    submissionType: "morning" | "followup" | "disengagement";
    moodScore: number | null;
    followupMessagesSent: number | null;
    disengagementMessagesSent: number | null;
  };
  const records: FlatRecord[] = [];

  for (const r of rows) {
    const coachName = coachMap.get(r.coachId) ?? `Coach #${r.coachId}`;
    if (r.morningSubmittedAt) {
      records.push({
        coachId: r.coachId,
        coachName,
        submissionType: "morning",
        moodScore: r.moodScore,
        followupMessagesSent: null,
        disengagementMessagesSent: null,
      });
    }
    if (r.followupSubmittedAt) {
      records.push({
        coachId: r.coachId,
        coachName,
        submissionType: "followup",
        moodScore: null,
        followupMessagesSent: r.followupCount,
        disengagementMessagesSent: null,
      });
    }
    if (r.disengagementSubmittedAt) {
      records.push({
        coachId: r.coachId,
        coachName,
        submissionType: "disengagement",
        moodScore: null,
        followupMessagesSent: null,
        disengagementMessagesSent: r.disengagementCount,
      });
    }
  }

  return records;
}

/** Get all client check-ins for multiple weeks. */
export async function getAllClientCheckInsByWeekRange(weeks: string[]) {
  const db = await getDb();
  if (!db) return [];
  if (weeks.length === 0) return [];
  return db
    .select()
    .from(clientCheckIns)
    .where(inArray(clientCheckIns.weekStart, weeks));
}

/** Get all active pauses (no pause table exists yet — returns empty array). */
export async function getAllActivePauses(): Promise<Array<{ coachId: number; clientName: string }>> {
  return [];
}

/** Get all approved excuses for the given weeks. */
export async function getAllApprovedExcusesForWeeks(weeks: string[]) {
  const db = await getDb();
  if (!db) return [];
  if (weeks.length === 0) return [];
  return db
    .select()
    .from(excusedClients)
    .where(and(eq(excusedClients.status, "approved"), inArray(excusedClients.weekStart, weeks)));
}

/**
 * Toggle the clientSubmitted flag for a client check-in row.
 * Used by typeformBackfill.
 */
export async function toggleClientSubmitted(params: {
  coachId: number;
  coachName: string;
  clientName: string;
  dayOfWeek: "monday" | "tuesday" | "wednesday" | "thursday" | "friday";
  weekStart: string;
  newValue: boolean;
  submittedByUserId: number;
}): Promise<void> {
  const db = await getDb();
  if (!db) return;

  const existing = await db.select().from(clientCheckIns).where(
    and(
      eq(clientCheckIns.coachId, params.coachId),
      eq(clientCheckIns.clientName, params.clientName),
      eq(clientCheckIns.dayOfWeek, params.dayOfWeek),
      eq(clientCheckIns.weekStart, params.weekStart),
    )
  ).limit(1);

  if (existing.length > 0) {
    const newVal = params.newValue ? 1 : 0;
    await db
      .update(clientCheckIns)
      .set({
        clientSubmitted: newVal,
        clientSubmittedAt: params.newValue ? new Date() : null,
      })
      .where(eq(clientCheckIns.id, existing[0].id));
  } else if (params.newValue) {
    await db.insert(clientCheckIns).values({
      coachId: params.coachId,
      coachName: params.coachName,
      clientName: params.clientName,
      dayOfWeek: params.dayOfWeek,
      weekStart: params.weekStart,
      completedByUserId: params.submittedByUserId,
      clientSubmitted: 1,
      clientSubmittedAt: new Date(),
    });
  }
}
