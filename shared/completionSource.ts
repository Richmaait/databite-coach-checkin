/**
 * How a completed check-in was marked. Stored in client_check_ins.completedVia:
 *
 *   'claude' -> "auto":   the Claude connector marked it right after the
 *                         feedback email was sent. Only the connector's server
 *                         code writes this value. Nothing in the app can set it.
 *   'live'   -> "live":   a coach marked it as a live call check-in.
 *   NULL     -> "manual": someone ticked it off by hand in the app.
 *
 * Anything unrecognised counts as manual, so a bad value can never inflate the
 * automatic or live counts.
 */

export const VIA_AUTO = "claude";
export const VIA_LIVE = "live";

export type CompletionSource = "auto" | "live" | "manual";

export function classifyCompletion(completedVia: string | null | undefined): CompletionSource {
  if (completedVia === VIA_AUTO) return "auto";
  if (completedVia === VIA_LIVE) return "live";
  return "manual";
}

/** Keep only the values the app understands; everything else reads as manual (null). */
export function normaliseVia(completedVia: unknown): typeof VIA_AUTO | typeof VIA_LIVE | null {
  if (completedVia === VIA_AUTO) return VIA_AUTO;
  if (completedVia === VIA_LIVE) return VIA_LIVE;
  return null;
}

export type SourceCounts = { auto: number; live: number; manual: number };

/** Count completed check-ins by how they were marked. Rows not completed are ignored. */
export function countCompletionSources(
  rows: Iterable<{ completed: boolean; completedVia: string | null | undefined }>,
): SourceCounts {
  const counts: SourceCounts = { auto: 0, live: 0, manual: 0 };
  for (const row of rows) {
    if (!row.completed) continue;
    counts[classifyCompletion(row.completedVia)]++;
  }
  return counts;
}

export type LiveChange =
  | { allowed: true; completedVia: typeof VIA_LIVE | null }
  | { allowed: false; reason: "not_completed" | "automatic" };

/**
 * Decide whether a check-in may be switched between "live call" and "manual".
 * An automatic mark is locked: it can never be relabelled from the app.
 */
export function decideLiveChange(
  current: { completed: boolean; completedVia: string | null | undefined },
  live: boolean,
): LiveChange {
  if (!current.completed) return { allowed: false, reason: "not_completed" };
  if (classifyCompletion(current.completedVia) === "auto") return { allowed: false, reason: "automatic" };
  return { allowed: true, completedVia: live ? VIA_LIVE : null };
}

/** Only an admin may undo an automatic mark from the app. */
export function canUndoInApp(completedVia: string | null | undefined, isAdmin: boolean): boolean {
  return isAdmin || classifyCompletion(completedVia) !== "auto";
}
