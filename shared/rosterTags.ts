/**
 * Reads the status tags Suzie/coaches write next to a client's name on the
 * CLIENT ROSTER sheet. Shared by the server (Milestones) and the coach app
 * (ClientCheckins) so both read names the same way.
 *
 * Real examples:
 *   "Naomi Lions (26 Wk)"                    → 26-week package
 *   "Anastasia Jossef (26 Wk) (14 Dec)"      → 26-week package, CANCELLED, finishes 14 Dec
 *   "Ami Rensen (26 Wk) 25 Jan"              → 26-week package, CANCELLED, finishes 25 Jan
 *   "Kristen Piredda (16 Mar)"               → cancelled, finishes 16 Mar
 *   "Sally Obermeder (26 Wk UPFRONT - 11 JAN)" → 26-week package, upfront (NOT a cancellation)
 *   "Isabella Montesano (26 Wk) paused 4/1"  → 26-week package, paused (NOT a cancellation)
 *   "Mia Gannoulis (26 Wk) DONT SHARE PHOTOS" → 26-week package, note only
 *
 * Every bracket is checked, not just the first — a package tag like "(26 Wk)"
 * no longer hides a finish date that comes after it.
 */

export type RosterTags = {
  /** Package length from a "(26 Wk)"-style tag, else null. */
  packageWeeks: number | null;
  /** Finish date text (e.g. "14 Dec") when the client has cancelled, else null. */
  cancellationDate: string | null;
  /** Pause text (e.g. "PAUSED 4/1") when the client is paused, else null. */
  pausedDate: string | null;
  /** True when tagged UPFRONT / DEC OFFER. */
  isUpfrontOrDec: boolean;
};

const PACKAGE_RE = /(\d+)\s*(wk|wks|week|weeks)\b/i;
const UPFRONT_RE = /UPFRONT|DEC.?OFFER/i;
const PAUSE_RE = /PAUS/i;
const MONTH = "(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*";
// "14 Dec", "14th December", "4/1", "22/04", "22.04.26", "Dec 14"
const DATE_RE = new RegExp(`(\\b\\d{1,2}(st|nd|rd|th)?\\s*${MONTH}\\b)|(\\b\\d{1,2}\\s*[/.-]\\s*\\d{1,2}([/.-]\\d{2,4})?\\b)|(\\b${MONTH}\\s*\\d{1,2}\\b)`, "i");

export function parseRosterTags(raw?: string | null): RosterTags {
  const out: RosterTags = { packageWeeks: null, cancellationDate: null, pausedDate: null, isUpfrontOrDec: false };
  if (!raw) return out;

  const tags = [...raw.matchAll(/\(([^)]*)\)/g)].map(m => m[1].trim()).filter(Boolean);
  // Free text after the last ")" — e.g. "(26 Wk) 25 Jan" / "(26 Wk) paused 4/1"
  const lastClose = raw.lastIndexOf(")");
  const trailing = lastClose >= 0 ? raw.slice(lastClose + 1).replace(/^[\s*\-–—]+/, "").trim() : "";

  for (const tag of tags) {
    const pkg = tag.match(PACKAGE_RE);
    if (pkg && out.packageWeeks == null) out.packageWeeks = parseInt(pkg[1], 10);
    if (UPFRONT_RE.test(tag)) { out.isUpfrontOrDec = true; continue; }
    if (PAUSE_RE.test(tag)) { out.pausedDate ??= tag; continue; }
    if (pkg) continue; // "(26 Wk)" is a package length, not a date
    // Any other bracket with a number in it = finish date (matches the old rule)
    if (/\d/.test(tag) && out.cancellationDate == null) out.cancellationDate = tag;
  }

  if (trailing) {
    if (PAUSE_RE.test(trailing)) out.pausedDate ??= trailing;
    else if (UPFRONT_RE.test(trailing)) out.isUpfrontOrDec = true;
    else if (out.cancellationDate == null && DATE_RE.test(trailing)) out.cancellationDate = trailing;
  }

  return out;
}

/** Name with every tag removed, for matching roster ↔ app names. "Ami Rensen (26 Wk) 25 Jan" → "Ami Rensen". */
export function stripRosterTags(raw?: string | null): string {
  return (raw ?? "")
    .replace(/\s*\(.*$/, "")                          // first "(" onwards: all brackets + trailing text
    .replace(/\s*UPFRONT.*$/i, "")
    .replace(/\s*DEC\s*OFFER.*$/i, "")
    .replace(/\s*PAUSE.*$/i, "")
    .replace(/\s*[-–—]\s*\d{1,2}[\s/.-]+\w+.*$/, "")
    .trim();
}
