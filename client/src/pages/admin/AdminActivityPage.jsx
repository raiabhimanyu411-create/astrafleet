import { asLabel, titleCase } from "../../utils/titleCase";
import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { getRealtimeSocket } from "../../api/realtime";
import { getActivityReport, restoreActivityRecord } from "../../api/adminApi";
import { StateNotice } from "../../components/StateNotice";
import { StatusPill } from "../../components/StatusPill";
import { AdminWorkspaceLayout } from "./AdminWorkspaceLayout";
import { ukNow } from "../../utils/ukJobTime";
import { apiErrorMessage } from "../../utils/apiError";

const actionLabels = {
  login: "Signed In",
  logout: "Signed Out",
  view: "Opened Page",
  password_reset: "Password Reset",
  create: "Added",
  update: "Updated",
  status_update: "Status Changed",
  payment_recorded: "Payment Recorded",
  payment_removed: "Payment Removed",
  delete: "Deleted",
  restore: "Restored",
  access_request: "Access Requested",
  access_update: "Access Changed",
  password_change: "New Password"
};

const actionTone = {
  login: "success",
  create: "success",
  update: "neutral",
  status_update: "warning",
  payment_recorded: "success",
  payment_removed: "danger",
  delete: "danger",
  restore: "success",
  access_request: "warning",
  access_update: "warning"
};

const moduleNames = {
  employee_portal: "Employee Portal",
  employees: "Employees",
  trips: "Dispatch",
  tracking: "Live Tracking",
  session: "Sign-in"
};

const sentence = (text) => {
  const clean = String(text || "").replaceAll("_", " ").trim();
  return clean ? titleCase(clean) : "—";
};
const moduleName = (module) => moduleNames[module] || sentence(module);
const actionName = (action) => actionLabels[action] || sentence(action);
// Page views are logged with the API address as the record; show the area instead.
const recordName = (log) => (String(log.entityLabel || "").startsWith("/api/") ? `${moduleName(log.module)} page` : log.entityLabel || "—");

function formatValue(value) {
  if (value == null || value === "") return "empty";
  if (typeof value === "boolean") return value ? "yes" : "no";
  return String(value);
}

function ChangeList({ changes }) {
  const entries = Object.entries(changes || {});
  if (entries.length === 0) return null;
  return (
    <div className="audit-change-list">
      {entries.slice(0, 5).map(([field, change]) => (
        <div className="audit-change-item" key={field}>
          <strong>{sentence(field)}</strong>
          <span>{formatValue(change.before)} {"->"} {formatValue(change.after)}</span>
        </div>
      ))}
    </div>
  );
}

// Calendar dates in UK time (the browser's UTC date is a day behind in the evening in India).
function todayIso() {
  return ukNow().slice(0, 10);
}

function daysAgoIso(days) {
  return ukNow(new Date(Date.now() - days * 86400000)).slice(0, 10);
}

// What else happened in the same delete (job deleted with its invoices, alerts resolved, restores).
function RelatedDetails({ details }) {
  if (!details) return null;
  const lines = [
    details.deleted_with_job && `Deleted together with job ${details.deleted_with_job}`,
    details.invoices_deleted?.length && `Invoices deleted with it: ${details.invoices_deleted.join(", ")}`,
    details.alerts_resolved?.length && `Alerts resolved: ${details.alerts_resolved.join(", ")}`,
    details.restoredInvoices?.length && `Invoices restored with it: ${details.restoredInvoices.join(", ")}`,
    details.amount_gbp != null && `Amount: £${Number(details.amount_gbp).toLocaleString("en-GB", { minimumFractionDigits: 2 })}${details.payment_status ? ` · ${details.payment_status}` : ""}`
  ].filter(Boolean);
  if (!lines.length) return null;
  return <div className="audit-related">{lines.map(line => <small key={line}>{line}</small>)}</div>;
}

function exportCsv(name, rows) {
  const csv = rows
    .map(row => row.map(value => `"${String(value ?? "").replaceAll('"', '""')}"`).join(","))
    .join("\n");
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

export function AdminActivityPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const focusEventId = searchParams.get("event") || "";
  const [data, setData] = useState(null);
  const [filters, setFilters] = useState({
    employeeId: "",
    module: "",
    action: "",
    risk: "",
    from: "",
    to: "",
    eventId: focusEventId
  });

  // Notifications link here with ?event=<id>; follow it even when the page is already open.
  useEffect(() => {
    setFilters(current => (current.eventId === focusEventId ? current : { ...current, eventId: focusEventId }));
  }, [focusEventId]);

  function showAllActivity() {
    setSearchParams({});
    setFilters(current => ({ ...current, eventId: "" }));
  }
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [actionError, setActionError] = useState("");
  const [restoringId, setRestoringId] = useState(null);
  const [view, setView] = useState("audit");

  // Page views are many and rarely useful: hidden unless asked for.
  const [showViews, setShowViews] = useState(false);
  const params = useMemo(() => {
    const active = Object.fromEntries(Object.entries(filters).filter(([, value]) => value));
    return showViews ? { ...active, views: "1" } : active;
  }, [filters, showViews]);

  function load(isInitial = false) {
    if (isInitial) setLoading(true);
    getActivityReport(params)
      .then((res) => {
        setData(res.data);
        setError("");
      })
      .catch((err) => setError(apiErrorMessage(err, "Activity report could not be loaded.")))
      .finally(() => setLoading(false));
  }

  useEffect(() => {
    load(true);
  }, [params]);

  useEffect(() => {
    const socket = getRealtimeSocket();
    socket.connect();
    socket.emit("admin-audit:join");
    socket.on("admin-audit:event", () => load(false));
    return () => {
      socket.off("admin-audit:event");
      socket.emit("admin-audit:leave");
    };
  }, [params]);

  function updateFilter(key, value) {
    if (focusEventId) setSearchParams({});
    setFilters((current) => ({ ...current, eventId: "", [key]: value }));
  }

  function clearFilters() {
    if (focusEventId) setSearchParams({});
    setFilters({ employeeId: "", module: "", action: "", risk: "", from: "", to: "", eventId: "" });
  }

  async function restoreLog(log) {
    setActionError("");
    setRestoringId(log.id);
    try {
      await restoreActivityRecord(log.id);
      await load(false);
    } catch (err) {
      setActionError(apiErrorMessage(err, "Record could not be restored."));
    } finally {
      setRestoringId(null);
    }
  }

  const hasFilters = Boolean(filters.employeeId || filters.module || filters.action || filters.risk || filters.from || filters.to || filters.eventId);
  const visibleLogs = useMemo(() => {
    return (data?.logs || []).filter(log => {
      if (filters.risk === "critical" && !["delete", "restore"].includes(log.action)) return false;
      if (filters.risk === "deleted" && log.action !== "delete") return false;
      if (filters.risk === "restored" && log.action !== "restore") return false;
      return true;
    });
  }, [data?.logs, filters.risk]);

  function exportActivity() {
    exportCsv("activity-report.csv", [
      ["Time", "Actor", "Role", "Panel", "Action", "Entity", "Reason category", "Reason", "Hash"],
      ...visibleLogs.map(log => [log.at, log.actorName, log.actorRole, log.module, log.action, log.entityLabel, log.reasonCategory, log.reason, log.entryHash])
    ]);
  }

  return (
    <AdminWorkspaceLayout
      badge="Activity Report"
      title="Activity Report"
      hideHeaderIntro
      description="Track logins, created records, updates, deletes, and deletion reasons across assigned panels."
      highlights={[
        "Every employee login is timestamped",
        "Finance and billing deletes require a reason",
        "Admin can filter by employee, panel, action, and date"
      ]}
    >
      <StateNotice loading={loading} error={error} />

      {actionError && (
        <div className="state-card error" style={{ marginBottom: 16 }}>
          <span className="state-dot error" />
          <div><strong>Action Error</strong><p>{actionError}</p></div>
        </div>
      )}

      {filters.eventId && (
        <div className="activity-focus-banner">
          <span>Showing the activity from your notification{visibleLogs[0] ? ` · ${actionName(visibleLogs[0].action)} ${recordName(visibleLogs[0])}` : ""}.</span>
          <button className="header-action-button" type="button" onClick={showAllActivity}>Show All Activity</button>
        </div>
      )}

      <section className="activity-quick-grid">
        {(data?.summary || []).map(item => (
          <article className={`activity-quick-card ${item.tone || "neutral"}`} key={item.label}>
            <span>{asLabel(item.label)}</span>
            <strong>{item.value}</strong>
            <p>{asLabel(item.change)}</p>
          </article>
        ))}
      </section>

      <section className="content-card activity-filter-card">
        <select aria-label="Employee" className="af-select" value={filters.employeeId} onChange={e => updateFilter("employeeId", e.target.value)}>
          <option value="">All Employees</option>
          {(data?.employees || []).map(employee => (
            <option key={employee.id} value={employee.id}>{employee.name} · {employee.email}</option>
          ))}
        </select>
        <select aria-label="Module" className="af-select" value={filters.module} onChange={e => updateFilter("module", e.target.value)}>
          <option value="">All Areas</option>
          {(data?.modules || []).map(module => <option key={module} value={module}>{moduleName(module)}</option>)}
        </select>
        <select aria-label="Action" className="af-select" value={filters.action} onChange={e => updateFilter("action", e.target.value)}>
          <option value="">All Actions</option>
          {(data?.actions || []).map(action => <option key={action} value={action}>{actionName(action)}</option>)}
        </select>
        <select aria-label="Risk" className="af-select" value={filters.risk} onChange={e => updateFilter("risk", e.target.value)}>
          <option value="">All Risk Levels</option>
          <option value="critical">Critical Activity</option>
          <option value="deleted">Deleted Only</option>
          <option value="restored">Restored Only</option>
        </select>
        <input aria-label="From date" className="af-input" type="date" value={filters.from} onChange={e => updateFilter("from", e.target.value)} />
        <input aria-label="To date" className="af-input" type="date" value={filters.to} onChange={e => updateFilter("to", e.target.value)} />
        <button className="header-action-button" type="button" onClick={() => { if (focusEventId) setSearchParams({}); setFilters(current => ({ ...current, eventId: "", from: todayIso(), to: todayIso() })); }}>Today</button>
        <button className="header-action-button" type="button" onClick={() => {
          if (focusEventId) setSearchParams({});
          setFilters(current => ({ ...current, eventId: "", from: daysAgoIso(6), to: todayIso() }));
        }}>7 Days</button>
        <button className="header-action-button" type="button" onClick={exportActivity}>Export CSV</button>
        <button className="header-action-button" disabled={!hasFilters} type="button" onClick={clearFilters}>Clear</button>
        <label className="activity-views-toggle">
          <input type="checkbox" checked={showViews} onChange={e => setShowViews(e.target.checked)} />
          <span>Show Page Views</span>
        </label>
      </section>

      <section className="activity-tabs" aria-label="Activity report views">
        <button className={view === "audit" ? "active" : ""} type="button" onClick={() => setView("audit")}>
          Actions
        </button>
        <button className={view === "sessions" ? "active" : ""} type="button" onClick={() => setView("sessions")}>
          Sessions
        </button>
      </section>

      {view === "audit" && (
      <section className="content-card activity-table-card">
        <div className="section-head">
          <div>
            <span className="card-label">Actions</span>
            <h2>Changes and Sign-Ins</h2>
          </div>
          <div className="activity-head-actions">
            <StatusPill tone="neutral">{visibleLogs.length} Events</StatusPill>
            <button className="header-action-button" type="button" onClick={() => load(false)}>Refresh</button>
          </div>
        </div>
        <div className="activity-table-shell" tabIndex={0} role="region" aria-label="Activity table (scrolls sideways)">
          <table className="activity-audit-table">
            <thead>
              <tr>
                <th>Time</th>
                <th>Employee</th>
                <th>Area</th>
                <th>Action</th>
                <th>Record</th>
                <th>Changes / Reason</th>
                <th>Tamper Check</th>
                <th>Control</th>
              </tr>
            </thead>
            <tbody>
              {visibleLogs.map(log => (
                <tr key={log.id} className={String(log.id) === filters.eventId ? "activity-row-focus" : undefined}>
                  <td><strong>{log.at}</strong><small>{log.ipAddress}</small></td>
                  <td><strong>{log.actorName}</strong><small>{sentence(log.actorRole)}</small></td>
                  <td><strong>{moduleName(log.module)}</strong>{log.entityType && log.entityType !== "panel" && <small>{sentence(log.entityType)}</small>}</td>
                  <td><StatusPill tone={actionTone[log.action] || "neutral"}>{actionName(log.action)}</StatusPill></td>
                  <td><strong>{recordName(log)}</strong>{log.entityId && String(log.entityId) !== log.entityLabel ? <small>ID {log.entityId}</small> : null}</td>
                  <td>
                    {log.reason && <p className="activity-reason"><strong>Reason:</strong> {log.reasonCategory ? `${log.reasonCategory.replaceAll("_", " ")} · ` : ""}{log.reason}</p>}
                    <ChangeList changes={log.details?.changes} />
                    <RelatedDetails details={log.details} />
                    {!log.reason && !log.details?.changes && <small>No Field Changes Recorded</small>}
                  </td>
                  <td>{log.hashVerified ? <small title={`Hash ${log.entryHash}`}>Verified</small> : <small>—</small>}</td>
                  <td>
                    <div className="activity-table-actions">
                      {log.canRestore && (
                        <button className="header-action-button" type="button" disabled={restoringId === log.id} onClick={() => restoreLog(log)}>
                          {restoringId === log.id ? "Restoring..." : "Restore"}
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
              {!loading && visibleLogs.length === 0 && (
                <tr>
                  <td colSpan="8">
                    <p className="finance-empty">No audit events found. Change filters or wait for portal activity to appear.</p>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
      )}

      {view === "sessions" && (
      <section className="content-card activity-table-card">
        <div className="section-head">
          <div>
            <span className="card-label">Sessions</span>
            <h2>Login Duration Report</h2>
          </div>
          <StatusPill tone="neutral">{data?.sessions?.length || 0} Sessions</StatusPill>
        </div>
        <div className="activity-table-shell" tabIndex={0} role="region" aria-label="Activity table (scrolls sideways)">
          <table className="activity-session-table">
            <thead>
              <tr>
                <th>Employee</th>
                <th>Role</th>
                <th>Login</th>
                <th>Last Activity</th>
                <th>Logout</th>
                <th>Duration</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {(data?.sessions || []).map(session => (
                <tr key={session.id}>
                  <td><strong>{session.name}</strong><small>{session.email || "—"}</small></td>
                  <td>{sentence(session.role)}</td>
                  <td>{session.loginAt}</td>
                  <td>{session.lastActivityAt}</td>
                  <td>{session.logoutAt}</td>
                  <td><strong>{session.active ? "Running" : `${session.durationMinutes} min`}</strong></td>
                  <td><StatusPill tone={session.active ? "success" : "neutral"}>{session.active ? "Active" : "Closed"}</StatusPill></td>
                </tr>
              ))}
              {!loading && (data?.sessions || []).length === 0 && (
                <tr>
                  <td colSpan="7"><p className="finance-empty">No sessions found for this report.</p></td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
      )}
    </AdminWorkspaceLayout>
  );
}
