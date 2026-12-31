import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { getActivityReport, getActivitySessions, restoreActivityRecord } from "../../api/adminApi";
import { subscribeActivity } from "../../api/realtime";
import { toast } from "../../components/AppDialog";
import { StateNotice } from "../../components/StateNotice";
import { apiErrorMessage } from "../../utils/apiError";
import { titleCase } from "../../utils/titleCase";
import { ukNow } from "../../utils/ukJobTime";
import { AdminWorkspaceLayout } from "./AdminWorkspaceLayout";
import { TitleActions } from "../../components/PanelLayout";
import { ActivityPeople, ActivityProfile, CityNote } from "./activity/ActivityPeople";
import { ActivityRow } from "./activity/ActivityRow";
import { CHECKS, ROLES, changeText, duration } from "./activity/activityWords";
import "./AdminActivityPage.css";
import { DateInput } from "../../components/DateInput";

const PAGE = 100;
const KINDS = [
  { key: "", count: "all", label: "All Activity" },
  { key: "signin", count: "signin", label: "Sign-Ins" },
  { key: "added", count: "added", label: "Added" },
  { key: "changed", count: "changed", label: "Changed" },
  { key: "deleted", count: "deleted", label: "Deleted" }
];
const SESSION_STATES = { active: "Signed In", ended: "Signed Out", expired: "Ran Out" };
const emptyFilters = { q: "", person: "", area: "", from: "", to: "" };

const today = () => ukNow().slice(0, 10);
const daysAgo = (days) => ukNow(new Date(Date.now() - days * 86400000)).slice(0, 10);
// A name typed by a stranger must not run as a formula when the file is opened in Excel.
const csvCell = (value) => {
  const text = String(value ?? "");
  return `"${(/^[=+\-@\t\r]/.test(text) ? `'${text}` : text).replaceAll('"', '""')}"`;
};
function saveCsv(name, rows) {
  const url = URL.createObjectURL(new Blob([`\ufeff${rows.map((row) => row.map(csvCell).join(",")).join("\r\n")}`], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

function SessionsTable({ sessions }) {
  return (
    <div className="act-sessions" tabIndex={0} role="region" aria-label="Sessions table">
      <table>
        <thead><tr><th>Name</th><th>Role</th><th>Device</th><th>City (Approx.)</th><th>Signed In</th><th>Last Activity</th><th>Signed Out</th><th>Duration</th><th>Status</th></tr></thead>
        <tbody>
          {sessions.map((session) => (
            <tr key={session.id}>
              <td><strong>{session.name}</strong><small>{session.email || "—"}</small></td>
              <td>{titleCase(session.role)}</td>
              <td>{session.device || "—"}</td>
              <td>{session.city || "—"}</td>
              <td>{session.loginAt || "—"}</td>
              <td>{session.lastActivityAt || "—"}</td>
              <td>{session.logoutAt || "—"}</td>
              <td>{duration(session.minutes)}</td>
              <td><span className={`act-state ${session.state}`} title={session.state === "expired" ? "Never signed out. The login ended by itself." : undefined}>{SESSION_STATES[session.state]}</span></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function AdminActivityPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const eventId = searchParams.get("event") || "";   // notifications link here with ?event=<id>
  const personId = searchParams.get("person") || "";
  const [view, setView] = useState(eventId ? "audit" : "people");
  const [filters, setFilters] = useState(emptyFilters);
  const [typed, setTyped] = useState("");
  const [kind, setKind] = useState("");
  const [showViews, setShowViews] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [limit, setLimit] = useState(PAGE);
  const [data, setData] = useState(null);
  const [sessions, setSessions] = useState(null);
  const [error, setError] = useState("");
  const [openId, setOpenId] = useState(null);
  const [restoringId, setRestoringId] = useState(null);
  const [exporting, setExporting] = useState(false);
  const lastLoad = useRef(0);

  const params = useMemo(() => {
    if (eventId && view === "audit") return { eventId, limit };
    const set = Object.fromEntries(Object.entries(filters).filter(([key, value]) => value && (view === "audit" || key !== "area")));
    return { ...set, ...(view === "audit" && kind ? { kind } : {}), ...(view === "audit" && showViews ? { views: "1" } : {}), limit };
  }, [eventId, filters, kind, limit, showViews, view]);

  const load = useCallback(() => {
    if (view === "people") return Promise.resolve();   // that tab loads its own list
    const turn = ++lastLoad.current;   // a slow older answer must not replace a newer one
    return (view === "audit" ? getActivityReport(params) : getActivitySessions(params))
      .then(({ data: next }) => {
        if (turn !== lastLoad.current) return;
        if (view === "audit") setData(next); else setSessions(next);
        setError("");
      })
      .catch((err) => { if (turn === lastLoad.current) setError(apiErrorMessage(err, "The report could not be loaded.")); });
  }, [params, view]);

  useEffect(() => { load(); }, [load]);

  // New entries appear by themselves; several at once load the list once.
  useEffect(() => {
    let timer = null;
    const stop = subscribeActivity(() => { window.clearTimeout(timer); timer = window.setTimeout(load, 700); });
    return () => { window.clearTimeout(timer); stop(); };
  }, [load]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setFilters((now) => (now.q === typed.trim() ? now : { ...now, q: typed.trim() }));
    }, 350);
    return () => window.clearTimeout(timer);
  }, [typed]);

  // Any filter starts again at the newest entries, and leaves the single entry of a notification.
  function change(next) {
    if (eventId) setSearchParams({});
    setLimit(PAGE);
    setOpenId(null);
    setFilters((now) => ({ ...now, ...next }));
  }
  function chooseKind(key) { change({}); setKind(key); }
  function chooseView(next) { setView(next); setLimit(PAGE); setError(""); if (eventId || personId) setSearchParams({}); }
  function clearAll() { change(emptyFilters); setTyped(""); setKind(""); setShowViews(false); }

  async function restore(log) {
    setRestoringId(log.id);
    try {
      const { data: answer } = await restoreActivityRecord(log.id);
      toast(answer.message || "Record restored.", "success");
    } catch (err) {
      toast(apiErrorMessage(err, "The record could not be restored."), "danger");
    }
    await load();
    setRestoringId(null);
  }

  // Everything that matches the filters, not only what is on the screen.
  async function exportAll() {
    setExporting(true);
    try {
      if (view === "audit") {
        const { data: all } = await getActivityReport({ ...params, limit: 20000 });
        saveCsv(`activity-report-${today()}.csv`, [
          ["Time", "Name", "Role", "Section", "What Happened", "What Changed", "More Details", "Reason", "Network Address", "Record Check"],
          ...all.logs.map((log) => [
            log.at, log.actorName, ROLES[log.actorRole] || "", log.area, log.text,
            log.changes.map((item) => `${item.label}${changeText(item) ? `: ${changeText(item)}` : ""}`).join("; "),
            log.facts.map((fact) => `${fact.label}: ${fact.value}`).join("; "),
            [log.reasonCategory, log.reason].filter(Boolean).join(": "), log.ipAddress, (CHECKS[log.check] || CHECKS.old).label
          ])
        ]);
        if (all.total > all.logs.length) toast(`Only the newest ${all.logs.length.toLocaleString("en-GB")} of ${all.total.toLocaleString("en-GB")} entries are in the file. Choose dates to get the rest.`, "warning");
      } else {
        const { data: all } = await getActivitySessions({ ...params, limit: 20000 });
        saveCsv(`sessions-${today()}.csv`, [
          ["Name", "Email", "Role", "Device", "City (Approx.)", "Network Address", "Signed In", "Last Activity", "Signed Out", "Minutes", "Status"],
          ...all.sessions.map((item) => [item.name, item.email, titleCase(item.role), item.device, item.city, item.ipAddress, item.loginAt, item.lastActivityAt, item.logoutAt, item.minutes, SESSION_STATES[item.state]])
        ]);
      }
    } catch (err) {
      toast(apiErrorMessage(err, "The file could not be made."), "danger");
    }
    setExporting(false);
  }

  const audit = view === "audit";
  const shown = audit ? data?.logs || [] : sessions?.sessions || [];
  const total = (audit ? data?.total : sessions?.total) || 0;
  const loaded = audit ? data : sessions;
  const hasFilters = Boolean(Object.values(filters).some(Boolean) || typed || kind || showViews || eventId);

  const activeFilters = [filters.person, filters.area, filters.from || filters.to, showViews].filter(Boolean).length;

  return (
    <AdminWorkspaceLayout badge="Activity Report" title="Activity Report" description="Who did what, and when." highlights={[]} hideHeaderIntro className="activity-page-shell">
      <div className="act-tabs" role="tablist" aria-label="Activity report views">
        <button type="button" role="tab" aria-selected={view === "people"} className={view === "people" ? "active" : ""} onClick={() => chooseView("people")}>People</button>
        <button type="button" role="tab" aria-selected={audit} className={audit ? "active" : ""} onClick={() => chooseView("audit")}>Actions</button>
        <button type="button" role="tab" aria-selected={view === "sessions"} className={view === "sessions" ? "active" : ""} onClick={() => chooseView("sessions")}>Sessions</button>
      </div>

      {view === "people" && (personId
        ? <ActivityProfile key={personId} id={personId} onBack={() => setSearchParams({})} />
        : <ActivityPeople onOpen={(id) => setSearchParams({ person: id })} />)}

      {audit && (
        <div className="act-kinds">
          {KINDS.map((item) => (
            <button key={item.count} type="button" className={kind === item.key && !eventId ? "active" : ""} aria-pressed={kind === item.key} onClick={() => chooseKind(item.key)}>
              <span>{item.label}</span>
              <strong>{data ? data.counts[item.count].toLocaleString("en-GB") : "–"}</strong>
            </button>
          ))}
        </div>
      )}

      {/* One line: search, a Filters button and Clear (tester review: the filters took two rows). */}
      {view !== "people" && <section className="act-filters" aria-label="Filters">
        <input type="search" className="act-search" value={typed} placeholder={audit ? "Search a name, job number, truck or reason" : "Search a name or email"} aria-label="Search" onChange={(e) => { setTyped(e.target.value); if (eventId) setSearchParams({}); }} />
        <button type="button" className={`act-btn${filtersOpen ? " is-open" : ""}`} aria-expanded={filtersOpen} aria-controls="act-filter-panel" onClick={() => setFiltersOpen((open) => !open)}>
          Filters{activeFilters ? ` (${activeFilters})` : ""} ▾
        </button>
        <button type="button" className="act-btn plain" onClick={clearAll} disabled={!hasFilters}>Clear</button>
        {filtersOpen && (
          <div className="act-filter-panel" id="act-filter-panel">
            <select aria-label="Person" value={filters.person} onChange={(e) => change({ person: e.target.value })}>
              <option value="">Everybody</option>
              {(data?.people || []).map((person) => <option key={person.id} value={person.id}>{person.name}{person.deleted ? " (Deleted)" : person.role ? ` (${titleCase(person.role)})` : ""}</option>)}
            </select>
            {audit && (
              <select aria-label="Section" value={filters.area} onChange={(e) => change({ area: e.target.value })}>
                <option value="">All Sections</option>
                {(data?.areas || []).map((area) => <option key={area.key} value={area.key}>{area.label}</option>)}
              </select>
            )}
            <label><span>From</span><DateInput value={filters.from} max={filters.to || undefined} onChange={(e) => change({ from: e.target.value })} /></label>
            <label><span>To</span><DateInput value={filters.to} min={filters.from || undefined} onChange={(e) => change({ to: e.target.value })} /></label>
            <button type="button" className="act-btn" onClick={() => change({ from: today(), to: today() })}>Today</button>
            <button type="button" className="act-btn" onClick={() => change({ from: daysAgo(6), to: today() })}>7 Days</button>
            {audit && <label className="act-views"><input type="checkbox" checked={showViews} onChange={(e) => { change({}); setShowViews(e.target.checked); }} /><span>Show Page Views</span></label>}
          </div>
        )}
      </section>}
      {view !== "people" && (
        <TitleActions>
          <button type="button" className="header-action-button" onClick={exportAll} disabled={exporting || !shown.length}>{exporting ? "Exporting…" : "Export CSV"}</button>
        </TitleActions>
      )}

      {view !== "people" && <StateNotice loading={!loaded && !error} error={error} />}

      {audit && eventId && (
        <p className="act-focus">Showing the entry from your notification. <button type="button" className="act-btn" onClick={() => setSearchParams({})}>Show All Activity</button></p>
      )}

      {view !== "people" && loaded && !error && (
        <section className="act-list">
          {audit
            ? <ul>{shown.map((log) => <ActivityRow key={log.id} log={log} open={openId === log.id || String(log.id) === eventId} onToggle={() => setOpenId(openId === log.id ? null : log.id)} onRestore={() => restore(log)} restoring={restoringId === log.id} />)}</ul>
            : shown.length > 0 && <SessionsTable sessions={shown} />}
          {shown.length === 0 && <p className="act-empty">{hasFilters ? "Nothing matches these filters." : "Nothing recorded yet."}</p>}
          {shown.length > 0 && (
            <footer>
              <span>Showing {shown.length.toLocaleString("en-GB")} of {total.toLocaleString("en-GB")}</span>
              {shown.length < total && <button type="button" className="act-btn" onClick={() => setLimit(limit + PAGE)}>Show More</button>}
            </footer>
          )}
        </section>
      )}
      {view === "sessions" && <p className="act-small"><CityNote /></p>}
    </AdminWorkspaceLayout>
  );
}
