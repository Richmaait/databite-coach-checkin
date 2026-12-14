/**
 * Client name matching for the Claude connector.
 *
 * Pure functions, no database or network. Given the name Claude was asked to
 * mark and one coach's roster for a week, decide which roster client is meant.
 *
 * The rule is deliberately strict: a check-in is only ever marked when exactly
 * one roster client matches the full name. A first name on its own, or a name
 * that fits more than one client, never marks anything. The caller gets the
 * candidates back instead.
 */

import { stripRosterTags } from "../../shared/rosterTags";

/** One client on a coach's roster for a week. */
export type RosterEntry = {
  /** Exact roster name: the key the app stores check-ins under. May keep tags, e.g. "Ami Rensen (26 Wk) 25 Jan". */
  rosterName: string;
  /** Days this client appears on for the week, in week order. */
  days: string[];
};

export type Candidate = {
  rosterName: string;
  displayName: string;
  days: string[];
};

export type MatchResult =
  | { kind: "match"; rosterName: string; displayName: string; days: string[] }
  | { kind: "ambiguous"; candidates: Candidate[] }
  | { kind: "not_found"; candidates: Candidate[] };

const MAX_CANDIDATES = 10;

/** Cleaned display name: the roster name with every roster marker removed. */
export function displayNameFor(rosterName: string): string {
  return stripRosterTags(rosterName).replace(/\s+/g, " ").trim();
}

/** Lower-case, trimmed, inner whitespace collapsed. */
function fold(name: string): string {
  return name.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
}

function tokens(name: string): string[] {
  return fold(name).split(" ").filter(Boolean);
}

function toCandidate(entry: RosterEntry): Candidate {
  return { rosterName: entry.rosterName, displayName: displayNameFor(entry.rosterName), days: entry.days };
}

function byName(a: Candidate, b: Candidate): number {
  return a.rosterName.localeCompare(b.rosterName);
}

/**
 * Match a requested client name against a coach's roster.
 *
 * 1. The exact roster name wins outright.
 * 2. Exact match on the cleaned name (roster markers removed from both sides).
 * 3. The same comparison ignoring case and extra whitespace.
 * 4. Otherwise nothing matches. Roster clients whose name contains every word
 *    of the request are returned as candidates: two or more is "ambiguous",
 *    one or none is "not_found".
 *
 * Steps 2 and 3 return "ambiguous" when more than one roster client fits.
 */
export function matchClientName(query: string, roster: RosterEntry[]): MatchResult {
  const q = (query ?? "").trim();
  if (!q) return { kind: "not_found", candidates: [] };

  const asMatch = (entry: RosterEntry): MatchResult => ({ kind: "match", ...toCandidate(entry) });
  const asAmbiguous = (entries: RosterEntry[]): MatchResult => ({
    kind: "ambiguous",
    candidates: entries.map(toCandidate).sort(byName).slice(0, MAX_CANDIDATES),
  });

  // 1. Exact roster name (what list_due_checkins hands back as rosterName).
  const exactKey = roster.filter(e => e.rosterName === q);
  if (exactKey.length === 1) return asMatch(exactKey[0]);

  // 2. Exact on the cleaned name.
  const cleanedQuery = stripRosterTags(q);
  if (cleanedQuery) {
    const exactClean = roster.filter(e => stripRosterTags(e.rosterName) === cleanedQuery);
    if (exactClean.length === 1) return asMatch(exactClean[0]);
    if (exactClean.length > 1) return asAmbiguous(exactClean);
  }

  // 3. Ignoring case and extra whitespace.
  const foldedQuery = fold(cleanedQuery || q);
  const foldedMatches = roster.filter(e => fold(displayNameFor(e.rosterName)) === foldedQuery);
  if (foldedMatches.length === 1) return asMatch(foldedMatches[0]);
  if (foldedMatches.length > 1) return asAmbiguous(foldedMatches);

  // 4. No match. Offer candidates, never mark.
  const queryTokens = tokens(cleanedQuery || q);
  const partial = queryTokens.length === 0
    ? []
    : roster.filter(e => {
        const nameTokens = new Set(tokens(displayNameFor(e.rosterName)));
        return queryTokens.every(t => nameTokens.has(t));
      });
  if (partial.length >= 2) return asAmbiguous(partial);
  if (partial.length === 1) return { kind: "not_found", candidates: [toCandidate(partial[0])] };

  // Nothing contains the whole request. Suggest clients sharing any word.
  const loose = roster.filter(e => {
    const nameTokens = new Set(tokens(displayNameFor(e.rosterName)));
    return queryTokens.some(t => nameTokens.has(t));
  });
  return { kind: "not_found", candidates: loose.map(toCandidate).sort(byName).slice(0, MAX_CANDIDATES) };
}
