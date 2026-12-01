import { useState, useMemo } from "react";
import { trpc } from "@/lib/trpc";
import { useAuth } from "@/_core/hooks/useAuth";
import DashboardLayout from "@/components/DashboardLayout";
import { toast } from "sonner";
import { useLocation } from "wouter";

const MILESTONE_COLORS: Record<number, { bg: string; border: string; text: string }> = {
  2: { bg: "bg-blue-500/15", border: "border-blue-500/25", text: "text-blue-300" },
  4: { bg: "bg-pink-500/15", border: "border-pink-500/25", text: "text-pink-300" },
  8: { bg: "bg-violet-500/15", border: "border-violet-500/25", text: "text-violet-300" },
  12: { bg: "bg-cyan-500/15", border: "border-cyan-500/25", text: "text-cyan-300" },
  // 26-week clients only
  16: { bg: "bg-emerald-500/15", border: "border-emerald-500/25", text: "text-emerald-300" },
  20: { bg: "bg-amber-500/15", border: "border-amber-500/25", text: "text-amber-300" },
  24: { bg: "bg-rose-500/15", border: "border-rose-500/25", text: "text-rose-300" },
};

export default function Milestones() {
  const { user } = useAuth();
  const [, navigate] = useLocation();
  if (user && user.role !== "admin") { navigate("/"); return null; }

  const [search, setSearch] = useState("");
  const [coachFilter, setCoachFilter] = useState("");
  // Which Wk cell in the All Active Clients list is being edited (lets you backfill a rating/note any time)
  const [editing, setEditing] = useState<{ id: number; week: number } | null>(null);

  const utils = trpc.useUtils();
  const { data: alerts, refetch: refetchAlerts } = trpc.milestones.getAlerts.useQuery();
  const { data: allClients, refetch: refetchAll } = trpc.milestones.getAll.useQuery();

  const refetch = () => {
    refetchAlerts();
    refetchAll();
    // Mirror updates to Client Progress page if it's open elsewhere
    utils.performance.allRatings.invalidate();
    utils.performance.myRatings.invalidate();
    utils.performance.kpiSummary.invalidate();
  };

  const contactMutation = trpc.milestones.markContacted.useMutation({
    onSuccess: () => { refetch(); toast.success("Updated"); },
    onError: (e) => toast.error(e.message),
  });
  const ratingMutation = trpc.milestones.setRating.useMutation({
    onSuccess: () => refetch(),
    onError: (e) => toast.error(e.message),
  });
  const notesMutation = trpc.milestones.setNotes.useMutation({
    onSuccess: () => refetch(),
    onError: (e) => toast.error(e.message),
  });
  // "Current" column — a rating/note NOT tied to a milestone week (e.g. a client
  // past wk 12, or any ad-hoc check-in). Writes to the shared clientRatings store.
  const generalRatingMutation = trpc.milestones.setGeneralRating.useMutation({
    onSuccess: () => refetch(),
    onError: (e) => toast.error(e.message),
  });
  const generalNoteMutation = trpc.milestones.setGeneralNote.useMutation({
    onSuccess: () => refetch(),
    onError: (e) => toast.error(e.message),
  });
  const generalClearMutation = trpc.milestones.clearGeneral.useMutation({
    onSuccess: () => refetch(),
    onError: (e) => toast.error(e.message),
  });
  const syncSweepMutation = trpc.milestones.syncFromSweep.useMutation({
    onSuccess: (res) => {
      refetch();
      toast.success(res.count > 0
        ? `Synced ${res.count} milestone${res.count !== 1 ? "s" : ""} from the sweep`
        : "No clients at a milestone week to sync");
    },
    onError: (e) => toast.error(e.message),
  });

  const totalAlerts = alerts?.reduce((s, a) => s + a.clients.length, 0) ?? 0;

  // Normalize coach for comparison — collapses whitespace differences and
  // case differences so "Alex", "alex ", "ALEX " all dedupe to one option.
  const normalizeCoach = (c: string | null | undefined): string =>
    (c ?? "").replace(/\s+/g, " ").trim().toLowerCase();

  const coaches = useMemo(() => {
    if (!allClients) return [];
    const byKey = new Map<string, string>();
    for (const c of allClients) {
      if (!c.coach) continue;
      const key = normalizeCoach(c.coach);
      if (!byKey.has(key)) byKey.set(key, c.coach.replace(/\s+/g, " ").trim());
    }
    return [...byKey.values()].sort();
  }, [allClients]);

  const filtered = useMemo(() => {
    if (!allClients) return [];
    let list = allClients;
    if (coachFilter) {
      const filterKey = normalizeCoach(coachFilter);
      list = list.filter(c => normalizeCoach(c.coach) === filterKey);
    }
    if (search.trim()) {
      const q = search.toLowerCase();
      list = list.filter(c => c.clientName.toLowerCase().includes(q));
    }
    return list.sort((a, b) => (a.weekNumber ?? 0) - (b.weekNumber ?? 0));
  }, [allClients, coachFilter, search]);

  if (!user) return null;

  return (
    <DashboardLayout>
      <div className="flex flex-col gap-6 p-6 pt-20 max-w-5xl mx-auto">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h1 className="text-3xl font-bold text-white/90" style={{ fontFamily: "'Comfortaa', cursive" }}>Milestones</h1>
            <p className="text-sm text-white/50 mt-1">Client milestone alerts — weeks 2, 4, 8, 12 · plus 16, 20, 24 for 26-week clients</p>
          </div>
          <button
            onClick={() => {
              if (confirm("Pull the latest 🟢🟡🔴 ratings + notes from Client Progress into the milestones for any client currently at week 2, 4, 8 or 12 (or 16, 20, 24 for 26-week clients)?")) {
                syncSweepMutation.mutate({});
              }
            }}
            disabled={syncSweepMutation.isPending}
            title="Pull Client Progress ratings + notes into milestones for clients at a milestone week"
            className="shrink-0 px-3 py-2 rounded-xl bg-violet-500/20 border border-violet-400/30 text-violet-200 text-xs font-semibold hover:bg-violet-500/30 transition-colors disabled:opacity-50">
            {syncSweepMutation.isPending ? "Syncing…" : "⟳ Sync from sweep"}
          </button>
        </div>

        {/* This week's alerts */}
        {totalAlerts > 0 ? (
          <div className="space-y-3">
            <h2 className="text-sm font-bold text-white/70">This Week's Milestones</h2>
            <div className="space-y-3">
              {alerts!.map(alert => {
                const colors = MILESTONE_COLORS[alert.milestone.week] ?? MILESTONE_COLORS[2];
                return (
                  <div key={alert.milestone.week} className={`rounded-xl ${colors.bg} border ${colors.border} p-4`}>
                    <div className="flex items-center gap-2 mb-3">
                      <span className={`text-lg font-bold ${colors.text}`}>Week {alert.milestone.week}</span>
                      <span className={`text-xs font-semibold ${colors.text}`}>— {alert.milestone.label}</span>
                      <span className="text-xs text-white/40 ml-1">{alert.milestone.description}</span>
                    </div>
                    <div className="space-y-2">
                      {alert.clients.map((c: any) => (
                        <div key={c.id} className="flex items-center gap-3">
                          <span className="text-sm text-white/80 font-medium min-w-[140px] flex items-center gap-1.5">
                            {c.clientName}
                            {c.cancellationDate && (
                              <span className="cancel-tip shrink-0" title={`Finishes ${c.cancellationDate}`}>
                                <span className="w-4 h-4 rounded-full bg-red-500/20 border border-red-500/30 flex items-center justify-center text-[8px] font-bold text-red-400 cursor-default">C</span>
                                <span className="cancel-tip-text">Finishes {c.cancellationDate}</span>
                              </span>
                            )}
                            {!c.cancellationDate && c.pausedDate && (
                              <span className="cancel-tip shrink-0" title={`Paused — ${c.pausedDate}`}>
                                <span className="w-4 h-4 rounded-full bg-blue-500/20 border border-blue-500/30 flex items-center justify-center text-[8px] font-bold text-blue-300 cursor-default">P</span>
                                <span className="cancel-tip-text">Paused — {c.pausedDate}</span>
                              </span>
                            )}
                            {c.paymentType === 'upfront' && (
                              <span className="shrink-0 text-[8px] font-bold text-amber-300 bg-amber-500/15 border border-amber-400/30 rounded px-1 py-0.5 leading-none" title="Paid upfront — no subscription churn risk">UPFRONT</span>
                            )}
                          </span>
                          <span className="text-xs text-white/40 min-w-[50px]">{c.coach}</span>

                          <button
                            onClick={() => c.contactedAt
                              ? (confirm(`Undo contacted for ${c.clientName}?`) && contactMutation.mutate({ id: c.id, week: alert.milestone.week, undo: true }))
                              : contactMutation.mutate({ id: c.id, week: alert.milestone.week })
                            }
                            disabled={contactMutation.isPending}
                            className={`text-[9px] font-semibold px-2 py-0.5 rounded-full whitespace-nowrap w-[75px] text-center transition-colors ${c.contactedAt
                              ? "text-emerald-300 bg-emerald-400/15 border border-emerald-400/25 hover:bg-red-400/15 hover:text-red-300 hover:border-red-400/25"
                              : "text-white/50 bg-white/10 border border-white/20 hover:bg-emerald-500/20 hover:text-emerald-300 hover:border-emerald-500/30"
                            }`}>
                            {c.contactedAt ? `✓ ${c.contactedAt.slice(8)}/${c.contactedAt.slice(5,7)}` : "Contacted"}
                          </button>

                          <div className="flex rounded-lg overflow-hidden border border-white/10">
                            {([["blue", "🔵", "New"], ["green", "🟢", "On Track"], ["yellow", "🟡", "Neutral"], ["red", "🔴", "Off Track"]] as const).map(([val, emoji, label]) => (
                              <button key={val}
                                onClick={() => ratingMutation.mutate({ id: c.id, week: alert.milestone.week, rating: val })}
                                className={`px-1.5 py-0.5 text-[9px] font-semibold transition-colors ${c.rating === val
                                  ? val === "green" ? "bg-emerald-500/25 text-emerald-300"
                                    : val === "yellow" ? "bg-amber-500/25 text-amber-300"
                                    : val === "red" ? "bg-red-500/25 text-red-300"
                                    : "bg-sky-500/25 text-sky-300"
                                  : "bg-white/5 text-white/30 hover:bg-white/10"
                                }`}>
                                {emoji}
                              </button>
                            ))}
                          </div>

                          <input type="text" defaultValue={c.notes || ""} placeholder="Notes..."
                            onBlur={e => { const v = e.target.value; if (v !== (c.notes || "")) notesMutation.mutate({ id: c.id, week: alert.milestone.week, notes: v }); }}
                            onKeyDown={e => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
                            className="flex-1 px-2 py-0.5 rounded bg-white/5 border border-white/10 text-white/60 text-[10px] placeholder:text-white/20 focus:outline-none focus:border-violet-500/30" />
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        ) : (
          <div className="rounded-xl bg-white/5 border border-white/10 p-6 text-center">
            <p className="text-sm text-white/40">No milestone alerts this week</p>
          </div>
        )}

        {/* All clients */}
        <div className="space-y-3">
          <h2 className="text-sm font-bold text-white/70">All Active Clients</h2>
          <div className="flex gap-3">
            <input type="text" placeholder="Search..." value={search} onChange={e => setSearch(e.target.value)}
              className="flex-1 px-3 py-2 rounded-xl bg-white/5 border border-white/10 text-white/90 text-sm placeholder:text-white/30 focus:outline-none focus:border-violet-500/40" />
            <select value={coachFilter} onChange={e => setCoachFilter(e.target.value)}
              className="px-3 py-2 rounded-xl bg-white/5 border border-white/10 text-white/70 text-sm focus:outline-none">
              <option value="">All coaches</option>
              {coaches.map(c => <option key={c} value={c}>{c}</option>)}
            </select>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-white/[0.08]">
                  <th className="text-left px-3 py-2 font-medium text-white/50 min-w-[150px]">Client</th>
                  <th className="text-left px-2 py-2 font-medium text-white/50">Coach</th>
                  <th className="text-left px-2 py-2 font-medium text-white/50">Started</th>
                  <th className="text-center px-2 py-2 font-medium text-white/50">Week</th>
                  <th className="text-center px-2 py-2 font-medium text-blue-300/60">Wk 2</th>
                  <th className="text-center px-2 py-2 font-medium text-pink-300/60">Wk 4</th>
                  <th className="text-center px-2 py-2 font-medium text-violet-300/60">Wk 8</th>
                  <th className="text-center px-2 py-2 font-medium text-cyan-300/60">Wk 12</th>
                  <th className="text-center px-2 py-2 font-medium text-emerald-300/60" title="26-week clients only">Wk 16</th>
                  <th className="text-center px-2 py-2 font-medium text-amber-300/60" title="26-week clients only">Wk 20</th>
                  <th className="text-center px-2 py-2 font-medium text-rose-300/60" title="26-week clients only">Wk 24</th>
                  <th className="text-center px-2 py-2 font-medium text-emerald-300/70 border-l border-white/[0.08]">Current</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map(c => {
                  const milestone = c.currentMilestone;
                  const colors = milestone ? MILESTONE_COLORS[milestone.week] : null;
                  const history = (c as any).milestoneHistory as Array<{ week: number; applies?: boolean; label: string; contactedAt: string | null; rating: string | null; notes: string | null }> | undefined;
                  const cancellationDate = (c as any).cancellationDate as string | null | undefined;
                  const pausedDate = (c as any).pausedDate as string | null | undefined;
                  const paymentType = (c as any).paymentType as string | null | undefined;
                  return (
                    <tr key={c.id} className={`border-b border-white/[0.04] hover:bg-violet-500/[0.08] transition-colors ${cancellationDate ? "opacity-60" : ""}`}>
                      <td className="px-3 py-2 font-medium text-white/80">
                        <div className="flex items-center gap-1.5">
                          <span>{c.clientName}</span>
                          {cancellationDate && (
                            <span className="cancel-tip shrink-0" title={`Finishes ${cancellationDate}`}>
                              <span className="w-4 h-4 rounded-full bg-red-500/20 border border-red-500/30 flex items-center justify-center text-[8px] font-bold text-red-400 cursor-default">C</span>
                              <span className="cancel-tip-text">Finishes {cancellationDate}</span>
                            </span>
                          )}
                          {!cancellationDate && pausedDate && (
                            <span className="cancel-tip shrink-0" title={`Paused — ${pausedDate}`}>
                              <span className="w-4 h-4 rounded-full bg-blue-500/20 border border-blue-500/30 flex items-center justify-center text-[8px] font-bold text-blue-300 cursor-default">P</span>
                              <span className="cancel-tip-text">Paused — {pausedDate}</span>
                            </span>
                          )}
                          {(c as any).is26Week && (
                            <span className="shrink-0 text-[8px] font-bold text-emerald-300 bg-emerald-500/15 border border-emerald-400/30 rounded px-1 py-0.5 leading-none" title="26-week minimum — extra milestones at weeks 16, 20, 24">26 WK</span>
                          )}
                          {paymentType === 'upfront' && (
                            <span className="shrink-0 text-[8px] font-bold text-amber-300 bg-amber-500/15 border border-amber-400/30 rounded px-1 py-0.5 leading-none" title="Paid upfront — no subscription churn risk">UPFRONT</span>
                          )}
                        </div>
                      </td>
                      <td className="px-2 py-2 text-white/50">{c.coach || "—"}</td>
                      <td className="px-2 py-2 text-white/50">{c.sentToClient ? c.sentToClient.split("-").reverse().join("/") : "—"}</td>
                      <td className="text-center px-2 py-2">
                        {milestone ? (
                          <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${colors!.bg} ${colors!.border} border ${colors!.text}`}>
                            {c.weekNumber}
                          </span>
                        ) : (
                          <span className="text-white/50">{c.weekNumber}</span>
                        )}
                      </td>
                      {(history ?? []).map(h => {
                        const ratingEmoji = h.rating === "green" ? "🟢" : h.rating === "yellow" ? "🟡" : h.rating === "red" ? "🔴" : h.rating === "blue" ? "🔵" : null;
                        const past = (c.weekNumber ?? 0) >= h.week;
                        const mColors = MILESTONE_COLORS[h.week];
                        // Show the dot when a rating has been set OR the client was marked contacted
                        const hasData = !!(h.contactedAt || h.rating);
                        const isEditing = editing?.id === c.id && editing?.week === h.week;
                        // Wk 16/20/24 only apply to 26-week clients — blank cell for everyone else.
                        if (h.applies === false) return <td key={h.week} className="px-1 py-2" />;
                        return (
                          <td key={h.week} className="text-center px-1 py-2 max-w-[120px] align-top">
                            {isEditing ? (
                              <div className="flex flex-col items-center gap-1">
                                <div className="flex rounded-lg overflow-hidden border border-white/10">
                                  {([["blue", "🔵"], ["green", "🟢"], ["yellow", "🟡"], ["red", "🔴"]] as const).map(([val, emoji]) => (
                                    <button key={val}
                                      onClick={() => ratingMutation.mutate({ id: c.id, week: h.week, rating: val })}
                                      disabled={ratingMutation.isPending}
                                      className={`px-1 py-0.5 text-[10px] transition-colors ${h.rating === val
                                        ? val === "green" ? "bg-emerald-500/30" : val === "yellow" ? "bg-amber-500/30" : val === "red" ? "bg-red-500/30" : "bg-sky-500/30"
                                        : "bg-white/5 hover:bg-white/10 opacity-50 hover:opacity-100"}`}>
                                      {emoji}
                                    </button>
                                  ))}
                                </div>
                                <input type="text" defaultValue={h.notes || ""} placeholder="Note…" autoFocus
                                  onBlur={e => { const v = e.target.value; if (v !== (h.notes || "")) notesMutation.mutate({ id: c.id, week: h.week, notes: v }); }}
                                  onKeyDown={e => { if (e.key === "Enter") { (e.target as HTMLInputElement).blur(); setEditing(null); } if (e.key === "Escape") setEditing(null); }}
                                  className="w-[110px] px-1 py-0.5 rounded bg-white/5 border border-white/10 text-white/70 text-[9px] placeholder:text-white/20 focus:outline-none focus:border-violet-500/40" />
                                <button onClick={() => setEditing(null)} className="text-[8px] text-white/40 hover:text-white/80">done</button>
                              </div>
                            ) : (
                              <button onClick={() => setEditing({ id: c.id, week: h.week })}
                                title={`Set / edit Week ${h.week} rating + note`}
                                className="w-full rounded px-1 py-0.5 hover:bg-white/5 transition-colors cursor-pointer">
                                {hasData ? (
                                  <div className="flex flex-col items-center gap-0.5">
                                    <span className="text-[10px]">{ratingEmoji ?? "✓"}</span>
                                    {h.notes && (
                                      <span className={`text-[8px] leading-tight text-left w-full ${mColors?.text ?? "text-white/40"}`}>{h.notes}</span>
                                    )}
                                  </div>
                                ) : past ? (
                                  <span className="text-white/15 hover:text-white/50">—</span>
                                ) : (
                                  <span className="text-white/10 hover:text-white/40">·</span>
                                )}
                              </button>
                            )}
                          </td>
                        );
                      })}
                      {/* Current / general rating + note — not tied to any milestone week */}
                      {(() => {
                        const gRating = (c as any).generalRating as string | null;
                        const gNotes = (c as any).generalNotes as string | null;
                        const gEmoji = gRating === "green" ? "🟢" : gRating === "yellow" ? "🟡" : gRating === "red" ? "🔴" : gRating === "blue" ? "🔵" : null;
                        const gWeek = (c as any).generalWeek as number | null;
                        const gHasData = !!(gRating || gNotes);
                        const gEditing = editing?.id === c.id && editing?.week === 0;
                        return (
                          <td className="text-center px-1 py-2 max-w-[140px] align-top border-l border-white/[0.06]">
                            {gEditing ? (
                              <div className="flex flex-col items-center gap-1">
                                <div className="flex rounded-lg overflow-hidden border border-white/10">
                                  {([["blue", "🔵"], ["green", "🟢"], ["yellow", "🟡"], ["red", "🔴"]] as const).map(([val, emoji]) => (
                                    <button key={val}
                                      onClick={() => generalRatingMutation.mutate({ id: c.id, rating: val })}
                                      disabled={generalRatingMutation.isPending}
                                      className={`px-1 py-0.5 text-[10px] transition-colors ${gRating === val
                                        ? val === "green" ? "bg-emerald-500/30" : val === "yellow" ? "bg-amber-500/30" : val === "red" ? "bg-red-500/30" : "bg-sky-500/30"
                                        : "bg-white/5 hover:bg-white/10 opacity-50 hover:opacity-100"}`}>
                                      {emoji}
                                    </button>
                                  ))}
                                </div>
                                <input type="text" defaultValue={gNotes || ""} placeholder="Note…" autoFocus
                                  onBlur={e => { const v = e.target.value; if (v !== (gNotes || "")) generalNoteMutation.mutate({ id: c.id, notes: v }); }}
                                  onKeyDown={e => { if (e.key === "Enter") { (e.target as HTMLInputElement).blur(); setEditing(null); } if (e.key === "Escape") setEditing(null); }}
                                  className="w-[130px] px-1 py-0.5 rounded bg-white/5 border border-white/10 text-white/70 text-[9px] placeholder:text-white/20 focus:outline-none focus:border-violet-500/40" />
                                <div className="flex items-center gap-2">
                                  {gHasData && (
                                    <button onClick={() => { generalClearMutation.mutate({ id: c.id }); setEditing(null); }}
                                      disabled={generalClearMutation.isPending}
                                      className="text-[8px] text-red-300/70 hover:text-red-300">clear</button>
                                  )}
                                  <button onClick={() => setEditing(null)} className="text-[8px] text-white/40 hover:text-white/80">done</button>
                                </div>
                              </div>
                            ) : (
                              <button onClick={() => setEditing({ id: c.id, week: 0 })}
                                title="Set / edit a current rating + note (any time — not tied to a milestone week)"
                                className="w-full rounded px-1 py-0.5 hover:bg-white/5 transition-colors cursor-pointer">
                                {gHasData ? (
                                  <div className="flex flex-col items-center gap-0.5">
                                    <span className="text-[10px]">{gEmoji ?? "✓"}</span>
                                    {gNotes && (
                                      <span className="text-[8px] leading-tight text-left w-full text-white/50">{gNotes}</span>
                                    )}
                                    {gWeek != null && (
                                      <span className="text-[7px] uppercase tracking-wide text-emerald-300/50 w-full text-left">added wk {gWeek}</span>
                                    )}
                                  </div>
                                ) : (
                                  <span className="text-white/15 hover:text-white/50">＋</span>
                                )}
                              </button>
                            )}
                          </td>
                        );
                      })()}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="text-xs text-white/30 text-center">{filtered.length} clients</div>
        </div>
      </div>
    </DashboardLayout>
  );
}
