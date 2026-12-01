import { useState, useMemo } from "react";
import { trpc } from "@/lib/trpc";
import { useAuth } from "@/_core/hooks/useAuth";
import DashboardLayout from "@/components/DashboardLayout";
import { toast } from "sonner";
import { todayMelbourne } from "@/lib/utils";
import { useLocation } from "wouter";

const BOOL_FIELDS = [
  { key: "appInviteSent", label: "App Invite" },
  { key: "contractSent", label: "Contract" },
  { key: "mealPlan", label: "Meal Plan" },
] as const;

const BOOL_FIELDS_AFTER_VIDEO = [
  { key: "welcomeVideo", label: "Welcome Video" },
  { key: "subscription", label: "Subscription" },
] as const;

const DAY_OPTIONS = ["monday", "tuesday", "wednesday", "thursday", "friday"] as const;
const DAY_LABELS: Record<string, string> = { monday: "Monday", tuesday: "Tuesday", wednesday: "Wednesday", thursday: "Thursday", friday: "Friday" };

const COACH_COLORS: Record<string, string> = {
  Steve: "text-blue-600", Luke: "text-emerald-600", Kyah: "text-fuchsia-600",
  Rich: "text-violet-600", "Alex ": "text-amber-600", Alex: "text-amber-600",
};

// Alex is retired from new coach assignments — hide her from the onboarding coach
// dropdowns, but keep her selectable for clients already allocated to her so their
// existing coach still displays. (Handles the "Alex " trailing-space name in the DB.)
const isRetiredCoach = (name?: string | null) => (name ?? "").trim().toLowerCase().startsWith("alex");

const MONTH_COLORS = [
  "border-l-blue-400", "border-l-emerald-400", "border-l-violet-400", "border-l-pink-400",
  "border-l-cyan-400", "border-l-amber-400", "border-l-rose-400", "border-l-teal-400",
  "border-l-indigo-400", "border-l-orange-400", "border-l-fuchsia-400", "border-l-lime-400",
];
const MONTH_BAR_COLORS = [
  "bg-blue-100 text-blue-800", "bg-emerald-100 text-emerald-800", "bg-violet-100 text-violet-800", "bg-pink-100 text-pink-800",
  "bg-cyan-100 text-cyan-800", "bg-amber-100 text-amber-800", "bg-rose-100 text-rose-800", "bg-teal-100 text-teal-800",
  "bg-indigo-100 text-indigo-800", "bg-orange-100 text-orange-800", "bg-fuchsia-100 text-fuchsia-800", "bg-lime-100 text-lime-800",
];
// Lead source — where each client came from. For referrals, "Relation to client" =
// how the referrer knows the new client; "Referrer is" = the referrer's relationship to Databite.
const LEAD_SOURCES = [
  { key: "marketing", label: "Marketing", cls: "bg-orange-50 text-orange-700 border-orange-200", on: "bg-orange-500 text-white border-orange-500" },
  { key: "organic", label: "Organic", cls: "bg-lime-50 text-lime-700 border-lime-200", on: "bg-lime-600 text-white border-lime-600" },
  { key: "referral", label: "Referral", cls: "bg-teal-50 text-teal-700 border-teal-200", on: "bg-teal-600 text-white border-teal-600" },
  { key: "returning", label: "Returning", cls: "bg-indigo-50 text-indigo-700 border-indigo-200", on: "bg-indigo-600 text-white border-indigo-600" },
] as const;
type LeadSource = typeof LEAD_SOURCES[number]["key"];
const REFERRAL_RELATIONS = ["Friend", "Family", "Partner", "Work colleague", "Gym / training friend", "Other"];
const REFERRER_TYPES = ["Current client", "Past client", "Coach / staff", "Not a client"];

type ReferralData = { leadSource: LeadSource | ""; referredBy: string; referrerRelation: string; referrerType: string; returningFinishedAt: string };
const auDate = (d?: string | null) => (d ? d.split("-").reverse().join("/") : "");

function referralLabel(c: any): string {
  if (c?.leadSource !== "referral") return "";
  const who = c.referredBy || "Unknown";
  return c.referrerRelation ? `${who} (${c.referrerRelation})` : who;
}

const MONTH_NAMES = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];

type Tab = "onboarding" | "completed";

export default function Onboarding() {
  const { user } = useAuth();
  const [, navigate] = useLocation();
  if (user && user.role !== "admin") { navigate("/"); return null; }

  const [tab, setTab] = useState<Tab>("onboarding");
  const [search, setSearch] = useState("");
  const [showAddForm, setShowAddForm] = useState(false);
  const [videoAlertClient, setVideoAlertClient] = useState<{ id: number; name: string } | null>(null);
  const [videoAlertNote, setVideoAlertNote] = useState("");
  const [showAllMonths, setShowAllMonths] = useState(false);
  const [referralClient, setReferralClient] = useState<any | null>(null);

  const { data: onboardingClients, refetch: refetchOnboarding, isLoading: loadingOnboarding } = trpc.onboarding.list.useQuery({ status: "onboarding" });
  const { data: activeClients, refetch: refetchActive, isLoading: loadingActive } = trpc.onboarding.list.useQuery({ status: "completed" as any });
  const { data: allCoaches } = trpc.coaches.list.useQuery();
  const { data: salesStats } = trpc.onboarding.salesStats.useQuery();
  const coaches = allCoaches ?? [];

  const refetch = () => { refetchOnboarding(); refetchActive(); };

  const updateMutation = trpc.onboarding.update.useMutation({ onSuccess: () => refetch(), onError: (e) => toast.error(e.message) });
  const createMutation = trpc.onboarding.create.useMutation({ onSuccess: () => { refetch(); setShowAddForm(false); toast.success("Client added"); }, onError: (e) => toast.error(e.message) });
  const alertVideoMutation = trpc.onboarding.alertWelcomeVideo.useMutation({ onSuccess: () => { refetch(); toast.success("Alert sent to #onboarding-alerts"); }, onError: (e) => toast.error(e.message) });
  const undoVideoMutation = trpc.onboarding.undoVideoAlert.useMutation({ onSuccess: () => { refetch(); toast.success("Video alert undone"); }, onError: (e) => toast.error(e.message) });
  const finaliseMutation = trpc.onboarding.finalise.useMutation({ onSuccess: () => { refetch(); toast.success("Client finalised and moved to roster"); }, onError: (e) => toast.error(e.message) });
  const deleteMutation = trpc.onboarding.deleteClient.useMutation({ onSuccess: () => { refetch(); toast.success("Client deleted"); }, onError: (e) => toast.error(e.message) });

  const clients = tab === "onboarding" ? onboardingClients : activeClients;
  const isLoading = tab === "onboarding" ? loadingOnboarding : loadingActive;

  const filtered = useMemo(() => {
    if (!clients) return [];
    const today = todayMelbourne();
    let result = clients;
    if (search.trim()) {
      const q = search.toLowerCase();
      result = result.filter(c => c.clientName.toLowerCase().includes(q) || (c.coach ?? "").toLowerCase().includes(q) || (c.notes ?? "").toLowerCase().includes(q));
    }
    return [...result].sort((a, b) => {
      const aSent = !!a.videoAlertSentAt;
      const bSent = !!b.videoAlertSentAt;
      if (aSent !== bSent) return aSent ? -1 : 1;
      const aPending = !aSent && !!a.dateDue && a.dateDue <= today;
      const bPending = !bSent && !!b.dateDue && b.dateDue <= today;
      if (aPending !== bPending) return aPending ? -1 : 1;
      return (a.dateDue || "").localeCompare(b.dateDue || "");
    });
  }, [clients, search]);

  const groupedByMonth = useMemo(() => {
    if (tab !== "completed" || !filtered.length) return null;
    const groups: Record<string, typeof filtered> = {};
    for (const c of filtered) {
      const d = c.datePaid || c.sentToClient || "";
      const key = d ? d.slice(0, 7) : "unknown";
      if (!groups[key]) groups[key] = [];
      groups[key].push(c);
    }
    // Within each month, show most recently started first (Completed tab only — Onboarding tab keeps its own sort).
    for (const k of Object.keys(groups)) {
      groups[k].sort((a, b) => (b.sentToClient || "").localeCompare(a.sentToClient || ""));
    }
    return Object.entries(groups).sort((a, b) => b[0].localeCompare(a[0]));
  }, [filtered, tab]);


  const onUpdate = (id: number, field: string, value: any) => updateMutation.mutate({ id, [field]: value });

  if (!user) return null;

  return (
    <DashboardLayout>
      <div className="bg-[#fafafa] min-h-screen">
        <div className="w-full px-6 pt-20 pb-32">

          {/* Header */}
          <div className="flex items-center justify-between mb-6">
            <div className="flex items-center gap-5">
              <img src="/databite-logo-navy.svg" alt="databite" className="h-10" />
              <div className="h-10 w-px bg-gray-200" />
              <span className="text-3xl font-light text-gray-400 tracking-tight" style={{ fontFamily: "'Comfortaa', cursive" }}>Onboarding</span>
            </div>
            <div className="flex items-center gap-3">
              <div className="flex bg-gray-100 rounded-lg p-0.5">
                <button onClick={() => setTab("onboarding")}
                  className={`px-4 py-1.5 rounded-md text-xs font-semibold transition-all ${tab === "onboarding" ? "bg-white text-gray-900 shadow-sm" : "text-gray-400 hover:text-gray-600"}`}>
                  Onboarding{onboardingClients ? ` (${onboardingClients.length})` : ""}
                </button>
                <button onClick={() => setTab("completed")}
                  className={`px-4 py-1.5 rounded-md text-xs font-semibold transition-all ${tab === "completed" ? "bg-white text-gray-900 shadow-sm" : "text-gray-400 hover:text-gray-600"}`}>
                  Completed{activeClients ? ` (${activeClients.length})` : ""}
                </button>
              </div>
              {tab === "onboarding" && (
                <button onClick={() => setShowAddForm(!showAddForm)}
                  className="px-4 py-2 rounded-lg bg-violet-600 text-white text-xs font-semibold hover:bg-violet-700 transition-colors shadow-sm">
                  + Add Client
                </button>
              )}
            </div>
          </div>

          {/* Search */}
          <div className="mb-4">
            <input type="text" placeholder="Search by name, coach, or notes..." value={search} onChange={e => setSearch(e.target.value)}
              className="w-full max-w-md px-4 py-2 rounded-lg bg-white border border-gray-200 text-gray-900 text-sm placeholder:text-gray-300 focus:outline-none focus:border-violet-400 focus:ring-1 focus:ring-violet-400/30 shadow-sm" />
          </div>

          {/* Add client modal */}
          {showAddForm && tab === "onboarding" && (
            <div className="fixed inset-0 z-50 flex items-center justify-center">
              <div className="absolute inset-0 bg-black/40 backdrop-blur-sm" onClick={() => setShowAddForm(false)} />
              <div className="relative bg-white rounded-2xl border border-gray-200 shadow-2xl p-6 w-full max-w-lg mx-4">
                <h3 className="text-base font-bold text-gray-800 mb-4">New Client</h3>
                <AddClientForm coaches={coaches} onSubmit={data => createMutation.mutate(data)} onCancel={() => setShowAddForm(false)} isPending={createMutation.isPending} />
              </div>
            </div>
          )}

          {/* Video alert modal with note */}
          {videoAlertClient && (
            <div className="fixed inset-0 z-50 flex items-center justify-center">
              <div className="absolute inset-0 bg-black/40 backdrop-blur-sm" onClick={() => setVideoAlertClient(null)} />
              <div className="relative bg-white rounded-2xl border border-gray-200 shadow-2xl p-6 w-full max-w-md mx-4">
                <h3 className="text-base font-bold text-gray-800 mb-1">Send welcome video alert</h3>
                <p className="text-sm text-gray-500 mb-4">This will notify Rich to record a welcome video for <strong>{videoAlertClient.name}</strong>.</p>
                <textarea
                  value={videoAlertNote}
                  onChange={e => setVideoAlertNote(e.target.value)}
                  placeholder="Add a note..."
                  rows={3}
                  className="w-full px-3 py-2 rounded-lg border border-gray-200 text-sm text-gray-700 placeholder:text-gray-400 focus:outline-none focus:border-violet-400 mb-4 resize-none"
                />
                <div className="flex justify-end gap-2">
                  <button onClick={() => setVideoAlertClient(null)}
                    className="px-4 py-2 rounded-lg text-sm font-medium text-gray-500 hover:bg-gray-100 transition-colors">Cancel</button>
                  <button onClick={() => { alertVideoMutation.mutate({ id: videoAlertClient.id, note: videoAlertNote.trim() || undefined }); setVideoAlertClient(null); }}
                    className="px-4 py-2 rounded-lg text-sm font-semibold text-white bg-violet-600 hover:bg-violet-700 transition-colors">Send Alert</button>
                </div>
              </div>
            </div>
          )}

          {/* Referral editor modal */}
          {referralClient && (
            <div className="fixed inset-0 z-50 flex items-center justify-center">
              <div className="absolute inset-0 bg-black/40 backdrop-blur-sm" onClick={() => setReferralClient(null)} />
              <div className="relative bg-white rounded-2xl border border-gray-200 shadow-2xl p-6 w-full max-w-md mx-4">
                <h3 className="text-base font-bold text-gray-800 mb-4">Source: {referralClient.clientName}</h3>
                <ReferralEditor
                  initial={{
                    leadSource: referralClient.leadSource || "",
                    referredBy: referralClient.referredBy || "",
                    referrerRelation: referralClient.referrerRelation || "",
                    referrerType: referralClient.referrerType || "",
                    returningFinishedAt: referralClient.returningFinishedAt || "",
                  }}
                  onCancel={() => setReferralClient(null)}
                  onSave={(r) => {
                    updateMutation.mutate({
                      id: referralClient.id,
                      leadSource: r.leadSource || null,
                      ...(r.leadSource === "referral" ? {
                        referredBy: r.referredBy || null,
                        referrerRelation: r.referrerRelation || null,
                        referrerType: r.referrerType || null,
                      } : {}),
                      ...(r.leadSource === "returning" ? { returningFinishedAt: r.returningFinishedAt || null } : {}),
                    });
                    setReferralClient(null);
                  }} />
              </div>
            </div>
          )}

          {/* Sales summary */}
          {tab === "completed" && salesStats && salesStats.length > 0 && (
            <div className="bg-white rounded-xl border border-gray-200 shadow-sm overflow-x-auto -mx-6 px-0 sm:mx-0 mb-4">
              <table className="text-xs whitespace-nowrap w-full">
                <thead>
                  <tr className="bg-gray-50 border-b border-gray-200">
                    <th className="text-left px-4 py-2.5 font-semibold text-gray-500 uppercase tracking-wider text-[10px]">Month</th>
                    <th className="text-center px-3 py-2.5 font-semibold text-gray-500 uppercase tracking-wider text-[10px] border-l border-gray-200">Total</th>
                    <th className="text-center px-3 py-2.5 font-semibold text-pink-500 uppercase tracking-wider text-[10px] border-l border-gray-200 bg-pink-50/40">Suzie</th>
                    <th className="text-center px-3 py-2.5 font-semibold text-sky-500 uppercase tracking-wider text-[10px] border-l border-gray-200 bg-sky-50/40">Alix</th>
                    {LEAD_SOURCES.map(ls => (
                      <th key={ls.key} className="text-center px-3 py-2.5 font-semibold text-gray-500 uppercase tracking-wider text-[10px] border-l border-gray-200">{ls.label}</th>
                    ))}
                    <th className="text-left px-3 py-2.5 font-semibold text-teal-600 uppercase tracking-wider text-[10px] border-l border-gray-200 bg-teal-50/40">Referred by</th>
                  </tr>
                </thead>
                <tbody>
                  {salesStats.slice(0, showAllMonths ? undefined : 5).map((row: any, idx: number) => {
                    const [y, m] = row.month.split("-");
                    const mi = parseInt(m) - 1;
                    return (
                      <tr key={row.month} className={`${idx % 2 === 0 ? "bg-white" : "bg-gray-50/50"} border-b border-gray-100 border-l-4 ${MONTH_COLORS[mi % 12]}`}>
                        <td className="px-4 py-2 font-semibold text-gray-800">{MONTH_NAMES[mi]} {y}</td>
                        <td className="text-center px-3 py-2 font-bold text-gray-900 text-sm border-l border-gray-100">{row.total}</td>
                        <td className="text-center px-3 py-2 font-semibold text-pink-600 border-l border-gray-100 bg-pink-50/20">{row.bySeller?.Suzie || "—"}</td>
                        <td className="text-center px-3 py-2 font-semibold text-sky-600 border-l border-gray-100 bg-sky-50/20">{row.bySeller?.Alix || "—"}</td>
                        {LEAD_SOURCES.map(ls => (
                          <td key={ls.key} className="text-center px-3 py-2 font-semibold text-gray-700 border-l border-gray-100">{row.bySource?.[ls.key] || "—"}</td>
                        ))}
                        <td className="px-3 py-2 border-l border-gray-100 bg-teal-50/20 text-[10px] text-teal-700 whitespace-normal">
                          {row.referrals?.length
                            ? row.referrals.map((r: any) => `${r.client} ← ${r.referredBy || "?"}`).join(", ")
                            : <span className="text-gray-300">—</span>}
                        </td>
                      </tr>
                    );
                  })}
                  {salesStats.length > 5 && (
                    <tr>
                      <td colSpan={9} className="text-center py-2">
                        <button onClick={() => setShowAllMonths(!showAllMonths)}
                          className="text-[10px] font-semibold text-violet-600 hover:text-violet-800 transition-colors">
                          {showAllMonths ? "Show less" : `Show all ${salesStats.length} months`}
                        </button>
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          )}

          {/* Referrals by referrer (per year) */}
          {tab === "completed" && salesStats && <ReferralSummary salesStats={salesStats as any[]} />}

          {/* Content */}
          {isLoading ? (
            <div className="text-center text-gray-400 py-16">Loading...</div>
          ) : filtered.length === 0 ? (
            <div className="text-center text-gray-400 py-16">{tab === "onboarding" ? "No clients in onboarding." : "No completed clients yet."}</div>
          ) : tab === "onboarding" ? (
            <div className="bg-white rounded-xl border border-gray-300 shadow-sm overflow-x-auto -mx-6 px-0 sm:mx-0">
              <table className="text-xs whitespace-nowrap border-collapse" style={{ width: "max-content", minWidth: "100%" }}>
                <thead>
                  <tr className="bg-gray-100 border-b-2 border-gray-300">
                    <th className="w-[50px] border-r border-gray-200" />
                    <th className="text-left px-4 py-3 font-bold text-gray-700 text-[11px] border-r border-gray-200 w-[180px]">Client</th>
                    <th className="text-center px-4 py-3 font-bold text-gray-700 text-[11px] border-r border-gray-200 w-[120px]">Date Paid</th>
                    <th className="text-center px-4 py-3 font-bold text-gray-700 text-[11px] border-r border-gray-200 w-[120px]">Due Date</th>
                    <th className="text-center px-4 py-3 font-bold text-gray-700 text-[11px] border-r border-gray-200 w-[120px]">Photos</th>
                    {BOOL_FIELDS.map(f => <th key={f.key} className="text-center px-4 py-3 font-bold text-gray-700 text-[11px] border-r border-gray-200 w-[90px]">{f.label}</th>)}
                    <th className="text-center px-4 py-3 font-bold text-gray-700 text-[11px] border-r border-gray-200 w-[90px]">Training</th>
                    <th className="text-center px-4 py-3 font-bold text-gray-700 text-[11px] border-r border-gray-200 w-[70px]">Video</th>
                    {BOOL_FIELDS_AFTER_VIDEO.map(f => <th key={f.key} className="text-center px-4 py-3 font-bold text-gray-700 text-[11px] border-r border-gray-200 w-[100px]">{f.label}</th>)}
                    <th className="text-center px-4 py-3 font-bold text-gray-700 text-[11px] border-r border-gray-200 w-[80px]">Sent</th>
                    <th className="text-center px-4 py-3 font-bold text-gray-700 text-[11px] border-r border-gray-200 w-[120px]">Coach</th>
                    <th className="text-center px-4 py-3 font-bold text-gray-700 text-[11px] border-r border-gray-200 w-[120px]">Day</th>
                    <th className="text-center px-4 py-3 font-bold text-gray-700 text-[11px] border-r border-gray-200 w-[90px]">Type</th>
                    <th className="text-center px-4 py-3 font-bold text-gray-700 text-[11px] border-r border-gray-200 w-[110px]">Sale</th>
                    <th className="text-center px-4 py-3 font-bold text-gray-700 text-[11px] border-r border-gray-200 w-[160px]">Source</th>
                    <th className="text-left px-4 py-3 font-bold text-gray-700 text-[11px] border-r border-gray-200 w-[280px]">Notes</th>
                    <th className="text-center px-4 py-3 font-bold text-gray-700 text-[11px] w-[80px]">Finalise</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((client, idx) => {
                    const today = todayMelbourne();
                    const isPending = !!client.dateDue && client.dateDue <= today && !client.videoAlertSentAt;
                    return (
                    <OnboardingRow key={client.id} client={client} coaches={coaches} idx={idx} isPending={isPending}
                      onUpdate={(f, v) => onUpdate(client.id, f, v)}
                      onEditReferral={() => setReferralClient(client)}
                      onAlertVideo={() => { setVideoAlertClient({ id: client.id, name: client.clientName }); setVideoAlertNote(""); }}
                      onUndoVideo={() => { if (confirm(`Undo video alert for ${client.clientName}?`)) undoVideoMutation.mutate({ id: client.id }); }}
                      onDelete={() => { if (confirm(`Delete ${client.clientName}? This cannot be undone.`)) deleteMutation.mutate({ id: client.id }); }}
                      onFinalise={(cid, cn, d, pt, uw) => finaliseMutation.mutate({ id: client.id, coachId: cid, coachName: cn, dayOfWeek: d as any, paymentType: pt, upfrontWeeks: uw })} />
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <CompletedTable
              groupedByMonth={groupedByMonth!}
              coaches={coaches}
              onUpdateCoach={(id, c) => updateMutation.mutate({ id, coach: c })}
              onUpdatePaymentType={(id, pt) => updateMutation.mutate({ id, paymentType: pt as any })}
              onUpdateName={(id, name) => updateMutation.mutate({ id, clientName: name })}
              onEditReferral={(c) => setReferralClient(c)}
            />
          )}

          <div className="text-xs text-gray-300 text-center mt-6">{filtered.length} client{filtered.length !== 1 ? "s" : ""}</div>
        </div>
      </div>
    </DashboardLayout>
  );
}

function OnboardingRow({ client, coaches, idx, isPending, onUpdate, onEditReferral, onAlertVideo, onUndoVideo, onDelete, onFinalise }: {
  client: any; coaches: Array<{ id: number; name: string }>; idx: number; isPending: boolean;
  onUpdate: (field: string, value: any) => void; onEditReferral: () => void; onAlertVideo: () => void; onUndoVideo: () => void; onDelete: () => void;
  onFinalise: (coachId: number, coachName: string, day: string, paymentType: "subscription" | "upfront", upfrontWeeks?: number) => void;
}) {
  const videoSent = !!client.videoAlertSentAt;
  const selectedDay = client.assignedDay || "";
  const paymentType = client.paymentType || "subscription";
  const coach = coaches.find(c => c.name === client.coach);
  const canFinalise = client.coach && selectedDay && coach;
  const [editingName, setEditingName] = useState(false);
  const [nameValue, setNameValue] = useState(client.clientName);
  const [localBools, setLocalBools] = useState<Record<string, boolean>>({});

  const getBool = (key: string) => localBools[key] ?? client[key];
  const toggleBool = (key: string) => {
    const newVal = !getBool(key);
    // 26-week clients are on a non-standard $99/wk subscription — warn before ticking the subscription column
    if (key === "subscription" && newVal && /\b26\s*wk\b/i.test(client.clientName || "")) {
      if (!window.confirm("Remember, 26-week subscription, $99 per week. Double check this.")) {
        return;
      }
    }
    setLocalBools(prev => ({ ...prev, [key]: newVal }));
    onUpdate(key, newVal);
  };

  const rowBg = isPending ? "bg-orange-100/60" : videoSent ? "bg-sky-100/60" : idx % 2 === 0 ? "bg-white" : "bg-gray-50/70";
  const rowBorder = isPending ? "border-l-4 border-l-orange-500" : videoSent ? "border-l-4 border-l-sky-400" : "";
  const cellBorder = "border-r border-gray-200";

  return (
    <tr className={`${rowBg} ${rowBorder} border-b border-gray-200 ${isPending || videoSent ? "" : "hover:bg-violet-100/70"} transition-colors group`}>
      {/* Delete + Edit */}
      <td className={`pl-2 py-2.5 ${cellBorder}`}>
        <div className="flex items-center gap-0.5">
          <button onClick={onDelete} className="w-5 h-5 rounded text-gray-300 hover:text-red-500 hover:bg-red-50 transition-colors opacity-0 group-hover:opacity-100 text-[10px] font-bold">✕</button>
          <button onClick={() => { setNameValue(client.clientName); setEditingName(true); }} className="w-5 h-5 rounded text-gray-300 hover:text-violet-500 hover:bg-violet-50 transition-colors opacity-0 group-hover:opacity-100 text-[10px]">✎</button>
        </div>
      </td>
      {/* Name */}
      <td className={`px-3 py-2.5 font-semibold text-gray-800 text-[11px] ${cellBorder}`}>
        {editingName ? (
          <input autoFocus value={nameValue} onChange={e => setNameValue(e.target.value)}
            onBlur={() => { const v = nameValue.trim(); if (v && v !== client.clientName) onUpdate("clientName", v); setEditingName(false); }}
            onKeyDown={e => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); if (e.key === "Escape") setEditingName(false); }}
            className="w-full px-1.5 py-0.5 rounded border border-violet-300 text-gray-800 text-[11px] font-semibold focus:outline-none focus:border-violet-500 bg-white" />
        ) : client.clientName}
      </td>
      {/* Dates */}
      {(["datePaid", "dateDue", "requestedPhotos"] as const).map(field => (
        <td key={field} className={`px-2 py-1.5 ${cellBorder}`}>
          <input type="date" value={client[field] || ""} onChange={e => onUpdate(field, e.target.value || null)}
            onClick={e => (e.target as HTMLInputElement).showPicker?.()}
            className={`w-full px-1.5 py-1 rounded border border-gray-200 text-gray-700 text-[11px] focus:outline-none focus:border-violet-400 bg-transparent cursor-pointer hover:bg-gray-50 ${!client[field] ? "date-empty" : ""}`} />
        </td>
      ))}
      {/* Bool checklist */}
      {BOOL_FIELDS.map(f => (
        <td key={f.key} className={`text-center px-2 py-2.5 ${cellBorder}`}>
          <button onClick={() => toggleBool(f.key)}
            className={`w-6 h-6 rounded text-[10px] font-bold transition-all ${getBool(f.key)
              ? "bg-emerald-100 text-emerald-600 border border-emerald-300" : "bg-red-50 border border-red-300 text-transparent hover:border-red-400"}`}>
            ✓
          </button>
        </td>
      ))}
      {/* Training */}
      <td className={`text-center px-2 py-1.5 ${cellBorder}`}>
        {(() => {
          const val = localBools.training !== undefined ? localBools.training : client.training;
          const display = val === 1 ? "yes" : val === 2 ? "no" : "";
          const bg = val === 1 ? "bg-emerald-50 border-emerald-300 text-emerald-700"
            : val === 2 ? "bg-red-50 border-red-300 text-red-600"
            : "bg-transparent border-gray-200 text-gray-400";
          return (
            <select value={display} onChange={e => { const v = e.target.value === "yes" ? 1 : e.target.value === "no" ? 2 : 0; setLocalBools(prev => ({ ...prev, training: v })); onUpdate("training", v); }}
              className={`w-full px-2 py-1.5 rounded border text-xs font-semibold focus:outline-none ${bg}`}>
              <option value="">—</option>
              <option value="yes">Yes</option>
              <option value="no">No</option>
            </select>
          );
        })()}
      </td>
      {/* Video */}
      <td className={`text-center px-2 py-2.5 ${cellBorder}`}>
        <button onClick={() => {
          if (videoSent) { onUndoVideo(); return; }
          if (!client.coach) { toast.error("Please select a coach first"); return; }
          onAlertVideo();
        }}
          className={`w-6 h-6 rounded text-[10px] transition-all ${videoSent
            ? "bg-emerald-100 text-emerald-600 border border-emerald-300 hover:bg-red-400" : "bg-fuchsia-100 border border-fuchsia-200 text-fuchsia-500 hover:bg-fuchsia-200"}`}>
          🎬
        </button>
      </td>
      {/* Bool after video */}
      {BOOL_FIELDS_AFTER_VIDEO.map(f => (
        <td key={f.key} className={`text-center px-2 py-2.5 ${cellBorder}`}>
          <button onClick={() => toggleBool(f.key)}
            className={`w-6 h-6 rounded text-[10px] font-bold transition-all ${getBool(f.key)
              ? "bg-emerald-100 text-emerald-600 border border-emerald-300" : "bg-red-50 border border-red-300 text-transparent hover:border-red-400"}`}>
            ✓
          </button>
        </td>
      ))}
      {/* Sent to Client */}
      <td className={`text-center px-2 py-2.5 ${cellBorder}`}>
        {(() => {
          const val = client.sentToClient;
          const auDate = val ? `${val.slice(8)}/${val.slice(5,7)}` : null;
          return (
            <button onClick={() => onUpdate("sentToClient", val ? null : todayMelbourne())}
              className={`px-2 py-1 rounded text-[10px] font-medium transition-all ${val
                ? "bg-emerald-100 text-emerald-600 border border-emerald-300" : "bg-red-50 border border-red-300 text-red-400 hover:border-red-400"}`}>
              {auDate || "—"}
            </button>
          );
        })()}
      </td>
      {/* Coach */}
      <td className={`px-2 py-1.5 ${cellBorder}`}>
        {(() => {
          const bg = client.coach === "Steve" ? "bg-blue-50 border-blue-200 text-blue-700"
            : client.coach === "Luke" ? "bg-emerald-50 border-emerald-200 text-emerald-700"
            : client.coach === "Kyah" ? "bg-fuchsia-50 border-fuchsia-200 text-fuchsia-700"
            : client.coach === "Rich" ? "bg-violet-50 border-violet-200 text-violet-700"
            : client.coach?.startsWith("Alex") ? "bg-amber-50 border-amber-200 text-amber-700"
            : "bg-transparent border-gray-200 text-gray-400";
          return (
            <select value={client.coach || ""} onChange={e => onUpdate("coach", e.target.value || null)}
              className={`w-full px-2 py-1.5 rounded border text-xs font-semibold focus:outline-none focus:border-violet-400 ${bg}`}>
              <option value="">—</option>
              {coaches.filter(c => !isRetiredCoach(c.name) || c.name === client.coach).map(c => <option key={c.id} value={c.name}>{c.name}</option>)}
            </select>
          );
        })()}
      </td>
      {/* Day */}
      <td className={`px-2 py-1.5 ${cellBorder}`}>
        <select value={selectedDay} onChange={e => onUpdate("assignedDay", e.target.value || null)}
          className="w-full px-2 py-1.5 rounded border border-gray-200 text-gray-700 text-xs focus:outline-none focus:border-violet-400 bg-transparent">
          <option value="">—</option>
          {DAY_OPTIONS.map(d => <option key={d} value={d}>{DAY_LABELS[d]}</option>)}
        </select>
      </td>
      {/* Type */}
      <td className={`text-center px-2 py-2.5 ${cellBorder}`}>
        <button onClick={() => {
            const newType = paymentType === "subscription" ? "upfront" : "subscription";
            onUpdate("paymentType", newType);
            if (newType === "upfront" && !client.subscription) onUpdate("subscription", true);
          }}
          className={`px-2.5 py-1 rounded text-[10px] font-bold transition-all whitespace-nowrap ${paymentType === "upfront"
            ? "bg-cyan-100 text-cyan-600 border border-cyan-300" : "bg-violet-100 text-violet-600 border border-violet-200"}`}>
          {paymentType === "upfront" ? "Upfront" : "Sub"}
        </button>
      </td>
      {/* Sale */}
      <td className={`text-center px-2 py-1.5 ${cellBorder}`}>
        <select value={client.salesPerson || ""} onChange={e => onUpdate("salesPerson", e.target.value || null)}
          className={`w-full px-2 py-1.5 rounded text-xs font-semibold focus:outline-none border ${
            client.salesPerson === "Suzie" ? "bg-pink-50 border-pink-200 text-pink-600"
            : client.salesPerson === "Alix" ? "bg-sky-50 border-sky-200 text-sky-600"
            : "bg-transparent border-gray-200 text-gray-400"}`}>
          <option value="">—</option>
          <option value="Suzie">Suzie</option>
          {client.salesPerson === "Alix" && <option value="Alix">Alix</option>}
        </select>
      </td>
      {/* Referral */}
      <td className={`text-center px-2 py-1.5 ${cellBorder}`}>
        <ReferralCell client={client} onEdit={onEditReferral} />
      </td>
      {/* Notes */}
      <td className={`px-2 py-1.5 ${cellBorder}`}>
        <input type="text" defaultValue={client.notes || ""} placeholder="..."
          onBlur={e => { const v = e.target.value || null; if (v !== (client.notes || null)) onUpdate("notes", v); }}
          onKeyDown={e => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
          className="w-full px-1.5 py-1 rounded border border-gray-200 text-gray-600 text-[11px] placeholder:text-gray-300 focus:outline-none focus:border-violet-400 bg-transparent" />
      </td>
      {/* Finalise */}
      <td className="px-2 py-2">
        <button disabled={!canFinalise}
          onClick={() => { if (canFinalise) onFinalise(coach!.id, coach!.name, selectedDay, paymentType as any, paymentType === "upfront" ? 14 : undefined); }}
          className="px-2.5 py-1 rounded-md bg-emerald-100 text-emerald-600 border border-emerald-300 text-[9px] font-semibold hover:bg-emerald-200 transition-colors disabled:bg-gray-200 disabled:text-gray-400 disabled:border-gray-200 whitespace-nowrap">
          Finalise
        </button>
      </td>
    </tr>
  );
}

function CompletedTable({ groupedByMonth, coaches, onUpdateCoach, onUpdatePaymentType, onUpdateName, onEditReferral }: {
  groupedByMonth: [string, any[]][];
  coaches: Array<{ id: number; name: string }>;
  onUpdateCoach: (id: number, coach: string) => void;
  onUpdatePaymentType: (id: number, pt: "subscription" | "upfront") => void;
  onUpdateName: (id: number, name: string) => void;
  onEditReferral: (client: any) => void;
}) {
  return (
    <div className="bg-white rounded-xl border border-gray-200 shadow-sm overflow-x-auto -mx-6 px-0 sm:mx-0">
      <table className="text-xs whitespace-nowrap min-w-[700px] w-full">
        <thead>
          <tr className="bg-gray-50 border-b border-gray-200">
            <th className="text-left px-3 py-2 font-semibold text-gray-500 uppercase tracking-wider text-[10px]">Client</th>
            <th className="text-center px-2 py-2 font-semibold text-gray-500 uppercase tracking-wider text-[10px]">Sale</th>
            <th className="text-center px-2 py-2 font-semibold text-gray-500 uppercase tracking-wider text-[10px]">Source</th>
            <th className="text-left px-2 py-2 font-semibold text-gray-500 uppercase tracking-wider text-[10px]">Paid</th>
            <th className="text-left px-2 py-2 font-semibold text-gray-500 uppercase tracking-wider text-[10px]">Due</th>
            <th className="text-left px-2 py-2 font-semibold text-gray-500 uppercase tracking-wider text-[10px]">Started</th>
            <th className="text-left px-2 py-2 font-semibold text-gray-500 uppercase tracking-wider text-[10px]">Coach</th>
            <th className="text-center px-2 py-2 font-semibold text-gray-500 uppercase tracking-wider text-[10px]">Type</th>
            <th className="text-left px-2 py-2 font-semibold text-gray-500 uppercase tracking-wider text-[10px]">Notes</th>
          </tr>
        </thead>
        <tbody>
          {groupedByMonth.map(([monthKey, monthClients]) => {
            const mi = monthKey === "unknown" ? -1 : parseInt(monthKey.slice(5, 7)) - 1;
            const monthLabel = mi >= 0 ? `${MONTH_NAMES[mi]} ${monthKey.slice(0, 4)}` : "Unknown";
            const barColor = mi >= 0 ? MONTH_BAR_COLORS[mi % 12] : "bg-gray-100 text-gray-800";
            const borderColor = mi >= 0 ? MONTH_COLORS[mi % 12] : "";
            return [
              <tr key={`header-${monthKey}`}>
                <td colSpan={9} className={`px-4 py-2 font-bold text-xs ${barColor}`}>
                  {monthLabel} <span className="font-medium ml-1 opacity-70">({monthClients.length})</span>
                </td>
              </tr>,
              ...monthClients.map((c: any, idx: number) => (
                <tr key={c.id} className={`${idx % 2 === 0 ? "bg-white" : "bg-gray-50/50"} border-b border-gray-100 border-l-4 ${borderColor} hover:bg-violet-100/80 transition-colors`}>
                  <td className="px-3 py-2">
                    <EditableName initial={c.clientName} onSave={(name) => onUpdateName(c.id, name)} />
                  </td>
                  <td className="text-center px-2 py-2">
                    <span className={`text-[10px] font-semibold ${c.salesPerson === "Suzie" ? "text-pink-600" : c.salesPerson === "Alix" ? "text-sky-600" : "text-gray-300"}`}>{c.salesPerson || "—"}</span>
                  </td>
                  <td className="text-center px-2 py-2">
                    <ReferralCell client={c} onEdit={() => onEditReferral(c)} />
                  </td>
                  <td className="px-2 py-2 text-gray-500 text-[10px]">{c.datePaid ? c.datePaid.split("-").reverse().join("/") : "—"}</td>
                  <td className="px-2 py-2 text-gray-500 text-[10px]">{c.dateDue ? c.dateDue.split("-").reverse().join("/") : "—"}</td>
                  <td className="px-2 py-2 text-gray-500 text-[10px]">{c.sentToClient ? c.sentToClient.split("-").reverse().join("/") : "—"}</td>
                  <td className="px-2 py-2">
                    <select
                      value={c.coach || ""}
                      onChange={e => onUpdateCoach(c.id, e.target.value)}
                      className={`text-[11px] font-semibold bg-transparent border border-gray-200 rounded px-1.5 py-0.5 focus:outline-none focus:border-violet-400 ${COACH_COLORS[c.coach] || "text-gray-400"}`}
                      title="Change coach">
                      <option value="">—</option>
                      {coaches.filter(co => !isRetiredCoach(co.name) || co.name === c.coach).map(co => <option key={co.id} value={co.name}>{co.name}</option>)}
                    </select>
                  </td>
                  <td className="text-center px-2 py-2">
                    <select
                      value={c.paymentType || "subscription"}
                      onChange={e => onUpdatePaymentType(c.id, e.target.value as "subscription" | "upfront")}
                      className={`text-[10px] font-bold rounded px-1.5 py-0.5 focus:outline-none focus:border-violet-400 border ${c.paymentType === "upfront" ? "bg-amber-100 text-amber-700 border-amber-300" : "bg-gray-100 text-gray-600 border-gray-200"}`}
                      title="Change payment type">
                      <option value="subscription">Sub</option>
                      <option value="upfront">Upfront</option>
                    </select>
                  </td>
                  <td className="px-2 py-2 text-gray-400 text-[10px]">{c.notes || ""}</td>
                </tr>
              )),
            ];
          })}
        </tbody>
      </table>
    </div>
  );
}

function EditableName({ initial, onSave }: { initial: string; onSave: (name: string) => void }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(initial);
  if (editing) {
    return (
      <input
        autoFocus
        value={value}
        onChange={e => setValue(e.target.value)}
        onBlur={() => { const v = value.trim(); if (v && v !== initial) onSave(v); setEditing(false); }}
        onKeyDown={e => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); if (e.key === "Escape") { setValue(initial); setEditing(false); } }}
        className="w-full px-1.5 py-0.5 rounded border border-violet-300 text-gray-800 text-[11px] font-semibold focus:outline-none focus:border-violet-500 bg-white" />
    );
  }
  return (
    <button onClick={() => { setValue(initial); setEditing(true); }}
      className="font-semibold text-gray-800 text-[11px] text-left hover:text-violet-600 transition-colors" title="Click to rename">
      {initial}
    </button>
  );
}

function AddClientForm({ coaches, onSubmit, onCancel, isPending }: {
  coaches: Array<{ id: number; name: string }>;
  onSubmit: (data: { clientName: string; datePaid?: string; dateDue?: string; salesPerson?: string; paymentType?: string; coach?: string;
    leadSource?: LeadSource; returningFinishedAt?: string; referredBy?: string; referrerRelation?: string; referrerType?: string }) => void;
  onCancel: () => void;
  isPending: boolean;
}) {
  const [name, setName] = useState("");
  const [datePaid, setDatePaid] = useState("");
  const [dateDue, setDateDue] = useState("");
  const [salesPerson, setSalesPerson] = useState("Suzie");
  const [paymentType, setPaymentType] = useState("subscription");
  const [coach, setCoach] = useState("");
  const [referral, setReferral] = useState<ReferralData>({ leadSource: "", referredBy: "", referrerRelation: "", referrerType: "", returningFinishedAt: "" });

  const inputCls = "px-3 py-2 rounded-lg bg-white border border-gray-200 text-gray-900 text-sm focus:outline-none focus:border-violet-400 focus:ring-1 focus:ring-violet-400/30";
  const labelCls = "text-[10px] text-gray-500 font-semibold uppercase tracking-wider";

  return (
    <div className="grid grid-cols-3 gap-3">
      <input placeholder="Client Name *" value={name} onChange={e => setName(e.target.value)}
        className={`col-span-3 ${inputCls}`} />
      <label className="flex flex-col gap-1"><span className={labelCls}>Date Paid</span>
        <input type="date" value={datePaid} onChange={e => setDatePaid(e.target.value)} onClick={e => (e.target as HTMLInputElement).showPicker?.()} className={`${inputCls} cursor-pointer`} />
      </label>
      <label className="flex flex-col gap-1"><span className={labelCls}>Date Due</span>
        <input type="date" value={dateDue} onChange={e => setDateDue(e.target.value)} onClick={e => (e.target as HTMLInputElement).showPicker?.()} className={`${inputCls} cursor-pointer`} />
      </label>
      <label className="flex flex-col gap-1"><span className={labelCls}>Sale By</span>
        <select value={salesPerson} onChange={e => setSalesPerson(e.target.value)} className={inputCls}>
          <option value="">—</option><option value="Suzie">Suzie</option>
        </select>
      </label>
      <label className="flex flex-col gap-1"><span className={labelCls}>Payment Type</span>
        <select value={paymentType} onChange={e => setPaymentType(e.target.value)} className={inputCls}>
          <option value="subscription">Subscription</option><option value="upfront">Upfront</option>
        </select>
      </label>
      <label className="flex flex-col gap-1"><span className={labelCls}>Coach</span>
        <select value={coach} onChange={e => setCoach(e.target.value)} className={inputCls}>
          <option value="">—</option>
          {coaches.filter(c => !isRetiredCoach(c.name)).map(c => <option key={c.id} value={c.name}>{c.name}</option>)}
        </select>
      </label>
      <div className="col-span-3 border-t border-gray-100 pt-3">
        <ReferralFields value={referral} onChange={setReferral} inputCls={inputCls} labelCls={labelCls} />
      </div>
      <div className="col-span-3 flex gap-2 justify-end pt-1">
        <button onClick={onCancel} className="px-4 py-2 text-sm text-gray-400 hover:text-gray-600 transition-colors">Cancel</button>
        <button onClick={() => name.trim() && onSubmit({ clientName: name.trim(), datePaid: datePaid || undefined, dateDue: dateDue || undefined, salesPerson: salesPerson || undefined, paymentType: paymentType || undefined, coach: coach || undefined,
          ...(referral.leadSource ? { leadSource: referral.leadSource } : {}),
          ...(referral.leadSource === "returning" && referral.returningFinishedAt ? { returningFinishedAt: referral.returningFinishedAt } : {}),
          ...(referral.leadSource === "referral" ? { referredBy: referral.referredBy.trim() || undefined, referrerRelation: referral.referrerRelation.trim() || undefined, referrerType: referral.referrerType || undefined } : {}) })}
          disabled={!name.trim() || isPending}
          className="px-5 py-2 rounded-lg bg-violet-600 text-white text-sm font-semibold hover:bg-violet-700 transition-colors disabled:opacity-40 shadow-sm">
          {isPending ? "Adding..." : "Add Client"}
        </button>
      </div>
    </div>
  );
}

// ─── Referral components ────────────────────────────────────────────────────

function ReferralFields({ value, onChange, inputCls, labelCls }: {
  value: ReferralData; onChange: (v: ReferralData) => void; inputCls: string; labelCls: string;
}) {
  const set = (patch: Partial<ReferralData>) => onChange({ ...value, ...patch });
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <span className={labelCls}>Source</span>
        <div className="grid grid-cols-4 gap-1.5">
          {LEAD_SOURCES.map(ls => (
            <button key={ls.key} type="button" onClick={() => set({ leadSource: value.leadSource === ls.key ? "" : ls.key })}
              className={`px-2 py-2 rounded-lg border text-xs font-semibold transition-colors ${value.leadSource === ls.key ? ls.on : ls.cls}`}>
              {ls.label}
            </button>
          ))}
        </div>
      </div>
      {value.leadSource === "returning" && (
        <label className="flex flex-col gap-1 max-w-[220px]"><span className={labelCls}>Finished (previous program)</span>
          <input type="date" value={value.returningFinishedAt} onChange={e => set({ returningFinishedAt: e.target.value })}
            onClick={e => (e.target as HTMLInputElement).showPicker?.()} className={`${inputCls} cursor-pointer`} />
        </label>
      )}
      {value.leadSource === "referral" && (
        <div className="grid grid-cols-3 gap-3">
          <label className="col-span-3 flex flex-col gap-1"><span className={labelCls}>Referred by (name)</span>
            <input value={value.referredBy} onChange={e => set({ referredBy: e.target.value })} placeholder="Who referred them?" className={inputCls} autoFocus />
          </label>
          <label className="col-span-3 sm:col-span-2 flex flex-col gap-1"><span className={labelCls}>Relation to client</span>
            <input list="referral-relations" value={value.referrerRelation} onChange={e => set({ referrerRelation: e.target.value })}
              placeholder="e.g. Friend, Sister, Partner" className={inputCls} />
            <datalist id="referral-relations">{REFERRAL_RELATIONS.map(r => <option key={r} value={r} />)}</datalist>
          </label>
          <label className="col-span-3 sm:col-span-1 flex flex-col gap-1"><span className={labelCls}>Referrer is</span>
            <select value={value.referrerType} onChange={e => set({ referrerType: e.target.value })} className={inputCls}>
              <option value="">—</option>
              {REFERRER_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
            </select>
          </label>
        </div>
      )}
    </div>
  );
}

function ReferralEditor({ initial, onSave, onCancel }: {
  initial: ReferralData; onSave: (r: ReferralData) => void; onCancel: () => void;
}) {
  const [value, setValue] = useState<ReferralData>(initial);
  const inputCls = "px-3 py-2 rounded-lg bg-white border border-gray-200 text-gray-900 text-sm focus:outline-none focus:border-violet-400 focus:ring-1 focus:ring-violet-400/30";
  const labelCls = "text-[10px] text-gray-500 font-semibold uppercase tracking-wider";
  return (
    <div className="flex flex-col gap-4">
      <ReferralFields value={value} onChange={setValue} inputCls={inputCls} labelCls={labelCls} />
      <div className="flex justify-end gap-2">
        <button onClick={onCancel} className="px-4 py-2 rounded-lg text-sm font-medium text-gray-500 hover:bg-gray-100 transition-colors">Cancel</button>
        <button onClick={() => onSave(value)} className="px-4 py-2 rounded-lg text-sm font-semibold text-white bg-violet-600 hover:bg-violet-700 transition-colors">Save</button>
      </div>
    </div>
  );
}

function ReferralCell({ client, onEdit }: { client: any; onEdit: () => void }) {
  const src = LEAD_SOURCES.find(ls => ls.key === client.leadSource);
  if (!src) {
    return (
      <button onClick={onEdit} title="Set source"
        className="px-2 py-1 rounded text-[10px] font-medium bg-red-50 border border-red-300 text-red-400 hover:border-red-400 transition-all">—</button>
    );
  }
  if (src.key !== "referral") {
    return (
      <button onClick={onEdit} title={src.key === "returning" && client.returningFinishedAt ? `Finished ${auDate(client.returningFinishedAt)}` : undefined}
        className={`px-2 py-1 rounded text-[10px] font-semibold border transition-colors ${src.cls}`}>
        {src.label}{src.key === "returning" && client.returningFinishedAt ? ` · fin. ${auDate(client.returningFinishedAt)}` : ""}
      </button>
    );
  }
  const tip = [client.referredBy && `Referred by ${client.referredBy}`, client.referrerRelation, client.referrerType].filter(Boolean).join(" · ");
  return (
    <button onClick={onEdit} title={tip || "Referral"}
      className="max-w-[150px] truncate px-2 py-1 rounded text-[10px] font-semibold bg-teal-50 text-teal-700 border border-teal-200 hover:bg-teal-100 transition-colors">
      🤝 {referralLabel(client)}
    </button>
  );
}

function ReferralSummary({ salesStats }: { salesStats: any[] }) {
  // Group all referrals by year, then by referrer name (case-insensitive).
  const years = useMemo(() => {
    const out: Record<string, Record<string, { name: string; clients: string[]; relations: Set<string>; types: Set<string> }>> = {};
    for (const row of salesStats) {
      for (const r of row.referrals ?? []) {
        const y = row.month.slice(0, 4);
        const name = (r.referredBy || "Unknown").trim();
        const key = name.toLowerCase();
        out[y] ??= {};
        out[y][key] ??= { name, clients: [], relations: new Set(), types: new Set() };
        out[y][key].clients.push(r.client);
        if (r.relation) out[y][key].relations.add(r.relation);
        if (r.referrerType) out[y][key].types.add(r.referrerType);
      }
    }
    return Object.entries(out).sort((a, b) => b[0].localeCompare(a[0]));
  }, [salesStats]);
  const [year, setYear] = useState<string | null>(null);
  if (years.length === 0) return null;
  const activeYear = year && years.some(([y]) => y === year) ? year : years[0][0];
  const referrers = Object.values(years.find(([y]) => y === activeYear)![1]).sort((a, b) => b.clients.length - a.clients.length);
  const total = referrers.reduce((n, r) => n + r.clients.length, 0);
  return (
    <div className="bg-white rounded-xl border border-gray-200 shadow-sm overflow-x-auto -mx-6 px-0 sm:mx-0 mb-4">
      <div className="flex items-center justify-between px-4 py-2.5 bg-teal-50/60 border-b border-gray-200">
        <span className="text-xs font-bold text-teal-800">🤝 Referrals {activeYear}: {total}</span>
        {years.length > 1 && (
          <div className="flex gap-1">
            {years.map(([y]) => (
              <button key={y} onClick={() => setYear(y)}
                className={`px-2 py-0.5 rounded text-[10px] font-semibold ${y === activeYear ? "bg-teal-600 text-white" : "text-teal-700 hover:bg-teal-100"}`}>{y}</button>
            ))}
          </div>
        )}
      </div>
      <table className="text-xs w-full">
        <thead>
          <tr className="bg-gray-50 border-b border-gray-200">
            <th className="text-left px-4 py-2 font-semibold text-gray-500 uppercase tracking-wider text-[10px]">Referred by</th>
            <th className="text-center px-3 py-2 font-semibold text-gray-500 uppercase tracking-wider text-[10px]">Count</th>
            <th className="text-left px-3 py-2 font-semibold text-gray-500 uppercase tracking-wider text-[10px]">Referrer is</th>
            <th className="text-left px-3 py-2 font-semibold text-gray-500 uppercase tracking-wider text-[10px]">Clients referred</th>
          </tr>
        </thead>
        <tbody>
          {referrers.map((r, idx) => (
            <tr key={r.name} className={`${idx % 2 === 0 ? "bg-white" : "bg-gray-50/50"} border-b border-gray-100`}>
              <td className="px-4 py-2 font-semibold text-gray-800">{r.name}</td>
              <td className="text-center px-3 py-2 font-bold text-teal-700">{r.clients.length}</td>
              <td className="px-3 py-2 text-gray-500 text-[10px]">{[...r.types].join(", ") || "—"}</td>
              <td className="px-3 py-2 text-gray-600 text-[10px]">
                {r.clients.join(", ")}{r.relations.size ? <span className="text-gray-400"> ({[...r.relations].join(", ")})</span> : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
