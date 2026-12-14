/**
 * Who a connector token belongs to.
 *
 * The identity is always worked out from the app's own users and coaches
 * tables, starting from the user id stored against the token. Nothing the
 * caller sends is ever used to decide who they are.
 *
 * Allowed in: admins (users.role === "admin", the same check the app's
 * adminProcedure uses) and users linked to an active coach. Everyone else,
 * including sales users and anyone without an app account, resolves to null
 * and is refused.
 */

import { and, asc, eq } from "drizzle-orm";

import { getDb } from "../db";
import { coaches, users } from "../../drizzle/schema";

export type ConnectorIdentity = {
  userId: number;
  userName: string;
  email: string | null;
  isAdmin: boolean;
  /** The coach this user is linked to. Null only for an admin with no coach profile. */
  coachId: number | null;
  coachName: string | null;
};

export interface IdentityStore {
  getUser(userId: number): Promise<{ id: number; name: string | null; email: string | null; role: string } | null>;
  getActiveCoachForUser(userId: number): Promise<{ id: number; name: string } | null>;
}

/** Returns null when the user may not use the connector. Throws if the database cannot be read. */
export async function resolveConnectorIdentity(store: IdentityStore, userId: number): Promise<ConnectorIdentity | null> {
  const user = await store.getUser(userId);
  if (!user) return null;
  const coach = await store.getActiveCoachForUser(user.id);
  const isAdmin = user.role === "admin";
  if (!isAdmin && !coach) return null;
  return {
    userId: user.id,
    userName: user.name || coach?.name || (user.email ? user.email.split("@")[0] : `User ${user.id}`),
    email: user.email ?? null,
    isAdmin,
    coachId: coach?.id ?? null,
    coachName: coach?.name ?? null,
  };
}

export class MySqlIdentityStore implements IdentityStore {
  async getUser(userId: number) {
    const db = await getDb();
    if (!db) throw new Error("Database unavailable");
    const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!user) return null;
    return { id: user.id, name: user.name ?? null, email: user.email ?? null, role: user.role };
  }

  async getActiveCoachForUser(userId: number) {
    const db = await getDb();
    if (!db) throw new Error("Database unavailable");
    const [coach] = await db
      .select({ id: coaches.id, name: coaches.name })
      .from(coaches)
      .where(and(eq(coaches.userId, userId), eq(coaches.isActive, 1)))
      .orderBy(asc(coaches.id))
      .limit(1);
    return coach ?? null;
  }
}
