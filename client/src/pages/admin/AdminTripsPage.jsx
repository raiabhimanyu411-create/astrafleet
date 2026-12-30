import { asLabel } from "../../utils/titleCase";
import { useEffect, useMemo, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { updateAdminTripStatus } from "../../api/adminApi";
import { getRealtimeSocket } from "../../api/realtime";
import { StateNotice } from "../../components/StateNotice";
import { promptDialog, toast } from "../../components/AppDialog";
import { usePanelData } from "../../hooks/usePanelData";
import { withComplianceOverride } from "../../utils/complianceOverride";
import { ukNow } from "../../utils/ukJobTime";
import { AdminWorkspaceLayout } from "./AdminWorkspaceLayout";
import "./AdminTripsPage.css";
import { apiErrorMessage } from "../../utils/apiError";

// Dispatch: every job as one row, with the single next step it needs.

const STATUS_LABEL = { planned: "Planned", loading: "Loading", active: "On the Road", completed: "Delivered", blocked: "Blocked", cancelled: "Cancelled" };
const STATUS_TONE = { planned: "neutral", loading: "info", active: "info", completed: "success", blocked: "danger", cancelled: "neutral" };
const NEXT_STEP = { planned: ["loading", "Start Loading"], loading: ["active", "Start Trip"], active: ["completed", "Mark Delivered"] };

const TABS = [
  ["planning", "Planning", (trip) => trip.status === "planned"],
  ["live", "On the Road", (trip) => ["loading", "active"].includes(trip.status)],
  ["issues", "Issues", (trip) => !["completed", "cancelled"].includes(trip.status) && (trip.assignmentGap || trip.etaRisk || trip.status === "blocked" || trip.complianceIssues?.length > 0)],
  ["all", "All", () => true]
];

const dayFormat = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
function when(raw) {
  if (!raw) return "No time set";
  const date = new Date(`${String(raw).slice(0, 16)}:00Z`);
  if (Number.isNaN(date.getTime())) return "No time set";
  return `${dayFormat.format(date)}, ${String(raw).slice(11, 16)}`;
}
const isMissing = (value) => !value || /^(unassigned|no trailer assigned|—)$/i.test(String(value).trim());

// The one thing that matters most about this job right now.
function issueOf(trip, late) {
  if (trip.status === "blocked") return { tone: "danger", text: "Blocked" };
  if (trip.complianceIssues?.length) return { tone: "danger", text: "Do not dispatch", detail: trip.complianceIssues.join(" · ") };
  if (late) return { tone: "danger", text: "Collection missed" };
  if (trip.etaRisk) return { tone: "danger", text: "Running late" };
  if (trip.assignmentGap) return { tone: "warning", text: "Needs assigning" };
  return null;
}

function exportCsv(name, rows) {
  const csv = rows.map((row) => row.map((value) => `"${String(value ?? "").replaceAll('"', '""')}"`).join(",")).join("\n");
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

export function AdminTripsPage() {
  const { data, error, loading, refetch } = usePanelData("/api/admin/trips");
  const navigate = useNavigate();
  const [search, setSearch] = useState("");
  // Overview links open a tab directly, e.g. ?tab=live (on the road) or ?tab=issues (late or blocked).
  const [searchParams] = useSearchParams();
  const [tab, setTab] = useState(() => (TABS.some(([key]) => key === searchParams.get("tab")) ? searchParams.get("tab") : "planning"));
  const [focus, setFocus] = useState("");
  const [busyId, setBusyId] = useState(null);

  useEffect(() => {
    const socket = getRealtimeSocket();
    const refresh = () => refetch(false);
    socket.connect();
    socket.emit("admin-jobs:join");
    socket.on("job:updated", refresh);
    return () => {
      socket.off("job:updated", refresh);
      socket.emit("admin-jobs:leave");
    };
  }, [refetch]);

  const now = ukNow();
  const allTrips = useMemo(() => (data?.routes || []).map((trip) => ({
    ...trip,
    late: trip.status === "planned" && trip.departureRaw && trip.departureRaw < now
  })), [data, now]);

  const counts = useMemo(() => Object.fromEntries(TABS.map(([key, , test]) => [key, allTrips.filter(test).length])), [allTrips]);

  const summary = useMemo(() => {
    const open = allTrips.filter((trip) => !["completed", "cancelled"].includes(trip.status));
    return [
      { key: "unassigned", label: "Need Assigning", value: open.filter((trip) => trip.assignmentGap).length, tone: "warning", test: (trip) => trip.assignmentGap },
      { key: "ready", label: "Ready to Start", value: open.filter((trip) => trip.status === "planned" && !trip.assignmentGap && !trip.complianceIssues?.length).length, tone: "success", test: (trip) => trip.status === "planned" && !trip.assignmentGap && !trip.complianceIssues?.length },
      { key: "road", label: "On the Road", value: open.filter((trip) => ["loading", "active"].includes(trip.status)).length, tone: "info", test: (trip) => ["loading", "active"].includes(trip.status) },
      { key: "problems", label: "Late or Blocked", value: open.filter((trip) => trip.status === "blocked" || trip.etaRisk || trip.late || trip.complianceIssues?.length).length, tone: "danger", test: (trip) => trip.status === "blocked" || trip.etaRisk || trip.late || trip.complianceIssues?.length > 0 }
    ];
  }, [allTrips]);

  const trips = useMemo(() => {
    const query = search.trim().toLowerCase();
    const tabTest = TABS.find(([key]) => key === tab)?.[2] || (() => true);
    const focusTest = summary.find((card) => card.key === focus)?.test;
    return allTrips
      .filter((trip) => (focusTest ? focusTest(trip) && !["completed", "cancelled"].includes(trip.status) : tabTest(trip)))
      .filter((trip) => !query || [trip.trip, trip.clientName, trip.lane, trip.driver, trip.vehicle, trip.trailer]
        .some((value) => String(value || "").toLowerCase().includes(query)))
      .sort((a, b) => String(a.departureRaw).localeCompare(String(b.departureRaw)));
  }, [allTrips, focus, search, summary, tab]);

  const hasFilters = Boolean(search || focus);
  const chooseTab = (key) => { setTab(key); setFocus(""); };
  const clearFilters = () => { setSearch(""); setFocus(""); };

  async function moveTo(trip, nextStatus, label) {
    // Blocking takes the job off the road and releases its truck: ask why first, like the Jobs page.
    let reason;
    if (nextStatus === "blocked") {
      reason = await promptDialog({
        title: `Block ${trip.trip}?`,
        message: "The job stops here and its truck and trailer are released. Record why, so the team knows.",
        label: "Reason",
        placeholder: "E.g. Vehicle breakdown, customer site closed",
        minLength: 5,
        confirmLabel: "Block Job",
        tone: "danger"
      });
      if (!reason) return;
    }
    setBusyId(trip.id);
    try {
      await withComplianceOverride((extra) => updateAdminTripStatus(trip.id, { status: nextStatus, ...(reason ? { reason } : {}), ...extra }));
      toast(`${trip.trip}: ${label.toLowerCase()} done.`, "success");
      refetch(false);
    } catch (err) {
      toast(apiErrorMessage(err, "The job could not be updated."), "danger");
    } finally {
      setBusyId(null);
    }
  }

  function exportTrips() {
    exportCsv("dispatch.csv", [
      ["Job", "Customer", "Route", "Collection", "Driver", "Truck", "Trailer", "Status", "Issue"],
      ...trips.map((trip) => [trip.trip, trip.clientName, trip.lane, trip.departureRaw, trip.driver, trip.vehicle, trip.trailer,
        STATUS_LABEL[trip.status] || trip.status, issueOf(trip, trip.late)?.text || ""])
    ]);
  }

  const tabLabel = focus ? summary.find((card) => card.key === focus)?.label : TABS.find(([key]) => key === tab)?.[1];

  return (
    <AdminWorkspaceLayout badge="Dispatch" title="Dispatch" highlights={[]} hideHeaderIntro className="dispatch-page-shell">
      <div className="dp-command-bar">
        <div className="dp-tabs" role="tablist" aria-label="Dispatch views">
          {TABS.map(([key, label]) => (
            <button key={key} type="button" role="tab" aria-selected={!focus && tab === key} className={!focus && tab === key ? "active" : ""} onClick={() => chooseTab(key)}>
              {asLabel(label)} <span className="dp-tab-count">{counts[key]}</span>
            </button>
          ))}
        </div>
        <div className="dp-actions">
          <button className="dp-btn subtle" type="button" onClick={() => refetch(false)}>Refresh</button>
          <button className="dp-btn subtle" type="button" onClick={exportTrips} disabled={!trips.length}>Export</button>
          <button className="dp-btn" type="button" onClick={() => navigate("/admin/planning")}>Planning Board</button>
          <button className="dp-btn primary" type="button" onClick={() => navigate("/admin/trips/assign")}>
            <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 4v12M4 10h12" /></svg>
            Assign Trip
          </button>
        </div>
      </div>

      <StateNotice loading={loading && !data} error={error} />

      <div className="dp-summary" aria-label="Dispatch summary">
        {summary.map((card) => (
          <button
            key={card.key}
            type="button"
            aria-pressed={focus === card.key}
            className={`dp-summary-card${card.value ? ` ${card.tone}` : ""}${focus === card.key ? " active" : ""}`}
            onClick={() => setFocus(focus === card.key ? "" : card.key)}
          >
            <span>{asLabel(card.label)}</span>
            <strong>{card.value}</strong>
          </button>
        ))}
      </div>

      <section className="dp-card">
        <div className="dp-toolbar">
          <label className="dp-search">
            <svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="9" cy="9" r="5.5" /><path d="m13 13 3.5 3.5" /></svg>
            <input type="search" placeholder="Search job, customer, postcode, driver, truck or trailer" value={search} onChange={(event) => setSearch(event.target.value)} />
          </label>
          <button className="dp-btn subtle" disabled={!hasFilters} type="button" onClick={clearFilters}>Clear Filters</button>
          <span className="dp-count">{tabLabel} · {trips.length} {trips.length === 1 ? "job" : "jobs"}</span>
        </div>

        <div className="dp-table-shell">
          <table className="dp-table">
            <thead>
              <tr>
                <th>Job</th>
                <th>Collection</th>
                <th>Route</th>
                <th>Driver</th>
                <th>Truck · Trailer</th>
                <th>Status</th>
                <th className="dp-actions-col"><span className="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody>
              {trips.map((trip) => {
                const issue = issueOf(trip, trip.late);
                const next = NEXT_STEP[trip.status];
                const open = () => navigate(`/admin/trips/${trip.id}`);
                return (
                  <tr key={trip.id} tabIndex={0} onClick={open} onKeyDown={(event) => { if (event.key === "Enter" && event.target === event.currentTarget) open(); }}>
                    <td>
                      <span className="dp-code">{trip.trip}</span>
                      <small>{trip.clientName || "No Customer"}</small>
                    </td>
                    <td className={trip.late ? "dp-late" : ""}>
                      <span className="dp-nowrap">{when(trip.departureRaw)}</span>
                      {(trip.etaRaw || trip.late) && <small>{trip.etaRaw ? `ETA ${trip.eta}` : "Time Has Passed"}</small>}
                      <small className="dp-route-inline">{trip.lane}</small>
                    </td>
                    <td><span className="dp-nowrap">{trip.lane}</span></td>
                    <td>{isMissing(trip.driver) ? <span className="dp-missing">Needs Driver</span> : <span className="dp-nowrap">{trip.driver}</span>}</td>
                    <td>
                      {isMissing(trip.vehicle) ? <span className="dp-missing">Needs Truck</span> : <span className="dp-nowrap">{trip.vehicle}</span>}
                      <small>{isMissing(trip.trailer) ? "No Trailer" : trip.trailer}</small>
                    </td>
                    <td>
                      <span className={`dp-badge ${STATUS_TONE[trip.status] || "neutral"}`}>{STATUS_LABEL[trip.status] || trip.status}</span>
                      {issue && <small className={`dp-issue ${issue.tone}`} title={issue.detail || issue.text}>{asLabel(issue.text)}</small>}
                    </td>
                    <td className="dp-actions-col" onClick={(event) => event.stopPropagation()}>
                      <div className="dp-row-actions">
                        {trip.status === "planned" && (trip.assignmentGap || trip.complianceIssues?.length > 0) ? (
                          <button className="dp-btn" type="button" onClick={() => navigate(`/admin/planning?day=${String(trip.departureRaw || "").slice(0, 10)}`)}>Assign</button>
                        ) : next ? (
                          <button className="dp-btn" type="button" disabled={busyId === trip.id} onClick={() => moveTo(trip, next[0], next[1])}>{next[1]}</button>
                        ) : null}
                        <button className="dp-btn subtle" type="button" onClick={() => navigate(`/admin/trips/${trip.id}/edit`)}>Edit</button>
                        {["planned", "loading", "active"].includes(trip.status) && (
                          <button className="dp-btn subtle danger" type="button" disabled={busyId === trip.id} onClick={() => moveTo(trip, "blocked", "Block")}>Block</button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
              {!loading && trips.length === 0 && (
                <tr className="dp-empty-row">
                  <td colSpan="7">
                    {hasFilters ? <>No jobs match. <button className="dp-link" type="button" onClick={clearFilters}>Clear Filters</button></>
                      : tab === "planning" ? "Nothing waiting to go out."
                      : tab === "live" ? "No trucks on the road right now."
                      : tab === "issues" ? "No problems. Every open job is assigned and on time."
                      : "No jobs yet."}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </AdminWorkspaceLayout>
  );
}
