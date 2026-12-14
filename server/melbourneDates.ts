/**
 * Melbourne date helpers shared by the tRPC router and the Claude connector.
 *
 * All date logic uses Australia/Melbourne timezone.
 * Week starts on Monday, format YYYY-MM-DD.
 *
 * These were moved out of routers.ts unchanged so both callers resolve
 * "today" and the week start in exactly the same way.
 */

import type { DayKey } from "./rosterUtils";

/** Get today's date in Australia/Melbourne as YYYY-MM-DD. */
export function getTodayMelbourne(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Australia/Melbourne",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

/** Get the Monday (week start) of the week containing a YYYY-MM-DD date. */
export function getMonday(dateStr: string): string {
  const d = new Date(dateStr + "T12:00:00+10:00"); // noon AEST to avoid DST issues
  const day = d.getUTCDay(); // 0=Sun, 1=Mon …
  const diff = day === 0 ? -6 : 1 - day;
  d.setUTCDate(d.getUTCDate() + diff);
  return d.toISOString().slice(0, 10);
}

/** Get the day-of-week key for a YYYY-MM-DD date. */
export function getDayKey(dateStr: string): DayKey | null {
  const d = new Date(dateStr + "T12:00:00+10:00");
  const day = d.getUTCDay();
  const map: Record<number, DayKey> = { 1: "monday", 2: "tuesday", 3: "wednesday", 4: "thursday", 5: "friday" };
  return map[day] ?? null;
}

/** Add N days to a YYYY-MM-DD date string. */
export function addDays(dateStr: string, n: number): string {
  const d = new Date(dateStr + "T12:00:00+10:00");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
