import { mysqlTable, int, varchar, text, timestamp, datetime, mysqlEnum, uniqueIndex, index, json, boolean, tinyint, date, bigint } from "drizzle-orm/mysql-core";

// ─── Users ───────────────────────────────────────────────
// Managed by auth system. Stores all authenticated users.
export const users = mysqlTable("users", {
  id: int("id").autoincrement().primaryKey(),
  name: varchar("name", { length: 256 }),
  email: varchar("email", { length: 256 }),
  role: varchar("role", { length: 32 }).default("coach").notNull(),
  openId: varchar("openId", { length: 256 }),
  profileImageUrl: varchar("profileImageUrl", { length: 512 }),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
});

export type User = typeof users.$inferSelect;
export type InsertUser = typeof users.$inferInsert;

// ─── Coaches ─────────────────────────────────────────────
// Coach profiles linked to user accounts.
export const coaches = mysqlTable("coaches", {
  id: int("id").autoincrement().primaryKey(),
  name: varchar("name", { length: 128 }).notNull(),
  email: varchar("email", { length: 256 }),
  userId: int("userId"),
  slackUserId: varchar("slackUserId", { length: 64 }),
  timezone: varchar("timezone", { length: 64 }).default("Australia/Melbourne"),
  reminderTimes: json("reminderTimes").$type<string[]>(),
  workdays: json("workdays").$type<string[]>(),
  remindersEnabled: tinyint("remindersEnabled").default(1),
  leaveStartDate: varchar("leaveStartDate", { length: 10 }),
  leaveEndDate: varchar("leaveEndDate", { length: 10 }),
  isActive: tinyint("isActive").default(1).notNull(),
  excludeFromEngagement: tinyint("excludeFromEngagement").default(0).notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
});

export type Coach = typeof coaches.$inferSelect;
export type InsertCoach = typeof coaches.$inferInsert;

// ─── Check-In Records ───────────────────────────────────
// Daily coach check-in submissions (morning, follow-up, disengagement).
export const checkinRecords = mysqlTable("checkin_records", {
  id: int("id").autoincrement().primaryKey(),
  coachId: int("coachId").notNull(),
  recordDate: varchar("recordDate", { length: 10 }).notNull(), // YYYY-MM-DD
  // Morning review fields
  scheduledCount: int("scheduledCount"),
  completedCount: int("completedCount"),
  moodScore: int("moodScore"),               // 1-5
  actionPlan: text("actionPlan"),
  workingHours: varchar("workingHours", { length: 256 }),
  morningNotes: text("morningNotes"),
  morningSubmittedAt: timestamp("morningSubmittedAt"),
  // Follow-up outreach fields
  followupCount: int("followupCount"),
  followupNotes: text("followupNotes"),
  followupSubmittedAt: timestamp("followupSubmittedAt"),
  // Disengagement outreach fields
  disengagementCount: int("disengagementCount"),
  disengagementNotes: text("disengagementNotes"),
  disengagementSubmittedAt: timestamp("disengagementSubmittedAt"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
}, (t) => ({
  uqCoachDate: uniqueIndex("uq_coach_date").on(t.coachId, t.recordDate),
}));

export type CheckinRecord = typeof checkinRecords.$inferSelect;
export type InsertCheckinRecord = typeof checkinRecords.$inferInsert;

// ─── Client Check-Ins ────────────────────────────────────
// Tracks whether each client's check-in was completed each week.
export const clientCheckIns = mysqlTable("client_check_ins", {
  id: int("id").autoincrement().primaryKey(),
  coachId: int("coachId").notNull(),
  coachName: varchar("coachName", { length: 128 }).notNull(),
  clientName: varchar("clientName", { length: 256 }).notNull(),
  dayOfWeek: mysqlEnum("dayOfWeek", ["monday", "tuesday", "wednesday", "thursday", "friday"]).notNull(),
  weekStart: varchar("weekStart", { length: 10 }).notNull(), // YYYY-MM-DD (Monday)
  completedByUserId: int("completedByUserId").default(0),
  completedAt: timestamp("completedAt"),
  clientSubmitted: tinyint("clientSubmitted").default(0),
  clientSubmittedAt: timestamp("clientSubmittedAt"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
}, (t) => ({
  uqClientWeekDay: uniqueIndex("uq_client_week_day").on(t.coachId, t.clientName, t.dayOfWeek, t.weekStart),
}));

// NOTE: client_check_ins also has three nullable columns that are NOT declared
// above on purpose: completedVia, loomUrl and completionNote. They record that a
// completion came from the Claude connector. They are added at boot by
// ensureConnectorSchema() in server/db.ts and written with raw SQL in
// server/rosterService.ts, so the app's own queries never depend on them.

export type ClientCheckIn = typeof clientCheckIns.$inferSelect;
export type InsertClientCheckIn = typeof clientCheckIns.$inferInsert;

// ─── Excused Clients ─────────────────────────────────────
// Valid excuse submissions for missed check-ins.
export const excusedClients = mysqlTable("excused_clients", {
  id: int("id").autoincrement().primaryKey(),
  coachId: int("coachId").notNull(),
  coachName: varchar("coachName", { length: 128 }).notNull(),
  clientName: varchar("clientName", { length: 256 }).notNull(),
  dayOfWeek: mysqlEnum("dayOfWeek", ["monday", "tuesday", "wednesday", "thursday", "friday"]).notNull(),
  weekStart: varchar("weekStart", { length: 10 }).notNull(),
  reason: text("reason").notNull(),
  status: mysqlEnum("status", ["pending", "approved", "rejected"]).default("pending").notNull(),
  submittedByUserId: int("submittedByUserId").notNull(),
  submittedAt: timestamp("submittedAt").defaultNow().notNull(),
  reviewedByUserId: int("reviewedByUserId"),
  reviewedAt: timestamp("reviewedAt"),
  slackMessageTs: varchar("slackMessageTs", { length: 64 }),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
}, (t) => ({
  uqCoachClientDayWeek: uniqueIndex("uq_excused_client").on(t.coachId, t.clientName, t.dayOfWeek, t.weekStart),
}));

export type ExcusedClient = typeof excusedClients.$inferSelect;
export type InsertExcusedClient = typeof excusedClients.$inferInsert;

// ─── Roster Client Starts ────────────────────────────────
// Tracks when each client first appeared on a coach's roster.
export const rosterClientStarts = mysqlTable("roster_client_starts", {
  id: int("id").autoincrement().primaryKey(),
  coachId: int("coachId").notNull(),
  coachName: varchar("coachName", { length: 128 }).notNull(),
  clientName: varchar("clientName", { length: 256 }).notNull(),
  dayOfWeek: mysqlEnum("dayOfWeek", ["monday", "tuesday", "wednesday", "thursday", "friday"]).notNull(),
  firstWeekStart: varchar("firstWeekStart", { length: 10 }).notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
}, (t) => ({
  uqRosterClient: uniqueIndex("uq_roster_client").on(t.coachId, t.clientName, t.dayOfWeek),
}));

export type RosterClientStart = typeof rosterClientStarts.$inferSelect;
export type InsertRosterClientStart = typeof rosterClientStarts.$inferInsert;

// ─── Roster Weekly Snapshots ─────────────────────────────
// Snapshots of the roster for each week (for historical accuracy).
export const rosterWeeklySnapshots = mysqlTable("roster_weekly_snapshots", {
  id: int("id").autoincrement().primaryKey(),
  coachId: int("coachId").notNull(),
  coachName: varchar("coachName", { length: 128 }).notNull(),
  weekStart: varchar("weekStart", { length: 10 }).notNull(),
  snapshotJson: json("snapshotJson").$type<Record<string, string[]>>().notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  uqCoachWeek: uniqueIndex("uq_roster_snapshot").on(t.coachId, t.weekStart),
}));

export type RosterWeeklySnapshot = typeof rosterWeeklySnapshots.$inferSelect;

// ─── Kudos ───────────────────────────────────────────────
// Recognition messages from managers to coaches.
export const kudos = mysqlTable("kudos", {
  id: int("id").autoincrement().primaryKey(),
  fromUserId: int("fromUserId").notNull(),
  coachId: int("coachId").notNull(),
  message: text("message").notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
});

export type Kudos = typeof kudos.$inferSelect;
export type InsertKudos = typeof kudos.$inferInsert;

// ─── Sweep Reports ───────────────────────────────────────
// Fortnightly performance sweep snapshots.
export const sweepReports = mysqlTable("sweep_reports", {
  id: int("id").autoincrement().primaryKey(),
  title: varchar("title", { length: 256 }).notNull(),
  createdByUserId: int("createdByUserId").notNull(),
  createdByName: varchar("createdByName", { length: 256 }).notNull(),
  snapshotJson: json("snapshotJson").notNull(),
  weekStart: varchar("weekStart", { length: 10 }).notNull(),
  isSaved: tinyint("isSaved").default(0).notNull(),
  scopeType: varchar("scopeType", { length: 16 }).default("all").notNull(),
  scopeCoachId: int("scopeCoachId"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
});

export type SweepReport = typeof sweepReports.$inferSelect;
export type InsertSweepReport = typeof sweepReports.$inferInsert;

// ─── Client Ratings ──────────────────────────────────────
// Traffic light performance ratings for clients.
export const clientRatings = mysqlTable("client_ratings", {
  id: int("id").autoincrement().primaryKey(),
  coachId: int("coachId").notNull(),
  clientName: varchar("clientName", { length: 256 }).notNull(),
  rating: mysqlEnum("rating", ["green", "yellow", "red", "blue"]).notNull(),
  notes: text("notes"),
  ratedAt: timestamp("ratedAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
}, (t) => ({
  uqCoachClient: uniqueIndex("uq_client_rating").on(t.coachId, t.clientName),
}));

export type ClientRating = typeof clientRatings.$inferSelect;
export type InsertClientRating = typeof clientRatings.$inferInsert;

// ─── Slack Reminder Log ──────────────────────────────────
// Deduplication log for Slack reminders (prevents duplicate sends).
export const slackReminderLog = mysqlTable("slack_reminder_log", {
  id: int("id").autoincrement().primaryKey(),
  coachId: int("coachId").notNull(),
  reminderDate: varchar("reminderDate", { length: 10 }).notNull(),
  reminderIndex: int("reminderIndex").notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  uqReminderSlot: uniqueIndex("uq_reminder_slot").on(t.coachId, t.reminderDate, t.reminderIndex),
}));

export type SlackReminderLog = typeof slackReminderLog.$inferSelect;

// ─── Paused Clients ─────────────────────────────────────────────────────────
export const pausedClients = mysqlTable("paused_clients", {
  id: int("id").primaryKey().autoincrement(),
  coachId: int("coachId").notNull(),
  clientName: varchar("clientName", { length: 255 }).notNull(),
  pausedByUserId: int("pausedByUserId"),
  pausedAt: datetime("pausedAt"),
  resumedAt: datetime("resumedAt"),
});

export type PausedClient = typeof pausedClients.$inferSelect;

// ─── Sales Check-Ins ────────────────────────────────────────────────────────
// Daily morning + evening check-ins for sales team members.
export const salesCheckins = mysqlTable("sales_checkins", {
  id: int("id").autoincrement().primaryKey(),
  userId: int("userId").notNull(),
  userName: varchar("userName", { length: 128 }).notNull(),
  recordDate: varchar("recordDate", { length: 10 }).notNull(), // YYYY-MM-DD
  // Morning
  moodScore: int("moodScore"),
  intendedWorkingHours: varchar("intendedWorkingHours", { length: 128 }),
  morningNotes: text("morningNotes"),
  morningSubmittedAt: timestamp("morningSubmittedAt"),
  // Evening
  howDayWent: text("howDayWent"),
  salesMade: int("salesMade"),
  intendedHoursNextDay: varchar("intendedHoursNextDay", { length: 128 }),
  eveningNotes: text("eveningNotes"),
  eveningSubmittedAt: timestamp("eveningSubmittedAt"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
}, (t) => ({
  uqUserDate: uniqueIndex("uq_sales_user_date").on(t.userId, t.recordDate),
}));

export type SalesCheckin = typeof salesCheckins.$inferSelect;

// ─── Friday Audits ──────────────────────────────────────────────────────────
// Weekly quality audit: 3 random completed clients selected per coach each Friday.
export const fridayAudits = mysqlTable("friday_audits", {
  id: int("id").autoincrement().primaryKey(),
  coachId: int("coachId").notNull(),
  coachName: varchar("coachName", { length: 128 }).notNull(),
  weekStart: varchar("weekStart", { length: 10 }).notNull(),
  selectedClients: json("selectedClients").$type<Array<{ name: string; day: string; loomLink?: string; notes?: string; rating?: "green" | "yellow" | "red" | "blue"; submitted?: boolean }>>().notNull(),
  allSubmittedAt: timestamp("allSubmittedAt"),
  reviewedAt: timestamp("reviewedAt"),
  reviewedByUserId: int("reviewedByUserId"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
}, (t) => ({
  uqCoachWeek: uniqueIndex("uq_friday_audit").on(t.coachId, t.weekStart),
}));

export type FridayAudit = typeof fridayAudits.$inferSelect;

// ─── Audit History ──────────────────────────────────────────────────────────
// Tracks which clients have been audited to avoid repeats.
export const auditHistory = mysqlTable("audit_history", {
  id: int("id").autoincrement().primaryKey(),
  coachId: int("coachId").notNull(),
  clientName: varchar("clientName", { length: 256 }).notNull(),
  lastAuditedWeek: varchar("lastAuditedWeek", { length: 10 }).notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  uqCoachClient: uniqueIndex("uq_audit_coach_client").on(t.coachId, t.clientName),
}));

export type AuditHistory = typeof auditHistory.$inferSelect;

// ─── Onboarding Clients ───────────────────────────────────────────────────
// Client onboarding checklist — replaces the ONBOARDING Google Sheet.
export const onboardingClients = mysqlTable("onboarding_clients", {
  id: int("id").autoincrement().primaryKey(),
  clientName: varchar("clientName", { length: 256 }).notNull(),
  coach: varchar("coach", { length: 128 }),
  status: mysqlEnum("status", ["onboarding", "active", "cancelled"]).default("onboarding").notNull(),
  datePaid: varchar("datePaid", { length: 10 }),
  dateDue: varchar("dateDue", { length: 10 }),
  appInviteSent: tinyint("appInviteSent").default(0).notNull(),
  contractSent: tinyint("contractSent").default(0).notNull(),
  requestedPhotos: varchar("requestedPhotos", { length: 10 }),
  mealPlan: tinyint("mealPlan").default(0).notNull(),
  training: tinyint("training").default(0).notNull(),
  sentToRich: tinyint("sentToRich").default(0).notNull(),
  welcomeVideo: tinyint("welcomeVideo").default(0).notNull(),
  sentToClient: varchar("sentToClient", { length: 10 }),
  subscription: tinyint("subscription").default(0).notNull(),
  videoAlertSentAt: varchar("videoAlertSentAt", { length: 10 }),
  milestone2ContactedAt: varchar("milestone2ContactedAt", { length: 10 }),
  milestone2Rating: varchar("milestone2Rating", { length: 16 }),
  milestone2Notes: text("milestone2Notes"),
  milestone4ContactedAt: varchar("milestone4ContactedAt", { length: 10 }),
  milestone4Rating: varchar("milestone4Rating", { length: 16 }),
  milestone4Notes: text("milestone4Notes"),
  milestone8ContactedAt: varchar("milestone8ContactedAt", { length: 10 }),
  milestone8Rating: varchar("milestone8Rating", { length: 16 }),
  milestone8Notes: text("milestone8Notes"),
  milestone12ContactedAt: varchar("milestone12ContactedAt", { length: 10 }),
  milestone12Rating: varchar("milestone12Rating", { length: 16 }),
  milestone12Notes: text("milestone12Notes"),
  // Extra milestones for 26-week-minimum clients only ("(26 wk)" tag).
  milestone16ContactedAt: varchar("milestone16ContactedAt", { length: 10 }),
  milestone16Rating: varchar("milestone16Rating", { length: 16 }),
  milestone16Notes: text("milestone16Notes"),
  milestone20ContactedAt: varchar("milestone20ContactedAt", { length: 10 }),
  milestone20Rating: varchar("milestone20Rating", { length: 16 }),
  milestone20Notes: text("milestone20Notes"),
  milestone24ContactedAt: varchar("milestone24ContactedAt", { length: 10 }),
  milestone24Rating: varchar("milestone24Rating", { length: 16 }),
  milestone24Notes: text("milestone24Notes"),
  // "Current" column (All Active Clients) — a standalone rating/note set any
  // time, independent of the milestone weeks. currentWeek = the week it was set.
  currentRating: varchar("currentRating", { length: 16 }),
  currentNote: text("currentNote"),
  currentWeek: int("currentWeek"),
  assignedDay: mysqlEnum("assignedDay", ["monday", "tuesday", "wednesday", "thursday", "friday"]),
  paymentType: mysqlEnum("paymentType", ["subscription", "upfront"]).default("subscription"),
  salesPerson: varchar("salesPerson", { length: 64 }),
  // Lead source — where the client came from: marketing | organic | referral | returning.
  // For referrals: who referred them, how they know each other, and whether the
  // referrer is a current/past client etc.
  leadSource: varchar("leadSource", { length: 32 }),
  referredBy: varchar("referredBy", { length: 256 }),
  referrerRelation: varchar("referrerRelation", { length: 128 }),
  referrerType: varchar("referrerType", { length: 64 }),
  // Returning clients: the date they finished their previous stint (YYYY-MM-DD).
  returningFinishedAt: varchar("returningFinishedAt", { length: 10 }),
  notes: text("notes"),
  cancelledAt: datetime("cancelledAt"),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
}, (t) => ({
  uqClientCoach: uniqueIndex("uq_onboarding_client_coach").on(t.clientName, t.coach),
}));

export type OnboardingClient = typeof onboardingClients.$inferSelect;

// ─── Roster Assignments ───────────────────────────────────────────────────────
// DB-backed roster replacing the Google Sheet CLIENT ROSTER.
export const rosterAssignments = mysqlTable("roster_assignments", {
  id: int("id").autoincrement().primaryKey(),
  coachId: int("coachId").notNull(),
  coachName: varchar("coachName", { length: 128 }).notNull(),
  clientName: varchar("clientName", { length: 256 }).notNull(),
  dayOfWeek: mysqlEnum("dayOfWeek", ["monday", "tuesday", "wednesday", "thursday", "friday"]).notNull(),
  paymentType: mysqlEnum("paymentType", ["subscription", "upfront"]).default("subscription").notNull(),
  upfrontWeeks: int("upfrontWeeks"),
  rosterStartDate: varchar("rosterStartDate", { length: 10 }),
  isActive: tinyint("isActive").default(1).notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
}, (t) => ({
  uqRosterAssignment: uniqueIndex("uq_roster_assignment").on(t.coachId, t.clientName, t.dayOfWeek),
}));

export type RosterAssignment = typeof rosterAssignments.$inferSelect;

export const rosterDayOverrides = mysqlTable("roster_day_overrides", {
  id: int("id").autoincrement().primaryKey(),
  coachId: int("coachId").notNull(),
  weekStart: varchar("weekStart", { length: 10 }).notNull(),
  clientName: varchar("clientName", { length: 256 }).notNull(),
  dayOfWeek: mysqlEnum("dayOfWeek", ["monday", "tuesday", "wednesday", "thursday", "friday"]).notNull(),
  createdByUserId: int("createdByUserId").notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
}, (t) => ({
  uqOverride: uniqueIndex("uq_roster_day_override").on(t.coachId, t.weekStart, t.clientName),
}));

export type RosterDayOverride = typeof rosterDayOverrides.$inferSelect;

// ─── Claude connector (MCP) OAuth ────────────────────────
// Tables behind the Claude connector at /mcp. Created at boot by
// ensureConnectorSchema() in server/db.ts (this app does not run migrations in
// production). Codes and tokens are stored as SHA-256 hashes only. All time
// fields are epoch milliseconds.

/** Claude apps that registered themselves to connect (dynamic client registration). */
export const mcpOAuthClients = mysqlTable("mcp_oauth_clients", {
  clientId: varchar("clientId", { length: 64 }).primaryKey(),
  clientName: varchar("clientName", { length: 256 }),
  redirectUris: text("redirectUris").notNull(), // JSON array of strings
  createdAt: bigint("createdAt", { mode: "number" }).notNull(),
});

/** One-time authorisation codes, swapped for tokens straight after sign-in. */
export const mcpOAuthCodes = mysqlTable("mcp_oauth_codes", {
  codeHash: varchar("codeHash", { length: 64 }).primaryKey(),
  grantId: varchar("grantId", { length: 64 }).notNull(),
  clientId: varchar("clientId", { length: 64 }).notNull(),
  userId: int("userId").notNull(),
  coachId: int("coachId"),
  redirectUri: varchar("redirectUri", { length: 512 }).notNull(),
  codeChallenge: varchar("codeChallenge", { length: 128 }).notNull(),
  scopes: varchar("scopes", { length: 256 }).notNull(),
  resource: varchar("resource", { length: 512 }).notNull(),
  expiresAt: bigint("expiresAt", { mode: "number" }).notNull(),
  usedAt: bigint("usedAt", { mode: "number" }),
});

/** Access and refresh tokens, each bound to an app user and their coach. */
export const mcpOAuthTokens = mysqlTable("mcp_oauth_tokens", {
  id: int("id").autoincrement().primaryKey(),
  tokenHash: varchar("tokenHash", { length: 64 }).notNull(),
  tokenType: varchar("tokenType", { length: 16 }).notNull(), // "access" | "refresh"
  grantId: varchar("grantId", { length: 64 }).notNull(),
  clientId: varchar("clientId", { length: 64 }).notNull(),
  userId: int("userId").notNull(),
  coachId: int("coachId"),
  scopes: varchar("scopes", { length: 256 }).notNull(),
  resource: varchar("resource", { length: 512 }).notNull(),
  expiresAt: bigint("expiresAt", { mode: "number" }).notNull(),
  revokedAt: bigint("revokedAt", { mode: "number" }),
  rotatedAt: bigint("rotatedAt", { mode: "number" }),
  createdAt: bigint("createdAt", { mode: "number" }).notNull(),
}, (t) => ({
  uqTokenHash: uniqueIndex("uq_mcp_token_hash").on(t.tokenHash),
  idxGrant: index("idx_mcp_token_grant").on(t.grantId),
}));
