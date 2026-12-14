import { useState, useMemo, useEffect } from "react";
import { parseRosterTags } from "@shared/rosterTags";
import { classifyCompletion, countCompletionSources, canUndoInApp } from "@shared/completionSource";
import { trpc } from "@/lib/trpc";
import { useAuth } from "@/_core/hooks/useAuth";
import DashboardLayout from "@/components/DashboardLayout";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogDescription,
} from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { AlertTriangle } from "lucide-react";
import { toast } from "sonner";

// ─── Constants ─────────────────────────────────────────────────────────────────

const DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday"] as const;
type DayKey = (typeof DAYS)[number];

const DAY_LABELS: Record<DayKey, string> = {
  monday: "Mon",
  tuesday: "Tue",
  wednesday: "Wed",
  thursday: "Thu",
  friday: "Fri",
};

const DAY_ACCENT_COLORS: Record<DayKey, string> = {
  monday: "#8b5cf6",    // violet
  tuesday: "#0ea5e9",   // sky
  wednesday: "#14b8a6",  // teal
  thursday: "#f472b6",   // rose
  friday: "#a855f7",     // purple
};

const DAY_GRADIENT_PILLS: Record<DayKey, string> = {
  monday: "from-violet-400 to-fuchsia-400",
  tuesday: "from-sky-400 to-cyan-400",
  wednesday: "from-teal-400 to-emerald-400",
  thursday: "from-rose-400 to-pink-300",
  friday: "from-purple-400 to-pink-400",
};

const DAY_COLORS: Record<string, { subActive: string; doneBg: string }> = {
  monday: { subActive: "text-violet-400 drop-shadow-[0_0_6px_rgba(139,92,246,0.6)]", doneBg: "rgba(139,92,246,0.06)" },
  tuesday: { subActive: "text-sky-400 drop-shadow-[0_0_6px_rgba(14,165,233,0.6)]", doneBg: "rgba(14,165,233,0.06)" },
  wednesday: { subActive: "text-emerald-400 drop-shadow-[0_0_6px_rgba(52,211,153,0.6)]", doneBg: "rgba(20,184,166,0.06)" },
  thursday: { subActive: "text-rose-400 drop-shadow-[0_0_6px_rgba(244,114,182,0.6)]", doneBg: "rgba(244,114,182,0.06)" },
  friday: { subActive: "text-pink-400 drop-shadow-[0_0_6px_rgba(244,114,182,0.6)]", doneBg: "rgba(168,85,247,0.06)" },
};

// ─── Helpers ───────────────────────────────────────────────────────────────────

/** Returns YYYY-MM-DD of the Monday for any given date string (YYYY-MM-DD). */
function getMonday(dateStr?: string): string {
  // Use Melbourne timezone for "today" to avoid UTC date mismatch
  const d = dateStr
    ? new Date(dateStr + "T00:00:00")
    : new Date(new Date().toLocaleString("en-US", { timeZone: "Australia/Melbourne" }));
  const day = d.getDay(); // 0=Sun, 1=Mon, ...
  const diff = d.getDate() - day + (day === 0 ? -6 : 1);
  d.setDate(diff);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Add days to a YYYY-MM-DD string, returns YYYY-MM-DD. */
function addDays(dateStr: string, days: number): string {
  const d = new Date(dateStr + "T00:00:00");
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Get the day-of-week index (0=Mon, 4=Fri) for a DayKey. */
function dayIndex(day: DayKey): number {
  return DAYS.indexOf(day);
}

/** Check if a client is overdue (past midday Melbourne time for that day). */
function isClientOverdue(
  weekStart: string,
  day: DayKey,
  isDone: boolean,
): boolean {
  if (isDone) return false;
  const dateStr = addDays(weekStart, dayIndex(day));
  // Client turns red only after midnight Melbourne time on their allocated day
  const melbNow = new Date(new Date().toLocaleString("en-US", { timeZone: "Australia/Melbourne" }));
  const melbDateStr = `${melbNow.getFullYear()}-${String(melbNow.getMonth() + 1).padStart(2, "0")}-${String(melbNow.getDate()).padStart(2, "0")}`;
  // Only overdue if the day has fully passed (it's now the next day or later)
  return melbDateStr > dateStr;
}

/** Get the date label for a day column (e.g. "25/03"). */
function getDayDateLabel(weekStart: string, day: DayKey): string {
  const dateStr = addDays(weekStart, dayIndex(day));
  const [, m, d] = dateStr.split("-");
  return `${d}/${m}`;
}

/** Get short date label like "23 Mar" for a given day. */
function getDayShortLabel(weekStart: string, day: DayKey): string {
  const dateStr = addDays(weekStart, dayIndex(day));
  const d = new Date(dateStr + "T00:00:00");
  const months = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  return `${d.getDate()} ${months[d.getMonth()]}`;
}

/** Format a date label like "Mon, 23 Mar" for a given day. */
function getDayFullLabel(weekStart: string, day: DayKey): string {
  const dateStr = addDays(weekStart, dayIndex(day));
  const d = new Date(dateStr + "T00:00:00");
  const months = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  return `${DAY_LABELS[day]}, ${d.getDate()} ${months[d.getMonth()]}`;
}

/** Full day name e.g. "Monday" */
const DAY_FULL_NAMES: Record<DayKey, string> = {
  monday: "Monday",
  tuesday: "Tuesday",
  wednesday: "Wednesday",
  thursday: "Thursday",
  friday: "Friday",
};

/** Format week range like "23 Mar - 29 Mar 2026" from a Monday YYYY-MM-DD. */
function formatWeekRange(weekStart: string): string {
  const months = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  const mon = new Date(weekStart + "T00:00:00");
  const fri = new Date(weekStart + "T00:00:00");
  fri.setDate(fri.getDate() + 4);
  const monLabel = `${mon.getDate()} ${months[mon.getMonth()]}`;
  const friLabel = `${fri.getDate()} ${months[fri.getMonth()]} ${fri.getFullYear()}`;
  return `${monLabel} \u2013 ${friLabel}`;
}

// ─── Component ─────────────────────────────────────────────────────────────────

export default function ClientCheckins() {
  const { user } = useAuth();
  const utils = trpc.useUtils();
  const isAdmin = user?.role === "admin";
  const isRich = user?.email?.toLowerCase() === "rich@databite.com.au";

  // ── Week navigation ────────────────────────────────────────────────────────
  const [weekStart, setWeekStart] = useState(() => getMonday());

  const goToPrevWeek = () => setWeekStart((w) => addDays(w, -7));
  const goToNextWeek = () => setWeekStart((w) => addDays(w, 7));
  const goToCurrentWeek = () => setWeekStart(getMonday());

  // ── Coach selection ────────────────────────────────────────────────────────
  const { data: coaches } = trpc.coaches.list.useQuery();
  const { data: myCoach } = trpc.coaches.myCoach.useQuery(undefined, {
    enabled: !!user,
  });

  const [selectedCoachId, setSelectedCoachId] = useState<number | null>(null);

  // Default: always default to your own coach if you have one, otherwise first coach
  useEffect(() => {
    if (selectedCoachId) return;
    if (myCoach) {
      setSelectedCoachId(myCoach.id);
    } else if (coaches && coaches.length > 0) {
      setSelectedCoachId(coaches[0].id);
    }
  }, [coaches, myCoach, selectedCoachId]);

  const effectiveCoachId = isAdmin ? selectedCoachId : (myCoach?.id ?? null);
  const effectiveCoachName = useMemo(() => {
    if (!effectiveCoachId || !coaches) return null;
    return coaches.find((c) => c.id === effectiveCoachId)?.name ?? null;
  }, [effectiveCoachId, coaches]);

  // ── Can the current user edit this roster? ─────────────────────────────────
  const canEdit = useMemo(() => {
    if (!user) return false;
    if (isAdmin) return true;
    if (myCoach && effectiveCoachId === myCoach.id) return true;
    return false;
  }, [user, isAdmin, myCoach, effectiveCoachId]);

  // ── Data queries ───────────────────────────────────────────────────────────

  // Roster for the selected coach
  const { data: roster, refetch: refetchRoster } = trpc.performance.rosterForCoach.useQuery(
    { coachName: effectiveCoachName!, weekStart },
    { enabled: !!effectiveCoachName, staleTime: 5 * 60 * 1000 },
  );

  // Aggregate weekly stats (for header counters)
  const { data: weeklyStats } =
    trpc.clientCheckins.getRosterWeeklyStats.useQuery(
      { coachId: effectiveCoachId!, weekStart },
      { enabled: !!effectiveCoachId },
    );

  // All disengaged clients (for disengagement tab)
  const { data: allDisengaged } =
    trpc.clientCheckins.getAllDisengagedClients.useQuery(undefined, {
      staleTime: 5 * 60 * 1000,
    });

  // Upfront/DEC OFFER renewal alerts (server-parsed from roster names)
  const { data: upfrontAlerts } = trpc.clientCheckins.getUpfrontAlertsAll.useQuery(undefined, {
    staleTime: 5 * 60 * 1000,
  });

  // Missed streaks for red highlighting
  const { data: allMissedStreaks } =
    trpc.clientCheckins.getAllMissedStreaks.useQuery(undefined, {
      staleTime: 5 * 60 * 1000,
    });

  // Paused clients
  // Pending excuses (admin only — for approval)
  const { data: pendingExcuses, refetch: refetchPendingExcuses } =
    trpc.clientCheckins.getPendingExcuses.useQuery(undefined, {
      enabled: isAdmin,
      staleTime: 30 * 1000,
    });
  const reviewExcuseMutation = trpc.clientCheckins.reviewExcuse.useMutation({
    onSuccess: () => {
      refetchPendingExcuses();
      utils.clientCheckins.getExcusesForWeek.invalidate();
      utils.clientCheckins.getRosterWeeklyStats.invalidate();
      toast.success("Excuse reviewed");
    },
    onError: (e) => toast.error(e.message),
  });

  const { data: pausedClientNames, refetch: refetchPaused } =
    trpc.clientCheckins.getActivePauses.useQuery(
      { coachId: effectiveCoachId! },
      { enabled: !!effectiveCoachId },
    );
  const pausedSet = useMemo(() => new Set(pausedClientNames ?? []), [pausedClientNames]);

  // Pause/resume mutations
  const pauseClientMutation = trpc.clientCheckins.pauseClient.useMutation({
    onSuccess: (_data, variables) => {
      refetchPaused();
      toast.success(`Paused ${variables.clientName}`);
    },
    onError: (e) => toast.error(e.message),
  });
  const resumeClientMutation = trpc.clientCheckins.resumeClient.useMutation({
    onSuccess: (_data, variables) => {
      refetchPaused();
      toast.success(`Resumed ${variables.clientName}`);
    },
    onError: (e) => toast.error(e.message),
  });

  // Renewal alerts from server (parsed from Google Sheets roster names)
  const renewalAlerts = useMemo(() => {
    if (!upfrontAlerts || !effectiveCoachId) return [];
    const monthNames = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
    return upfrontAlerts
      .filter((a) => a.coachId === effectiveCoachId)
      .map((a) => {
        const d = new Date(a.endDate + "T00:00:00");
        const dateLabel = `${d.getDate()} ${monthNames[d.getMonth()]} ${d.getFullYear()}`;
        const displayName = a.clientName.replace(/\s*(UPFRONT|DEC\s*OFFER)\s*[-–—]?\s*\d{1,2}[\s/.-]+\w+[\s/.-]*\d{0,4}/gi, "").replace(/\s*\(.*\)\s*$/, "").trim();
        return { name: displayName, coach: a.coachName, day: a.dayOfWeek, offerType: a.offerType, daysLeft: a.daysLeft, dateLabel };
      });
  }, [upfrontAlerts, effectiveCoachId]);

  // Clients missing 2+ consecutive weeks (for the section below the roster)
  const clientsMissing2Plus = useMemo(() => {
    if (!allMissedStreaks || !effectiveCoachId) return [];
    return allMissedStreaks
      .filter((s) => s.coachId === effectiveCoachId && s.consecutiveMissed >= 2)
      .sort((a, b) => b.consecutiveMissed - a.consecutiveMissed);
  }, [allMissedStreaks, effectiveCoachId]);

  // Count of disengaging clients for this coach
  const disengagingCount = useMemo(() => {
    if (!allDisengaged || !effectiveCoachName) return 0;
    return allDisengaged.filter((d) => d.coachName === effectiveCoachName).length;
  }, [allDisengaged, effectiveCoachName]);

  // ── Build client-level sets from data ──────────────────────────────────────

  // We track completed/submitted/excused per `clientName|day` using the
  // aggregate stats + local mutation state. The weeklyStats query returns
  // per-coach aggregates; we use per-client detail from the mutations
  // and local optimistic state.

  // Local state sets (populated from mutations and initial data)
  const [localCompleted, setLocalCompleted] = useState<Set<string>>(new Set());
  const [localSubmitted, setLocalSubmitted] = useState<Set<string>>(new Set());
  // How each completed check-in was marked: "claude" (automatic, when the email
  // was sent), "live" (live call). No entry means a manual mark.
  const [localSource, setLocalSource] = useState<Map<string, "claude" | "live">>(new Map());
  const [localExcused, setLocalExcused] = useState<
    Map<string, { reason: string }>
  >(new Map());

  // Load existing completion data from the database
  const { data: weekStatuses } = trpc.clientCheckins.getWeekStatusAll.useQuery(
    { weekStart },
    { enabled: !!weekStart, staleTime: 2 * 60 * 1000 },
  );

  // Load excuses for this week
  const { data: weekExcuses } = trpc.clientCheckins.getExcusesForWeek.useQuery(
    { weekStart, coachId: effectiveCoachId ?? undefined },
    { enabled: !!weekStart },
  );

  // Populate local state from API data when it loads or coach/week changes
  useEffect(() => {
    const completed = new Set<string>();
    const submitted = new Set<string>();
    const source = new Map<string, "claude" | "live">();
    const excused = new Map<string, { reason: string }>();

    // Build a list of all roster client names for fuzzy matching excuses
    const rosterNames: Array<{ name: string; day: string }> = [];
    if (roster) {
      for (const day of DAYS) {
        for (const name of ((roster as Record<string, string[]>)[day] ?? [])) {
          rosterNames.push({ name, day });
        }
      }
    }

    if (weekStatuses) {
      for (const s of weekStatuses) {
        if (effectiveCoachId && s.coachId !== effectiveCoachId) continue;
        const key = `${s.clientName}|${s.dayOfWeek}`;
        if (s.completedAt) {
          completed.add(key);
          if (s.completedVia) source.set(key, s.completedVia);
        }
        if (s.clientSubmitted) submitted.add(key);
      }
    }

    if (weekExcuses) {
      for (const e of weekExcuses) {
        if (effectiveCoachId && e.coachId !== effectiveCoachId) continue;
        if (e.status === "approved") {
          // Match excuse clientName to roster name — excuse may have extra text like "(7 Apr)"
          const excuseName = e.clientName;
          const dayMatch = rosterNames.find(
            (r) => r.day === e.dayOfWeek && (r.name === excuseName || excuseName.startsWith(r.name) || r.name.startsWith(excuseName)),
          );
          const resolvedName = dayMatch ? dayMatch.name : excuseName;
          excused.set(`${resolvedName}|${e.dayOfWeek}`, { reason: e.reason || "" });
        }
      }
    }

    setLocalCompleted(completed);
    setLocalSubmitted(submitted);
    setLocalSource(source);
    setLocalExcused(excused);
  }, [weekStatuses, weekExcuses, effectiveCoachId, weekStart, roster]);

  // Missed streaks set for this coach
  const missedSet = useMemo(() => {
    const s = new Set<string>();
    if (!allMissedStreaks || !effectiveCoachId) return s;
    for (const streak of allMissedStreaks) {
      if (streak.coachId === effectiveCoachId) {
        s.add(`${streak.clientName}|${streak.dayOfWeek}`);
      }
    }
    return s;
  }, [allMissedStreaks, effectiveCoachId]);

  // Approved excuses for this coach from the local state
  const approvedExcuseMap = localExcused;
  const completedSet = localCompleted;

  // Per-day completed/total counts for day column headers
  // Cancellation stats from rawNameMap
  const cancellationStats = useMemo(() => {
    if (!roster) return { count: 0, total: 0, pct: 0 };
    const rawMap = (roster as any)?.rawNameMap as Record<string, string> | undefined;
    if (!rawMap) return { count: 0, total: 0, pct: 0 };
    let total = 0;
    let cancelled = 0;
    for (const day of DAYS) {
      const clients = (roster as Record<string, string[]>)[day] ?? [];
      for (const name of clients) {
        total++;
        const raw = rawMap[name];
        if (raw) {
          const match = raw.match(/\(([^)]+)\)/);
          const tag = match?.[1]?.trim();
          if (tag && !/UPFRONT|DEC.OFFER/i.test(tag) && !/paus/i.test(tag) && !/\d+\s*wk\b/i.test(tag) && /\d/.test(tag)) {
            cancelled++;
          }
        }
      }
    }
    // Deduplicate — clients appear once per day but we want unique count
    const uniqueClients = new Set<string>();
    const uniqueCancelled = new Set<string>();
    for (const day of DAYS) {
      for (const name of ((roster as Record<string, string[]>)[day] ?? [])) {
        uniqueClients.add(name);
        const raw = rawMap[name];
        if (raw) {
          const match = raw.match(/\(([^)]+)\)/);
          const tag = match?.[1]?.trim();
          if (tag && !/UPFRONT|DEC.OFFER/i.test(tag) && !/paus/i.test(tag) && !/\d+\s*wk\b/i.test(tag) && /\d/.test(tag)) {
            uniqueCancelled.add(name);
          }
        }
      }
    }
    const uTotal = uniqueClients.size;
    const uCancelled = uniqueCancelled.size;
    return { count: uCancelled, total: uTotal, pct: uTotal > 0 ? Math.round((uCancelled / uTotal) * 1000) / 10 : 0 };
  }, [roster]);

  const dayStats = useMemo(() => {
    const stats: Record<DayKey, { completed: number; submitted: number; total: number; excused: number; paused: number; effective: number }> = {
      monday: { completed: 0, submitted: 0, total: 0, excused: 0, paused: 0, effective: 0 },
      tuesday: { completed: 0, submitted: 0, total: 0, excused: 0, paused: 0, effective: 0 },
      wednesday: { completed: 0, submitted: 0, total: 0, excused: 0, paused: 0, effective: 0 },
      thursday: { completed: 0, submitted: 0, total: 0, excused: 0, paused: 0, effective: 0 },
      friday: { completed: 0, submitted: 0, total: 0, excused: 0, paused: 0, effective: 0 },
    };
    if (!roster) return stats;
    for (const day of DAYS) {
      const clients = (roster as Record<string, string[]>)[day] ?? [];
      stats[day].total = clients.length;
      for (const clientName of clients) {
        if (localCompleted.has(`${clientName}|${day}`)) {
          stats[day].completed++;
        }
        if (localSubmitted.has(`${clientName}|${day}`)) {
          stats[day].submitted++;
        }
        if (localExcused.has(`${clientName}|${day}`)) {
          stats[day].excused++;
        }
        if (pausedSet.has(clientName)) {
          stats[day].paused++;
        }
      }
      stats[day].effective = Math.max(stats[day].total - stats[day].excused - stats[day].paused, 0);
    }
    return stats;
  }, [roster, localCompleted, localSubmitted, localExcused, pausedSet]);
  const clientSubmittedSet = localSubmitted;

  // Stats from weeklyStats (for header)
  const coachStats = useMemo(() => {
    if (!weeklyStats || !effectiveCoachId) return null;
    return (weeklyStats as Array<{ coachId: number; completed: number; clientSubmitted: number; scheduled: number; excused: number; pct: number }>)
      .find((s) => s.coachId === effectiveCoachId) ?? null;
  }, [weeklyStats, effectiveCoachId]);

  // How this roster's completed check-ins were marked this week:
  // automatically (email sent through Claude), as a live call, or by hand.
  const sourceCounts = useMemo(() => {
    const rows: Array<{ completed: boolean; completedVia: string | undefined }> = [];
    if (roster) {
      for (const day of DAYS) {
        for (const name of (roster[day] ?? [])) {
          const key = `${name}|${day}`;
          rows.push({ completed: localCompleted.has(key), completedVia: localSource.get(key) });
        }
      }
    }
    return countCompletionSources(rows);
  }, [roster, localCompleted, localSource]);

  // The check-ins behind the "Manual override" count: who, which day, and who ticked it off.
  const [manualListOpen, setManualListOpen] = useState(false);
  const manualList = useMemo(() => {
    const details = new Map<string, { completedAt: Date | string | null; completedByName: string | null }>();
    for (const s of weekStatuses ?? []) {
      if (effectiveCoachId && s.coachId !== effectiveCoachId) continue;
      details.set(`${s.clientName}|${s.dayOfWeek}`, { completedAt: s.completedAt, completedByName: s.completedByName });
    }
    const out: Array<{ clientName: string; day: DayKey; completedAt: Date | string | null; completedByName: string | null }> = [];
    if (!roster) return out;
    for (const day of DAYS) {
      for (const name of (roster[day] ?? [])) {
        const key = `${name}|${day}`;
        if (!localCompleted.has(key)) continue;
        if (classifyCompletion(localSource.get(key)) !== "manual") continue;
        const d = details.get(key);
        out.push({
          clientName: name.replace(/\s*(UPFRONT|DEC\s*OFFER)\s*[-–—]\s*\d{1,2}[\s/.-]+\w+[\s/.-]*\d{0,4}/gi, "").trim(),
          day,
          completedAt: d?.completedAt ?? null,
          completedByName: d?.completedByName ?? null,
        });
      }
    }
    return out;
  }, [roster, weekStatuses, effectiveCoachId, localCompleted, localSource]);

  function openManualList() {
    // Reload from the server so the names and times shown are current.
    utils.clientCheckins.getWeekStatusAll.invalidate();
    setManualListOpen(true);
  }

  // ── Mutations ──────────────────────────────────────────────────────────────

  const markCompleteMutation = trpc.clientCheckins.markComplete.useMutation({
    onSuccess: (_data, variables) => {
      const key = `${variables.clientName}|${variables.dayOfWeek}`;
      setLocalCompleted((prev) => new Set(prev).add(key));
      setLocalSource((prev) => {
        const next = new Map(prev);
        if (variables.live) next.set(key, "live");
        else next.delete(key);
        return next;
      });
      utils.clientCheckins.getRosterWeeklyStats.invalidate();
      toast.success(
        variables.live
          ? `Marked ${variables.clientName} as a live call check-in`
          : `Marked ${variables.clientName} as completed`,
      );
    },
    onError: (e) => toast.error(e.message),
  });

  const setLiveMutation = trpc.clientCheckins.setLive.useMutation({
    onSuccess: (data, variables) => {
      const key = `${variables.clientName}|${variables.dayOfWeek}`;
      setLocalSource((prev) => {
        const next = new Map(prev);
        if (data.completedVia === "live") next.set(key, "live");
        else next.delete(key);
        return next;
      });
      toast.success(
        data.completedVia === "live"
          ? `${variables.clientName} marked as a live call`
          : `${variables.clientName} is no longer marked as a live call`,
      );
    },
    onError: (e) => {
      // Most likely Claude marked it in the meantime — reload what the server has.
      utils.clientCheckins.getWeekStatusAll.invalidate();
      toast.error(e.message);
    },
  });

  const [bulkCompleteDialog, setBulkCompleteDialog] = useState(false);
  const [bulkCompleting, setBulkCompleting] = useState(false);

  // Submitted-but-not-completed pairs on the currently viewed roster (excused skipped).
  const submittedPending = useMemo(() => {
    const out: Array<{ clientName: string; day: DayKey }> = [];
    if (!roster) return out;
    for (const day of DAYS) {
      for (const name of (roster[day] ?? [])) {
        const key = `${name}|${day}`;
        if (!localSubmitted.has(key)) continue;
        if (localCompleted.has(key)) continue;
        if (localExcused.has(key)) continue;
        out.push({ clientName: name, day });
      }
    }
    return out;
  }, [roster, localSubmitted, localCompleted, localExcused]);

  async function handleBulkMarkSubmittedComplete() {
    if (!effectiveCoachId || !effectiveCoachName) return;
    if (submittedPending.length === 0) {
      setBulkCompleteDialog(false);
      return;
    }
    setBulkCompleting(true);
    let ok = 0;
    let fail = 0;
    for (const { clientName, day } of submittedPending) {
      try {
        await markCompleteMutation.mutateAsync({
          coachId: effectiveCoachId,
          coachName: effectiveCoachName,
          clientName,
          dayOfWeek: day,
          weekStart,
        });
        ok++;
      } catch {
        fail++;
      }
    }
    setBulkCompleting(false);
    setBulkCompleteDialog(false);
    if (fail === 0) {
      toast.success(`Marked ${ok} submitted check-in${ok === 1 ? "" : "s"} complete`);
    } else {
      toast.error(`Marked ${ok} complete, ${fail} failed`);
    }
  }

  const moveClientDayMutation = trpc.performance.moveClientDay.useMutation({
    onSuccess: (_data, variables) => {
      refetchRoster();
      utils.clientCheckins.getWeekStatusAll.invalidate();
      utils.clientCheckins.getRosterWeeklyStats.invalidate();
      toast.success(`Moved ${variables.clientName} to ${variables.newDay.charAt(0).toUpperCase() + variables.newDay.slice(1)}`);
    },
    onError: (e) => toast.error(e.message),
  });

  const [moveMenuFor, setMoveMenuFor] = useState<{ clientName: string; currentDay: string } | null>(null);

  const undoCompleteMutation = trpc.clientCheckins.undoComplete.useMutation({
    onSuccess: (_data, variables) => {
      const key = `${variables.clientName}|${variables.dayOfWeek}`;
      setLocalCompleted((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
      setLocalSource((prev) => {
        const next = new Map(prev);
        next.delete(key);
        return next;
      });
      utils.clientCheckins.getRosterWeeklyStats.invalidate();
      toast.success(`Undid completion for ${variables.clientName}`);
    },
    onError: (e) => {
      utils.clientCheckins.getWeekStatusAll.invalidate();
      toast.error(e.message);
    },
  });

  const toggleClientSubmittedMutation =
    trpc.clientCheckins.toggleClientSubmitted.useMutation({
      onSuccess: (data, variables) => {
        const key = `${variables.clientName}|${variables.dayOfWeek}`;
        setLocalSubmitted((prev) => {
          const next = new Set(prev);
          if (data.clientSubmitted) {
            next.add(key);
          } else {
            next.delete(key);
          }
          return next;
        });
        utils.clientCheckins.getRosterWeeklyStats.invalidate();
      },
      onError: (e) => toast.error(e.message),
    });

  const submitExcuseMutation = trpc.clientCheckins.submitExcuse.useMutation({
    onSuccess: (_data, variables) => {
      const key = `${variables.clientName}|${variables.dayOfWeek}`;
      setLocalExcused((prev) => {
        const next = new Map(prev);
        next.set(key, { reason: variables.reason });
        return next;
      });
      utils.clientCheckins.getRosterWeeklyStats.invalidate();
      toast.success(`Excuse submitted for ${variables.clientName}`);
      setExcuseDialog(null);
    },
    onError: (e) => toast.error(e.message),
  });

  const syncTypeformMutation = trpc.clientCheckins.syncTypeform.useMutation({
    onSuccess: () => {
      utils.clientCheckins.getRosterWeeklyStats.invalidate();
      utils.clientCheckins.getWeekStatusAll.invalidate();
    },
    onError: () => {},
  });

  // Auto-sync Typeform on page load
  useEffect(() => {
    syncTypeformMutation.mutate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Dialog state ───────────────────────────────────────────────────────────
  const [confirmDialog, setConfirmDialog] = useState<{
    clientName: string;
    day: DayKey;
  } | null>(null);
  const [undoPending, setUndoPending] = useState<{
    clientName: string;
    day: DayKey;
  } | null>(null);
  const [excuseDialog, setExcuseDialog] = useState<{
    clientName: string;
    day: DayKey;
  } | null>(null);
  const [excuseReason, setExcuseReason] = useState("");
  const [excuseSearch, setExcuseSearch] = useState("");
  const [pauseSearch, setPauseSearch] = useState("");
  const [activeTab, setActiveTab] = useState<"roster" | "disengagement">("roster");
  const [excuseSelectedClient, setExcuseSelectedClient] = useState<string | null>(null);
  const [excuseSelectedDay, setExcuseSelectedDay] = useState<DayKey | null>(null);

  // Build flat list of all clients in current roster for excuse search
  const allRosterClients = useMemo(() => {
    if (!roster) return [];
    const clients: Array<{ name: string; day: DayKey }> = [];
    for (const day of DAYS) {
      for (const name of ((roster as Record<string, string[]>)[day] ?? [])) {
        clients.push({ name, day });
      }
    }
    return clients;
  }, [roster]);

  const excuseSearchResults = useMemo(() => {
    if (!excuseSearch.trim()) return [];
    const q = excuseSearch.toLowerCase();
    return allRosterClients.filter((c) => c.name.toLowerCase().includes(q)).slice(0, 8);
  }, [excuseSearch, allRosterClients]);

  // ── Handlers ───────────────────────────────────────────────────────────────

  function handleClientClick(clientName: string, day: DayKey) {
    setConfirmDialog({ clientName, day });
  }

  function handleConfirmComplete(live = false) {
    if (!confirmDialog || !effectiveCoachId || !effectiveCoachName) return;
    markCompleteMutation.mutate({
      coachId: effectiveCoachId,
      coachName: effectiveCoachName,
      clientName: confirmDialog.clientName,
      dayOfWeek: confirmDialog.day,
      weekStart,
      ...(live ? { live: true } : {}),
    });
    setConfirmDialog(null);
  }

  function handleSetLive(clientName: string, day: DayKey, live: boolean) {
    if (!effectiveCoachId) return;
    setLiveMutation.mutate({
      coachId: effectiveCoachId,
      clientName,
      dayOfWeek: day,
      weekStart,
      live,
    });
  }

  function handleConfirmUndo() {
    if (!undoPending || !effectiveCoachId) return;
    undoCompleteMutation.mutate({
      coachId: effectiveCoachId,
      clientName: undoPending.clientName,
      dayOfWeek: undoPending.day,
      weekStart,
    });
    setUndoPending(null);
  }

  function handleSubmitExcuse() {
    if (
      !excuseDialog ||
      !effectiveCoachId ||
      !effectiveCoachName ||
      !excuseReason.trim()
    )
      return;
    submitExcuseMutation.mutate({
      coachId: effectiveCoachId,
      coachName: effectiveCoachName,
      clientName: excuseDialog.clientName,
      dayOfWeek: excuseDialog.day,
      weekStart,
      reason: excuseReason.trim(),
    });
  }

  // ── Disengagement grouping — by coach, then by tier ───────────────────────
  const disengagedByCoach = useMemo(() => {
    if (!allDisengaged || !coaches) return [];
    type ExcusedEntry = { clientName: string; dayOfWeek: string; reason: string };
    const map = new Map<string, { coachName: string; critical: typeof allDisengaged; alert: typeof allDisengaged; warning: typeof allDisengaged; excused: ExcusedEntry[]; total: number }>();
    for (const d of allDisengaged) {
      if (!map.has(d.coachName)) {
        map.set(d.coachName, { coachName: d.coachName, critical: [], alert: [], warning: [], excused: [], total: 0 });
      }
      const group = map.get(d.coachName)!;
      group.total++;
      if (d.consecutiveMissedWeeks >= 3) group.critical.push(d);
      else if (d.consecutiveMissedWeeks === 2) group.alert.push(d);
      else if (d.consecutiveMissedWeeks === 1) group.warning.push(d);
    }
    // Add excused clients to their coach's group
    if (weekExcuses) {
      for (const e of weekExcuses as Array<{ coachId: number; coachName: string; clientName: string; dayOfWeek: string; reason: string; status: string }>) {
        if (e.status !== "approved") continue;
        const coachName = e.coachName;
        if (!map.has(coachName)) {
          map.set(coachName, { coachName, critical: [], alert: [], warning: [], excused: [], total: 0 });
        }
        map.get(coachName)!.excused.push({ clientName: e.clientName, dayOfWeek: e.dayOfWeek, reason: e.reason });
      }
    }
    return Array.from(map.values());
  }, [allDisengaged, coaches, weekExcuses]);

  // ── Render guard ───────────────────────────────────────────────────────────
  if (!user) return null;

  return (
    <DashboardLayout>
      <div className="relative z-10">

        {/* ── Header ──────────────────────────────────────────────────────── */}
        <div className="max-w-[1600px] mx-auto px-8 pt-20 pb-4">
          {/* Top row: Logo + title on left, coach + date selectors on right */}
          <div className="flex items-center justify-between mb-5">
            <div>
              <img src="/databite-wordmark.png" alt="Databite" className="h-10 brightness-0 invert opacity-80" />
              <h1 className="text-3xl font-bold text-white/50 tracking-tight mt-1" style={{ fontFamily: "'Comfortaa', cursive" }}>Client Check-Ins</h1>
            </div>

            {/* Coach selector + Date selector — top right */}
            <div className="flex items-center gap-3">
              {isAdmin && coaches && (
                <div className="glass rounded-xl px-3 py-1.5 flex items-center gap-2">
                  <div className="w-6 h-6 rounded-full bg-gradient-to-br from-violet-500 to-fuchsia-500 flex items-center justify-center text-[10px] font-bold">
                    {effectiveCoachName?.charAt(0) ?? "?"}
                  </div>
                  <select
                    className="bg-transparent text-white/80 text-sm font-medium appearance-none cursor-pointer pr-5 outline-none"
                    value={selectedCoachId?.toString() ?? ""}
                    onChange={(e) => setSelectedCoachId(parseInt(e.target.value))}
                  >
                    {coaches.map((c) => (
                      <option key={c.id} value={c.id.toString()} className="bg-zinc-900">{c.name}</option>
                    ))}
                  </select>
                  <svg className="w-3.5 h-3.5 text-white/30 -ml-4" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24"><path d="M19 9l-7 7-7-7"/></svg>
                </div>
              )}
              <div className="flex items-center gap-1.5">
                <button onClick={goToPrevWeek} className="glass rounded-xl px-3.5 py-2 text-base text-white/50 hover:text-white/80 hover:bg-white/10 transition-all">&larr;</button>
                <div className="glass rounded-xl px-4 py-2 flex items-center gap-2.5">
                  <svg className="w-4.5 h-4.5 text-violet-400/60" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/></svg>
                  <button
                    onClick={goToCurrentWeek}
                    className="text-base text-white/70 font-semibold hover:text-white/90 transition-colors"
                  >
                    {formatWeekRange(weekStart)}
                  </button>
                </div>
                <button onClick={goToNextWeek} className="glass rounded-xl px-3.5 py-2 text-base text-white/50 hover:text-white/80 hover:bg-white/10 transition-all">&rarr;</button>
              </div>
            </div>
          </div>

          {/* ── Stats Row — 25% bigger ────────────────────────────────────── */}
          {coachStats && (
            <div className="flex items-center gap-5 mt-6">
              <div className="glass rounded-2xl px-6 py-4 flex items-center gap-3.5">
                <div className="w-3 h-3 rounded-full bg-violet-400 glow-violet"></div>
                <div>
                  <div className="text-xs text-white/40 uppercase tracking-wider font-medium">Submitted</div>
                  <div className="text-2xl font-bold text-white/90 -mt-0.5">{coachStats.clientSubmitted}</div>
                </div>
              </div>
              <div className="glass rounded-2xl px-6 py-4 flex items-center gap-3.5">
                <div className="w-3 h-3 rounded-full bg-emerald-400 status-dot-green"></div>
                <div>
                  <div className="text-xs text-white/40 uppercase tracking-wider font-medium">Completed</div>
                  <div className="text-2xl font-bold text-white/90 -mt-0.5">{coachStats.completed}</div>
                </div>
              </div>
              <div className="glass rounded-2xl px-6 py-4 flex items-center gap-3.5">
                <div className="w-3 h-3 rounded-full bg-white/30"></div>
                <div>
                  <div className="text-xs text-white/40 uppercase tracking-wider font-medium">Remaining</div>
                  <div className="text-2xl font-bold text-white/90 -mt-0.5">{coachStats.scheduled - coachStats.completed}</div>
                </div>
              </div>
              <div className="glass rounded-2xl px-6 py-4 flex items-center gap-3.5">
                <div className="w-3 h-3 rounded-full bg-red-400 status-dot-red"></div>
                <div>
                  <div className="text-xs text-white/40 uppercase tracking-wider font-medium">Disengaging</div>
                  <div className="text-2xl font-bold text-white/90 -mt-0.5">{disengagingCount}</div>
                </div>
              </div>
              {coachStats.excused > 0 && (
                <div className="glass rounded-2xl px-6 py-4 flex items-center gap-3.5">
                  <div className="w-3 h-3 rounded-full bg-amber-400"></div>
                  <div>
                    <div className="text-xs text-white/40 uppercase tracking-wider font-medium">Excused</div>
                    <div className="text-2xl font-bold text-white/90 -mt-0.5">{coachStats.excused}</div>
                  </div>
                </div>
              )}
              {isRich && canEdit && (
                <button
                  onClick={() => setBulkCompleteDialog(true)}
                  disabled={submittedPending.length === 0 || bulkCompleting}
                  className="ml-auto glass rounded-2xl px-5 py-4 flex items-center gap-2.5 text-sm font-semibold text-white/80 hover:text-white hover:bg-white/10 transition-all disabled:opacity-40 disabled:cursor-not-allowed"
                  title="Manager: mark every client who submitted but hasn't been completed yet"
                >
                  <svg className="w-4 h-4 text-emerald-400" fill="none" stroke="currentColor" strokeWidth="2.5" viewBox="0 0 24 24"><path d="M5 13l4 4L19 7"/></svg>
                  Mark all submitted complete
                  {submittedPending.length > 0 && (
                    <span className="text-[11px] px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 font-bold">{submittedPending.length}</span>
                  )}
                </button>
              )}
            </div>
          )}

          {/* ── How completed check-ins were marked ────────────────────────── */}
          {coachStats && (
            <div className="flex flex-wrap items-center gap-5 mt-4">
              <div
                className="glass rounded-2xl px-6 py-4 flex items-center gap-3.5"
                title="Marked automatically when the check-in email was sent through Claude. This number can't be changed from the app."
              >
                <div className="w-3 h-3 rounded-full bg-violet-400 glow-violet"></div>
                <div>
                  <div className="text-xs text-white/40 uppercase tracking-wider font-medium flex items-center gap-1.5">
                    Auto (email sent)
                    <svg className="w-3 h-3 text-white/30" fill="none" stroke="currentColor" strokeWidth="2.5" viewBox="0 0 24 24" strokeLinecap="round" strokeLinejoin="round"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>
                  </div>
                  <div className="text-2xl font-bold text-white/90 -mt-0.5">{sourceCounts.auto}</div>
                </div>
              </div>
              <div
                className="glass rounded-2xl px-6 py-4 flex items-center gap-3.5"
                title="Check-ins a coach marked as done on a live call."
              >
                <div className="w-3 h-3 rounded-full bg-sky-400"></div>
                <div>
                  <div className="text-xs text-white/40 uppercase tracking-wider font-medium">Live calls</div>
                  <div className="text-2xl font-bold text-white/90 -mt-0.5">{sourceCounts.live}</div>
                </div>
              </div>
              <button
                type="button"
                onClick={openManualList}
                className="glass rounded-2xl px-6 py-4 flex items-center gap-3.5 text-left hover:bg-white/10 transition-all cursor-pointer"
                title="Ticked off by hand: no email was sent through Claude and it wasn't marked as a live call. Click to see who."
              >
                <div className="w-3 h-3 rounded-full bg-amber-400"></div>
                <div>
                  <div className="text-xs text-white/40 uppercase tracking-wider font-medium flex items-center gap-1.5">
                    Manual override
                    <svg className="w-3 h-3 text-white/40" fill="none" stroke="currentColor" strokeWidth="2.5" viewBox="0 0 24 24" strokeLinecap="round" strokeLinejoin="round"><path d="M9 6l6 6-6 6"/></svg>
                  </div>
                  <div className={`text-2xl font-bold -mt-0.5 ${sourceCounts.manual > 0 ? "text-amber-300" : "text-white/90"}`}>{sourceCounts.manual}</div>
                </div>
              </button>
            </div>
          )}
          {/* ── Tab Toggle — centered, wider ───────────────────────────── */}
          <div className="flex justify-center mt-6">
            <div className="flex items-center gap-1 glass rounded-xl p-1.5 w-full max-w-xl">
              <button
                onClick={() => setActiveTab("roster")}
                className={`flex-1 px-6 py-2.5 rounded-lg text-sm font-semibold transition-all text-center ${activeTab === "roster" ? "bg-white/10 text-white shadow-lg shadow-white/5" : "text-white/40 hover:text-white/70"}`}
              >
                Roster
              </button>
              <button
                onClick={() => setActiveTab("disengagement")}
                className={`flex-1 px-6 py-2.5 rounded-lg text-sm font-semibold transition-all flex items-center justify-center gap-2 ${activeTab === "disengagement" ? "bg-white/10 text-white shadow-lg shadow-white/5" : "text-white/40 hover:text-white/70"}`}
              >
                Disengagement Tracking
                {disengagingCount > 0 && (
                  <span className="text-[10px] px-2 py-0.5 rounded-full bg-red-500/20 text-red-400 font-bold">{disengagingCount}</span>
                )}
              </button>
            </div>
          </div>
        </div>

        {/* ── ROSTER TAB ─────────────────────────────────────────────────── */}
        {activeTab === "roster" && (<>
        <div className="max-w-[1600px] mx-auto px-8 mt-6">
          {!effectiveCoachId ? (
            <div className="glass rounded-2xl p-8 text-center text-white/50">
              Select a coach above to view their roster.
            </div>
          ) : !roster ? (
            <div className="glass rounded-2xl p-8 text-center text-white/50">
              Loading roster...
            </div>
          ) : (
            <div className="grid grid-cols-5 gap-5">
              {DAYS.map((day) => {
                const clients = (roster as Record<string, string[]>)[day] ?? [];
                const colours = DAY_COLORS[day];
                const stats = dayStats[day];

                return (
                  <div key={day} className="glass rounded-2xl p-5">
                    {/* Day header */}
                    <div className="flex items-center justify-between mb-5">
                      <div className="flex items-center gap-2.5">
                        <div className={`w-1.5 h-6 rounded-full bg-gradient-to-b ${DAY_GRADIENT_PILLS[day]}`}></div>
                        <div>
                          <span className="text-base font-bold text-white/90 block leading-tight">{DAY_FULL_NAMES[day]}</span>
                          <span className="text-xs text-white/40">{getDayShortLabel(weekStart, day)}</span>
                        </div>
                      </div>
                      <div className="text-right space-y-0.5">
                        <div className="flex items-center justify-end gap-1.5">
                          <span className="text-[10px] text-white/40 uppercase tracking-wide">Sub</span>
                          <span className="text-sm font-bold text-white/70">{stats.submitted}<span className="text-white/25">/{stats.effective}</span></span>
                        </div>
                        <div className="flex items-center justify-end gap-1.5">
                          <span className="text-[10px] text-white/40 uppercase tracking-wide">Done</span>
                          <span className="text-lg font-bold text-white/80">{stats.completed}<span className="text-white/30">/{stats.effective}</span></span>
                        </div>
                        {stats.excused > 0 && (
                          <div className="text-[10px] text-amber-300/70 font-medium">
                            {stats.excused} excused (of {stats.total})
                          </div>
                        )}
                        {stats.paused > 0 && (
                          <div className="text-[10px] text-violet-300/70 font-medium">
                            {stats.paused} paused (of {stats.total})
                          </div>
                        )}
                      </div>
                    </div>

                    {/* Client list */}
                    <div className="space-y-2.5">
                      {clients.length === 0 ? (
                        <p className="text-sm text-white/30 text-center py-6">No clients</p>
                      ) : (
                        clients.map((clientName: string) => {
                          const isCompleted = completedSet.has(`${clientName}|${day}`);
                          const isClientSub = clientSubmittedSet.has(`${clientName}|${day}`);
                          const excuseEntry = approvedExcuseMap.get(`${clientName}|${day}`);
                          const isExcused = !!excuseEntry;
                          const isPaused = pausedSet.has(clientName);
                          const isOverdue = isClientOverdue(weekStart, day, isCompleted || isExcused || isPaused);
                          // Red only means "day has fully passed and still not marked/excused".
                          // A missed-streak from prior weeks is tracked separately (disengagement),
                          // but does not force the current-week row red before its day arrives.
                          const showRed = isOverdue && !isCompleted && !isExcused && !isPaused;
                          const isActionable = canEdit && !isCompleted && !isExcused && !isPaused;
                          // How a completed check-in was marked: auto (email sent), live call or manual.
                          const completionSource = isCompleted
                            ? classifyCompletion(localSource.get(`${clientName}|${day}`))
                            : null;
                          const canUndoRow = canUndoInApp(localSource.get(`${clientName}|${day}`), isAdmin);

                          // Status logic — excused OVERRIDES submitted/completed appearance
                          const dotClass = isPaused
                            ? "bg-white/20"
                            : isExcused
                              ? "bg-white/20"
                              : isCompleted
                                ? "bg-emerald-400 status-dot-green"
                                : showRed
                                  ? "bg-red-400 status-dot-red"
                                  : "bg-white/20";

                          const nameClass = isPaused
                            ? "text-white/40 line-through"
                            : isExcused
                              ? "text-white/50"
                              : isCompleted
                                ? "text-white/80"
                                : showRed
                                  ? "text-red-300/80"
                                  : "text-white/50";

                          // Excused overrides submitted icon glow
                          const formIconClass = isExcused
                            ? "text-white/10"
                            : isClientSub
                              ? colours.subActive
                              : isCompleted
                                ? "text-violet-400/40"
                                : "text-white/10";

                          const rowStyle = isExcused
                            ? undefined
                            : isCompleted
                              ? { background: colours.doneBg }
                              : showRed
                                ? { borderColor: "rgba(248,113,113,0.15)" }
                                : undefined;

                          // Strip UPFRONT/DEC OFFER tags from display name
                          const displayName = clientName
                            .replace(/\s*(UPFRONT|DEC\s*OFFER)\s*[-–—]\s*\d{1,2}[\s/.-]+\w+[\s/.-]*\d{0,4}/gi, "")
                            .trim();

                          // Check raw name for date/tag info
                          const rawName = (roster as any)?.rawNameMap?.[clientName] as string | undefined;
                          // Shared parser reads every bracket, so "(26 Wk) (14 Dec)" shows
                          // the 26wk badge AND the cancellation C (finishes 14 Dec).
                          const rosterTags = parseRosterTags(rawName);
                          const packageWeeks = rosterTags.packageWeeks;
                          const dateTag = rosterTags.cancellationDate;
                          const isCancellation = !!dateTag;

                          return (
                            <div
                              key={clientName}
                              onClick={() => isActionable && handleClientClick(clientName, day)}
                              className={`group glass-btn w-full rounded-xl px-3.5 py-2.5 flex flex-col gap-1.5 transition-all duration-150
                                ${isPaused ? "opacity-40" : ""} ${isActionable ? "cursor-pointer active:scale-[0.98]" : ""}`}
                              style={rowStyle}
                            >
                              {/* Line 1: form icon + status dot + full name */}
                              <div className="flex items-center gap-2.5 min-w-0 w-full">
                                {/* Form icon (sub toggle) */}
                                <button
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    toggleClientSubmittedMutation.mutate({
                                      clientName,
                                      dayOfWeek: day,
                                      weekStart,
                                      ...(effectiveCoachId ? { coachId: effectiveCoachId } : {}),
                                    });
                                  }}
                                  title={isClientSub ? "Client submitted (click to unmark)" : "Mark client as submitted"}
                                  className="shrink-0 p-1 -m-1 rounded-lg hover:bg-white/10 transition-colors"
                                >
                                  <svg className={`w-4 h-4 transition-colors ${formIconClass}`} fill="currentColor" viewBox="0 0 20 20">
                                    <path d="M9 2a1 1 0 000 2h2a1 1 0 100-2H9z"/>
                                    <path fillRule="evenodd" d="M4 5a2 2 0 012-2 3 3 0 003 3h2a3 3 0 003-3 2 2 0 012 2v11a2 2 0 01-2 2H6a2 2 0 01-2-2V5zm3 4a1 1 0 000 2h.01a1 1 0 100-2H7zm3 0a1 1 0 000 2h3a1 1 0 100-2h-3zm-3 4a1 1 0 100 2h.01a1 1 0 100-2H7zm3 0a1 1 0 100 2h3a1 1 0 100-2h-3z"/>
                                  </svg>
                                </button>

                                {/* Status dot */}
                                <div className={`w-2 h-2 rounded-full shrink-0 ${dotClass}`}></div>

                                {/* Client name */}
                                <span className={`text-sm font-medium leading-snug ${nameClass} min-w-0 break-words`}>
                                  {displayName}
                                </span>
                                {isExcused && (
                                  <span className="shrink-0" title={excuseEntry?.reason}>
                                    <svg className="w-4 h-4 text-white/30" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                                      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
                                      <line x1="12" y1="8" x2="12" y2="12"/>
                                      <line x1="12" y1="16" x2="12.01" y2="16"/>
                                    </svg>
                                  </span>
                                )}
                              </div>

                              {/* Line 2: badges on the left, actions on the right */}
                              <div className="flex items-center gap-1.5 min-h-[26px] pl-[26px] w-full">
                                {isCancellation && dateTag && (
                                  <span className="cancel-tip shrink-0">
                                    <span className="w-5 h-5 rounded-full bg-red-500/20 border border-red-500/30 flex items-center justify-center text-[9px] font-bold text-red-400 cursor-default">C</span>
                                    <span className="cancel-tip-text">Finishes {dateTag}</span>
                                  </span>
                                )}
                                {packageWeeks && (
                                  <span className="cancel-tip shrink-0">
                                    <span className="px-1.5 h-5 rounded-full bg-violet-500/20 border border-violet-500/30 flex items-center justify-center text-[9px] font-bold text-violet-300 cursor-default whitespace-nowrap">{packageWeeks}wk</span>
                                    <span className="cancel-tip-text">{packageWeeks}-week package</span>
                                  </span>
                                )}
                                {completionSource === "auto" && (
                                  <span
                                    title="Marked automatically when the check-in email was sent. Locked."
                                    className="px-1.5 h-5 rounded-full bg-violet-500/20 border border-violet-500/30 flex items-center gap-1 text-[9px] font-bold text-violet-300 cursor-default whitespace-nowrap"
                                  >
                                    <svg className="w-2.5 h-2.5" fill="none" stroke="currentColor" strokeWidth="3" viewBox="0 0 24 24" strokeLinecap="round" strokeLinejoin="round"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>
                                    AUTO
                                  </span>
                                )}
                                {completionSource === "live" && (
                                  <button
                                    onClick={(e) => { e.stopPropagation(); if (canEdit) handleSetLive(clientName, day, false); }}
                                    disabled={!canEdit || setLiveMutation.isPending}
                                    title={canEdit ? "Live call check-in. Click to remove the live call mark." : "Live call check-in"}
                                    className="px-1.5 h-5 rounded-full bg-sky-500/20 border border-sky-500/30 flex items-center text-[9px] font-bold text-sky-300 whitespace-nowrap hover:bg-sky-500/30 transition-colors disabled:cursor-default"
                                  >
                                    LIVE
                                  </button>
                                )}
                                <div className="ml-auto flex items-center gap-1 shrink-0">
                                {completionSource === "manual" && canEdit && (
                                  <button
                                    onClick={(e) => { e.stopPropagation(); handleSetLive(clientName, day, true); }}
                                    disabled={setLiveMutation.isPending}
                                    title="Mark as a live call check-in"
                                    className="shrink-0 p-1.5 rounded-lg text-white/20 hover:text-sky-400 hover:bg-sky-500/10 transition-all opacity-0 group-hover:opacity-100"
                                  >
                                    <svg xmlns="http://www.w3.org/2000/svg" className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                                      <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.8 19.8 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.12 4.18 2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z" />
                                    </svg>
                                  </button>
                                )}
                                {/* Move to different day button */}
                                {canEdit && !isPaused && (
                                  <button
                                    onClick={(e) => { e.stopPropagation(); setMoveMenuFor({ clientName, currentDay: day }); }}
                                    title="Move to another day"
                                    className="shrink-0 p-1.5 rounded-lg text-white/20 hover:text-violet-400 hover:bg-violet-500/10 transition-all opacity-0 group-hover:opacity-100"
                                  >
                                    <svg xmlns="http://www.w3.org/2000/svg" className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                                      <polyline points="17 1 21 5 17 9" />
                                      <path d="M3 11V9a4 4 0 0 1 4-4h14" />
                                      <polyline points="7 23 3 19 7 15" />
                                      <path d="M21 13v2a4 4 0 0 1-4 4H3" />
                                    </svg>
                                  </button>
                                )}
                                {/* Resume button for paused clients */}
                                {isPaused && canEdit && (
                                  <button
                                    onClick={(e) => { e.stopPropagation(); resumeClientMutation.mutate({ coachId: effectiveCoachId ?? 0, clientName }); }}
                                    title="Click to resume"
                                    className="text-xs font-medium text-violet-400 hover:text-violet-300 px-2 py-1 rounded-lg hover:bg-violet-500/10 transition-all"
                                  >
                                    Resume
                                  </button>
                                )}

                                {/* Undo button */}
                                {isCompleted && canEdit && canUndoRow && (
                                  <button
                                    onClick={(e) => { e.stopPropagation(); setUndoPending({ clientName, day }); }}
                                    title="Undo check-in"
                                    className="shrink-0 p-1.5 rounded-lg text-white/20 hover:text-red-400 hover:bg-red-500/10 transition-all opacity-0 group-hover:opacity-100"
                                  >
                                    <svg
                                      xmlns="http://www.w3.org/2000/svg"
                                      className="h-3.5 w-3.5"
                                      viewBox="0 0 24 24"
                                      fill="none"
                                      stroke="currentColor"
                                      strokeWidth="2.5"
                                      strokeLinecap="round"
                                      strokeLinejoin="round"
                                    >
                                      <path d="M3 7v6h6" />
                                      <path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13" />
                                    </svg>
                                  </button>
                                )}
                                </div>
                              </div>
                            </div>
                          );
                        })
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* ── Cancellation Rate ── */}
        {cancellationStats.count > 0 && (
        <div className="max-w-[1600px] mx-auto px-8 mt-4">
          <div className="glass rounded-xl px-5 py-3 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <span className="w-5 h-5 rounded-full bg-red-500/20 border border-red-500/30 flex items-center justify-center text-[9px] font-bold text-red-400">C</span>
              <span className="text-sm text-white/60">{cancellationStats.count} cancelled of {cancellationStats.total} clients</span>
            </div>
            <span className="text-sm font-bold text-red-400">{cancellationStats.pct}% cancellation rate</span>
          </div>
        </div>
        )}

        {/* ── Renewal Alerts banner ── */}
        {renewalAlerts.length > 0 && (
        <div className="max-w-[1600px] mx-auto px-8 mt-6">
            <div className="glass rounded-2xl p-6" style={{ borderColor: "rgba(251,146,60,0.2)" }}>
              <div className="flex items-center gap-2.5 mb-5">
                <AlertTriangle className="h-5 w-5 text-orange-400" />
                <h3 className="text-base font-bold text-orange-300">
                  {renewalAlerts.length} Upcoming Renewal{renewalAlerts.length !== 1 ? "s" : ""}
                </h3>
              </div>
              <div className="space-y-2.5">
                {renewalAlerts.map((a) => (
                  <div
                    key={a.name + a.day}
                    className="rounded-xl px-4 py-3 flex items-center justify-between border border-orange-500/10 bg-orange-500/[0.04] hover:bg-orange-500/[0.08] transition-colors"
                  >
                    <div className="flex items-center gap-3 min-w-0 flex-1">
                      <span className="text-sm font-medium text-orange-200 truncate">{a.name}</span>
                      <span className="text-xs text-white/40 capitalize shrink-0">{a.day}</span>
                      <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-orange-500/10 text-orange-300 border border-orange-500/20 shrink-0">
                        {a.offerType}
                      </span>
                      <span className="text-xs text-white/40 shrink-0">{a.dateLabel}</span>
                    </div>
                    <span className={`text-[11px] font-bold px-2.5 py-1 rounded-full shrink-0 ml-3 ${
                      a.daysLeft <= 0 ? "bg-red-500/20 text-red-300 border border-red-500/30" :
                      a.daysLeft <= 7 ? "bg-red-500/10 text-red-400 border border-red-500/20" :
                      "bg-orange-500/10 text-orange-300 border border-orange-500/20"
                    }`}>
                      {a.daysLeft <= 0 ? `${Math.abs(a.daysLeft)}d overdue` : `in ${a.daysLeft}d`}
                    </span>
                  </div>
                ))}
              </div>
            </div>
        </div>
        )}

        {/* ── Pending Excuse Approvals (admin only) ── */}
        {isAdmin && pendingExcuses && pendingExcuses.length > 0 && (
        <div className="max-w-[1600px] mx-auto px-8 mt-6">
          <div className="glass rounded-2xl p-6" style={{ borderColor: "rgba(139,92,246,0.2)" }}>
            <div className="flex items-center gap-2.5 mb-4">
              <svg className="h-5 w-5 text-violet-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
                <line x1="12" y1="8" x2="12" y2="12"/>
                <line x1="12" y1="16" x2="12.01" y2="16"/>
              </svg>
              <h3 className="text-base font-bold text-violet-300">
                {pendingExcuses.length} Pending Excuse{pendingExcuses.length !== 1 ? "s" : ""} to Review
              </h3>
            </div>
            <div className="space-y-2.5">
              {pendingExcuses.map((e: any) => (
                <div key={e.id} className="rounded-xl px-4 py-3 flex items-center justify-between border border-violet-500/10 bg-violet-500/[0.04]">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-3 mb-1">
                      <span className="text-sm font-medium text-white/80">{e.clientName}</span>
                      <span className="text-xs text-white/40">{e.coachName}</span>
                      <span className="text-xs text-white/40 capitalize">{e.dayOfWeek}</span>
                    </div>
                    <p className="text-xs text-white/50">{e.reason}</p>
                  </div>
                  <div className="flex items-center gap-2 shrink-0 ml-4">
                    <button
                      onClick={() => reviewExcuseMutation.mutate({ id: e.id, status: "approved" })}
                      disabled={reviewExcuseMutation.isPending}
                      className="px-3 py-1.5 rounded-lg bg-emerald-500/20 border border-emerald-500/30 text-emerald-300 text-xs font-semibold hover:bg-emerald-500/30 transition-colors"
                    >
                      Approve
                    </button>
                    <button
                      onClick={() => reviewExcuseMutation.mutate({ id: e.id, status: "rejected" })}
                      disabled={reviewExcuseMutation.isPending}
                      className="px-3 py-1.5 rounded-lg bg-red-500/20 border border-red-500/30 text-red-300 text-xs font-semibold hover:bg-red-500/30 transition-colors"
                    >
                      Reject
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
        )}

        {/* ── Bottom Sections: Pause a Client & Valid Excuse side by side ── */}
        <div className="max-w-[1600px] mx-auto px-8 mt-8 pb-12">
          <div className="grid grid-cols-2 gap-6">

            {/* Pause a Client */}
            {effectiveCoachId && (
              <div className="glass rounded-2xl p-5">
                <h3 className="text-sm font-semibold text-white/80 mb-2">Pause a Client</h3>
                <p className="text-xs text-white/30 mb-4">Temporarily remove a client from the active roster. They won&apos;t appear in check-in lists until resumed.</p>
                <div className="flex items-center gap-2 mb-4">
                  <input
                    type="text"
                    placeholder="Search client name..."
                    value={pauseSearch}
                    onChange={(e) => setPauseSearch(e.target.value)}
                    className="flex-1 glass rounded-xl px-3 py-2 text-xs text-white/80 placeholder-white/20 outline-none focus:border-violet-500/30 transition-colors bg-transparent"
                  />
                </div>
                {pauseSearch.trim() && (
                  <div className="space-y-1 max-h-48 overflow-y-auto mb-4">
                    {allRosterClients
                      .filter((c) => c.name.toLowerCase().includes(pauseSearch.toLowerCase()) && !pausedSet.has(c.name))
                      .slice(0, 8)
                      .map((c) => (
                        <button
                          key={`pause-${c.name}|${c.day}`}
                          onClick={() => {
                            pauseClientMutation.mutate({ coachId: effectiveCoachId!, clientName: c.name });
                            setPauseSearch("");
                          }}
                          className="w-full text-left px-3 py-2 rounded-xl text-xs hover:bg-white/[0.08] text-white/80 transition-colors flex items-center justify-between glass-btn"
                        >
                          <span className="font-medium">{c.name}</span>
                          <button
                            className="px-4 py-2 text-xs font-medium rounded-xl bg-gradient-to-r from-violet-500/20 to-fuchsia-500/20 border border-violet-500/20 text-violet-300 hover:from-violet-500/30 hover:to-fuchsia-500/30 transition-all"
                            onClick={(e) => {
                              e.stopPropagation();
                              pauseClientMutation.mutate({ coachId: effectiveCoachId!, clientName: c.name });
                              setPauseSearch("");
                            }}
                          >
                            Pause
                          </button>
                        </button>
                      ))}
                  </div>
                )}
                {pausedSet.size > 0 && (
                  <div className="space-y-1.5">
                    <span className="text-[10px] text-white/30 uppercase tracking-wider">Currently paused</span>
                    {Array.from(pausedSet).map((name) => (
                      <div key={name} className="glass-btn rounded-xl px-3 py-2 flex items-center justify-between">
                        <span className="text-xs text-white/40">{name}</span>
                        <button
                          onClick={() => resumeClientMutation.mutate({ coachId: effectiveCoachId!, clientName: name })}
                          className="text-[10px] font-medium text-violet-400 hover:text-violet-300 transition-colors"
                        >
                          Resume
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Valid Excuse */}
            {effectiveCoachId && (
            <div className="glass rounded-2xl p-5">
              <h3 className="text-sm font-semibold text-white/80 mb-2">Valid Excuse</h3>
              <p className="text-xs text-white/30 mb-4">
                Excused clients are excluded from missed check-in counts (soft). Requires manager approval.
              </p>
              {!excuseSelectedClient ? (
                <div className="max-w-md">
                  <input
                    type="text"
                    placeholder="Search for a client..."
                    value={excuseSearch}
                    onChange={(e) => {
                      setExcuseSearch(e.target.value);
                      setExcuseSelectedClient(null);
                      setExcuseSelectedDay(null);
                    }}
                    className="w-full glass rounded-xl px-3 py-2 text-xs text-white/80 placeholder-white/20 outline-none focus:border-violet-500/30 transition-colors bg-transparent"
                  />
                  {excuseSearchResults.length > 0 && (
                    <div className="space-y-1 max-h-48 overflow-y-auto mt-2">
                      {excuseSearchResults.map((c) => (
                        <button
                          key={`${c.name}|${c.day}`}
                          onClick={() => {
                            setExcuseSelectedClient(c.name);
                            setExcuseSelectedDay(c.day);
                            setExcuseSearch("");
                          }}
                          className="w-full text-left px-3 py-2 rounded-xl text-xs hover:bg-white/[0.08] text-white/80 transition-colors flex items-center justify-between glass-btn"
                        >
                          <span className="font-medium">{c.name}</span>
                          <span className="text-[10px] text-white/40 capitalize">{c.day}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <div className="space-y-3 max-w-md">
                  <div className="flex items-center justify-between glass rounded-xl px-3 py-2">
                    <div>
                      <span className="text-sm font-medium text-white/90">{excuseSelectedClient}</span>
                      <span className="text-xs text-white/40 ml-2 capitalize">{excuseSelectedDay}</span>
                    </div>
                    <button
                      onClick={() => {
                        setExcuseSelectedClient(null);
                        setExcuseSelectedDay(null);
                        setExcuseReason("");
                      }}
                      className="text-xs text-white/50 hover:text-white/90"
                    >
                      Change
                    </button>
                  </div>
                  <Textarea
                    placeholder="Reason for valid excuse..."
                    value={excuseReason}
                    onChange={(e) => setExcuseReason(e.target.value)}
                    rows={2}
                    className="bg-white/5 border-white/10 text-white/90 placeholder:text-white/30"
                  />
                  <Button
                    onClick={() => {
                      if (!excuseSelectedClient || !excuseSelectedDay || !excuseReason.trim()) return;
                      submitExcuseMutation.mutate({
                        coachId: effectiveCoachId!,
                        coachName: effectiveCoachName ?? "",
                        clientName: excuseSelectedClient,
                        dayOfWeek: excuseSelectedDay,
                        weekStart,
                        reason: excuseReason.trim(),
                      });
                      setExcuseSelectedClient(null);
                      setExcuseSelectedDay(null);
                      setExcuseReason("");
                    }}
                    disabled={!excuseReason.trim() || submitExcuseMutation.isPending}
                    size="sm"
                  >
                    {submitExcuseMutation.isPending ? "Submitting..." : "Submit Excuse for Approval"}
                  </Button>
                </div>
              )}

              {/* THIS WEEK'S EXCUSES */}
              {localExcused.size > 0 && (
                <div className="mt-4">
                  <h4 className="text-[10px] text-white/30 uppercase tracking-wider mb-2">
                    This Week&apos;s Excuses
                  </h4>
                  <div className="space-y-1.5">
                    {Array.from(localExcused.entries()).map(([key, val]) => {
                      const [cName, dayOfWeek] = key.split("|");
                      return (
                        <div
                          key={key}
                          className="glass-btn rounded-xl px-3 py-2 flex items-center justify-between"
                        >
                          <div className="flex items-center gap-3">
                            <span className="text-xs font-medium text-emerald-300">{cName}</span>
                            <span className="text-[10px] text-white/40 capitalize">{dayOfWeek}</span>
                            <span className="text-[10px] text-white/40">{val.reason}</span>
                          </div>
                          <span className="text-[10px] font-medium px-2 py-0.5 rounded-full bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
                            APPROVED
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

          </div>

          {/* Renewal alerts moved above Pause/Excuse section */}

        </div>
        </>)}

        {/* ── DISENGAGEMENT TAB ──────────────────────────────────────────── */}
        {activeTab === "disengagement" && (
        <div className="max-w-[1600px] mx-auto px-8 mt-4 pb-12">
          {/* ── Disengagement Tracking ─────────────────────────────────────── */}
          {disengagedByCoach.length > 0 && (
            <div className="glass rounded-2xl p-5 mt-6">
              <div className="flex items-center gap-2 mb-4">
                <div className="w-2 h-2 rounded-full bg-red-400 status-dot-red"></div>
                <h3 className="text-sm font-semibold text-white/80">
                  Disengagement Tracking
                  {disengagingCount > 0 && (
                    <span className="ml-2 inline-flex items-center justify-center h-5 min-w-[20px] px-1.5 rounded-full bg-red-500 text-white text-[10px] font-bold">
                      {disengagingCount}
                    </span>
                  )}
                </h3>
              </div>
              <p className="text-xs text-white/30 mb-4">
                Consecutive missed check-ins per coach — streak resets when marked complete
              </p>
              <div
                className="grid gap-4"
                style={{ gridTemplateColumns: `repeat(${Math.min(disengagedByCoach.length, 3)}, minmax(0, 1fr))` }}
              >
                {disengagedByCoach.map((coach) => (
                  <div key={coach.coachName} className="glass rounded-2xl p-4">
                    {/* Coach header */}
                    <div className="flex items-center gap-2 mb-3">
                      <div className="h-7 w-7 rounded-full bg-gradient-to-br from-violet-500 to-fuchsia-500 flex items-center justify-center text-xs font-bold">
                        {coach.coachName.charAt(0)}
                      </div>
                      <span className="text-sm font-bold text-white/90">{coach.coachName}</span>
                      <span className="text-xs text-white/40 ml-auto">{coach.total} flagged</span>
                    </div>
                    <div className="flex items-center gap-2 text-[10px] mb-3">
                      {coach.critical.length > 0 && <span className="text-red-400">{coach.critical.length} critical</span>}
                      {coach.alert.length > 0 && <span className="text-orange-400">{coach.alert.length} alert</span>}
                      {coach.warning.length > 0 && <span className="text-yellow-400">{coach.warning.length} warning</span>}
                      {coach.excused.length > 0 && <span className="text-emerald-400">{coach.excused.length} excused</span>}
                      {coach.total === 0 && <span className="text-emerald-400">All clear</span>}
                    </div>
                    <div className="space-y-3">
                      {/* Critical tier */}
                      {coach.critical.length > 0 && (
                        <div className="space-y-1">
                          <div className="flex items-center gap-1.5 mb-1">
                            <div className="h-2 w-2 rounded-full bg-red-500" />
                            <span className="text-[9px] font-bold uppercase text-red-300 tracking-wider">Critical</span>
                            <div className="flex-1 border-t border-red-700/40" />
                          </div>
                          {coach.critical.map((d) => (
                            <div
                              key={`${d.clientName}-${d.dayOfWeek}`}
                              className="glass-btn rounded-xl px-3 py-2 flex items-center justify-between"
                              style={{ borderColor: "rgba(248,113,113,0.15)" }}
                            >
                              <span className="text-xs font-medium text-red-300 truncate min-w-0">{d.clientName}</span>
                              <div className="flex items-center gap-2 shrink-0 ml-2">
                                <span className="text-[10px] text-white/40 capitalize">{d.dayOfWeek}</span>
                                <span className="text-[10px] font-bold text-red-300">{d.consecutiveMissedWeeks}w</span>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                      {/* Alert tier */}
                      {coach.alert.length > 0 && (
                        <div className="space-y-1">
                          <div className="flex items-center gap-1.5 mb-1">
                            <div className="h-2 w-2 rounded-full bg-orange-500" />
                            <span className="text-[9px] font-bold uppercase text-orange-300 tracking-wider">Alert</span>
                            <div className="flex-1 border-t border-orange-700/50" />
                          </div>
                          {coach.alert.map((d) => (
                            <div
                              key={`${d.clientName}-${d.dayOfWeek}`}
                              className="glass-btn rounded-xl px-3 py-2 flex items-center justify-between"
                            >
                              <span className="text-xs font-medium text-orange-300 truncate min-w-0">{d.clientName}</span>
                              <div className="flex items-center gap-2 shrink-0 ml-2">
                                <span className="text-[10px] text-white/40 capitalize">{d.dayOfWeek}</span>
                                <span className="text-[10px] font-bold text-orange-300">{d.consecutiveMissedWeeks}w</span>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                      {/* Warning tier */}
                      {coach.warning.length > 0 && (
                        <div className="space-y-1">
                          <div className="flex items-center gap-1.5 mb-1">
                            <div className="h-2 w-2 rounded-full bg-yellow-500" />
                            <span className="text-[9px] font-bold uppercase text-yellow-300 tracking-wider">Warning</span>
                            <div className="flex-1 border-t border-yellow-700/40" />
                          </div>
                          {coach.warning.map((d) => (
                            <div
                              key={`${d.clientName}-${d.dayOfWeek}`}
                              className="glass-btn rounded-xl px-3 py-2 flex items-center justify-between"
                            >
                              <span className="text-xs font-medium text-yellow-300 truncate min-w-0">{d.clientName}</span>
                              <div className="flex items-center gap-2 shrink-0 ml-2">
                                <span className="text-[10px] text-white/40 capitalize">{d.dayOfWeek}</span>
                                <span className="text-[10px] font-bold text-yellow-300">{d.consecutiveMissedWeeks}w</span>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                      {/* Excused tier — green */}
                      {coach.excused.length > 0 && (
                        <div className="space-y-1">
                          <div className="flex items-center gap-1.5 mb-1">
                            <div className="h-2 w-2 rounded-full bg-emerald-500" />
                            <span className="text-[9px] font-bold uppercase text-emerald-300 tracking-wider">Valid Excuse</span>
                            <div className="flex-1 border-t border-emerald-700/40" />
                          </div>
                          {coach.excused.map((e) => (
                            <div
                              key={`excused-${e.clientName}-${e.dayOfWeek}`}
                              className="glass-btn rounded-xl px-3 py-2 flex items-center justify-between"
                              style={{ borderColor: "rgba(52,211,153,0.15)" }}
                            >
                              <span className="text-xs font-medium text-emerald-300 truncate min-w-0">{e.clientName}</span>
                              <div className="flex items-center gap-2 shrink-0 ml-2">
                                <span className="text-[10px] text-white/40 capitalize">{e.dayOfWeek}</span>
                                <span className="text-[10px] font-medium px-1.5 py-0.5 rounded-full bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">APPROVED</span>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
        )}
      </div>

      {/* ── Confirm Complete Dialog ─────────────────────────────────────────── */}
      <Dialog
        open={!!confirmDialog}
        onOpenChange={(open) => !open && setConfirmDialog(null)}
      >
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Mark as Completed?</DialogTitle>
            <DialogDescription>
              Confirm that <strong>{confirmDialog?.clientName}</strong>&apos;s
              check-in for{" "}
              <strong>
                {confirmDialog?.day
                  ? DAY_LABELS[confirmDialog.day]
                  : ""}
              </strong>{" "}
              has been completed. Choose <strong>Live Call</strong> if it
              was done on a live call.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2 sm:gap-2">
            <Button
              variant="outline"
              onClick={() => setConfirmDialog(null)}
            >
              Cancel
            </Button>
            <Button
              variant="outline"
              onClick={() => handleConfirmComplete(true)}
              disabled={markCompleteMutation.isPending}
              className="border-sky-500/40 text-sky-300 hover:bg-sky-500/10 hover:text-sky-200"
            >
              Live Call
            </Button>
            <Button
              onClick={() => handleConfirmComplete(false)}
              disabled={markCompleteMutation.isPending}
            >
              {markCompleteMutation.isPending
                ? "Saving..."
                : "Mark Complete"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Manual Override List Dialog ─────────────────────────────────────── */}
      <Dialog open={manualListOpen} onOpenChange={setManualListOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Manual overrides ({manualList.length})</DialogTitle>
            <DialogDescription>
              Check-ins on <strong>{effectiveCoachName}</strong>&apos;s roster this week that were
              ticked off by hand. No email went out through Claude and they
              weren&apos;t marked as a live call.
            </DialogDescription>
          </DialogHeader>
          {manualList.length === 0 ? (
            <p className="text-sm text-white/50 py-4 text-center">No manual overrides this week.</p>
          ) : (
            <div className="max-h-[55vh] overflow-y-auto space-y-2 pr-1">
              {DAYS.filter((day) => manualList.some((m) => m.day === day)).map((day) => (
                <div key={day}>
                  <div className="text-[11px] uppercase tracking-wider font-semibold text-white/40 mb-1.5 mt-2">
                    {DAY_LABELS[day]} ({manualList.filter((m) => m.day === day).length})
                  </div>
                  <div className="space-y-1.5">
                    {manualList.filter((m) => m.day === day).map((m) => (
                      <div key={`${m.clientName}|${m.day}`} className="glass rounded-xl px-3.5 py-2.5 flex items-center justify-between gap-3">
                        <div className="flex items-center gap-2.5 min-w-0">
                          <div className="w-2 h-2 rounded-full bg-amber-400 shrink-0"></div>
                          <span className="text-sm font-medium text-white/85 break-words min-w-0">{m.clientName}</span>
                        </div>
                        <div className="text-[11px] text-white/45 text-right shrink-0 leading-tight">
                          <div>{m.completedByName ? `by ${m.completedByName}` : "marked by hand"}</div>
                          {m.completedAt && (
                            <div>
                              {new Date(m.completedAt).toLocaleString("en-AU", { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })}
                            </div>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setManualListOpen(false)}>Close</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Bulk Mark Submitted Complete Dialog (Rich only) ─────────────────── */}
      <Dialog
        open={bulkCompleteDialog}
        onOpenChange={(open) => !bulkCompleting && !open && setBulkCompleteDialog(false)}
      >
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Mark all submitted complete?</DialogTitle>
            <DialogDescription>
              {submittedPending.length === 0 ? (
                <>No submitted check-ins are waiting to be completed on this roster.</>
              ) : (
                <>
                  This will mark <strong>{submittedPending.length}</strong> submitted check-in
                  {submittedPending.length === 1 ? "" : "s"} as completed for
                  {" "}<strong>{effectiveCoachName}</strong> this week.
                </>
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2 sm:gap-0">
            <Button
              variant="outline"
              onClick={() => setBulkCompleteDialog(false)}
              disabled={bulkCompleting}
            >
              Cancel
            </Button>
            <Button
              onClick={handleBulkMarkSubmittedComplete}
              disabled={bulkCompleting || submittedPending.length === 0}
            >
              {bulkCompleting ? "Marking..." : `Mark ${submittedPending.length} complete`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Move Client Day Dialog ──────────────────────────────────────────── */}
      <Dialog open={!!moveMenuFor} onOpenChange={(open) => !open && setMoveMenuFor(null)}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Move {moveMenuFor?.clientName}</DialogTitle>
            <DialogDescription>
              Currently on {moveMenuFor?.currentDay ? DAY_LABELS[moveMenuFor.currentDay as keyof typeof DAY_LABELS] : ""}. Move them to:
            </DialogDescription>
          </DialogHeader>
          <div className="grid grid-cols-2 gap-2">
            {DAYS.filter(d => d !== moveMenuFor?.currentDay).map(d => (
              <Button
                key={d}
                variant="outline"
                onClick={() => {
                  if (!moveMenuFor || !effectiveCoachId) return;
                  moveClientDayMutation.mutate({
                    coachId: effectiveCoachId,
                    weekStart,
                    clientName: moveMenuFor.clientName,
                    newDay: d,
                  });
                  setMoveMenuFor(null);
                }}
                disabled={moveClientDayMutation.isPending}
              >
                {DAY_LABELS[d]}
              </Button>
            ))}
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setMoveMenuFor(null)}>Cancel</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Undo Confirmation Dialog ────────────────────────────────────────── */}
      <Dialog
        open={!!undoPending}
        onOpenChange={(open) => !open && setUndoPending(null)}
      >
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>Undo Completion?</DialogTitle>
            <DialogDescription>
              This will undo the completion for{" "}
              <strong>{undoPending?.clientName}</strong> on{" "}
              <strong>
                {undoPending?.day
                  ? DAY_LABELS[undoPending.day]
                  : ""}
              </strong>
              .
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2 sm:gap-0">
            <Button
              variant="outline"
              onClick={() => setUndoPending(null)}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={handleConfirmUndo}
              disabled={undoCompleteMutation.isPending}
            >
              {undoCompleteMutation.isPending ? "Undoing..." : "Undo"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Excuse Dialog ───────────────────────────────────────────────────── */}
      <Dialog
        open={!!excuseDialog}
        onOpenChange={(open) => {
          if (!open) {
            setExcuseDialog(null);
            setExcuseReason("");
          }
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Submit Excuse</DialogTitle>
            <DialogDescription>
              Submit a valid excuse for{" "}
              <strong>{excuseDialog?.clientName}</strong> on{" "}
              <strong>
                {excuseDialog?.day
                  ? DAY_LABELS[excuseDialog.day]
                  : ""}
              </strong>
              . This will be sent for manager approval.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 py-2">
            <Textarea
              placeholder="Reason for excuse (e.g. client on holiday, medical leave)..."
              value={excuseReason}
              onChange={(e) => setExcuseReason(e.target.value)}
              className="resize-none"
              rows={3}
            />
          </div>
          <DialogFooter className="gap-2 sm:gap-0">
            <Button
              variant="outline"
              onClick={() => {
                setExcuseDialog(null);
                setExcuseReason("");
              }}
            >
              Cancel
            </Button>
            <Button
              onClick={handleSubmitExcuse}
              disabled={
                !excuseReason.trim() || submitExcuseMutation.isPending
              }
            >
              {submitExcuseMutation.isPending
                ? "Submitting..."
                : "Submit Excuse"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </DashboardLayout>
  );
}
