import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PunctualityPill } from "./punctuality";
import { JobAlerts } from "./JobAlerts";
import { QuickDispatch } from "./QuickDispatch";
import { AddGoodsModal } from "./AddGoodsModal";
import { pointBadge } from "./jobPoints";
import { useNavigate, useSearchParams } from "react-router-dom";
import { getDriverChats } from "../../../api/adminApi";
import { getRealtimeSocket, joinAdminChatRoom, leaveAdminChatRoom, subscribeJobUpdates } from "../../../api/realtime";
import { addJobNote, deleteJob, getJobNotes, getJobs, replaceJobVehicle, updateJobStatus } from "../../../api/jobApi";
import { DeleteReasonModal } from "../../../components/DeleteReasonModal";
import { JobDeleteModal } from "./JobDeleteModal";
import { StateNotice } from "../../../components/StateNotice";
import { StatusPill } from "../../../components/StatusPill";
import { DriverChatWidget } from "../DriverChatWidget";
import { AdminWorkspaceLayout } from "../AdminWorkspaceLayout";
import { getAuthSession } from "../../../utils/authSession";
import { dispatchBlockLabel, withComplianceOverride } from "../../../utils/complianceOverride";
import { saveAssignment } from "../../../utils/assignment";
import { formatUkWall, ukMinutes, ukNow } from "../../../utils/ukJobTime";
import JobRouteMapModal from "./JobRouteMapModal";
import "./JobsListPage.css";
import { ImportJobsModal } from "./ImportJobsModal";
import { JobStopsEditor } from "./JobStopsEditor";
import { confirmDialog, promptDialog, toast } from "../../../components/AppDialog";
import { apiErrorMessage } from "../../../utils/apiError";

const STATUS_OPTIONS = [
  { value: "", label: "All statuses" },
  { value: "planned", label: "Planned" },
  { value: "loading", label: "Loading" },
  { value: "active", label: "Active" },
  { value: "completed", label: "Completed" },
  { value: "blocked", label: "Blocked" },
  { value: "failed", label: "Failed" },
  { value: "cancelled", label: "Cancelled" }
];

const PRIORITY_OPTIONS = [
  { value: "", label: "All priorities" },
  { value: "standard", label: "Standard" },
  { value: "priority", label: "Priority" },
  { value: "critical", label: "Critical" }
];

const SORT_OPTIONS = [
  { value: "date_asc", label: "Start date ↑" },
  { value: "date_desc", label: "Start date ↓" },
  { value: "freight_desc", label: "Freight (High–Low)" },
  { value: "freight_asc", label: "Freight (Low–High)" },
  { value: "driver", label: "Driver A–Z" },
  { value: "customer", label: "Customer A–Z" },
  { value: "status", label: "Status" }
];

const DRIVER_STATUS_LABEL = {
  offered: "Offered", accepted: "Accepted", arrived_pickup: "At pickup",
  loaded: "Loaded", in_transit: "In transit", arrived_drop: "At drop",
  delivered: "Delivered", failed_delivery: "Failed", declined: "Declined"
};

const DRIVER_STATUS_TONE = {
  offered: "warning", accepted: "neutral", arrived_pickup: "warning",
  loaded: "warning", in_transit: "success", arrived_drop: "warning",
  delivered: "success", failed_delivery: "danger", declined: "danger"
};

const JOB_TABS = [
  { key: "upcoming", label: "Upcoming" },
  { key: "overdue", label: "Overdue / missed" },
  { key: "intransit", label: "In transit" },
  { key: "completed", label: "Completed" },
  { key: "history", label: "All jobs" }
];

const TAB_STATUSES = {
  upcoming: ["planned", "loading"],
  // Not started, and the collection date is already behind us. These never appear under Upcoming.
  overdue: ["planned", "loading"],
  intransit: ["active"],
  completed: ["completed"],
  history: ["planned", "loading", "active", "completed", "blocked", "failed", "cancelled"]
};

const STATUS_LABEL = {
  planned: "Planned", loading: "Loading", active: "In transit", completed: "Completed",
  blocked: "Blocked", failed: "Failed", cancelled: "Cancelled"
};

const STATUS_TONE = {
  planned: "neutral", loading: "warning", active: "success",
  completed: "neutral", blocked: "danger", failed: "danger", cancelled: "neutral"
};

const PRIORITY_TONE = { standard: "neutral", priority: "warning", critical: "danger" };

function getWeekRange(offset = 0) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(new Date()).filter(part => part.type !== "literal").map(part => [part.type, part.value]));
  const today = new Date(Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day)));
  const day = today.getUTCDay();
  const monday = new Date(today);
  monday.setUTCDate(today.getUTCDate() - (day === 0 ? 6 : day - 1) + offset * 7);
  const sunday = new Date(monday);
  sunday.setUTCDate(monday.getUTCDate() + 6);
  return { start: monday.toISOString().slice(0, 10), end: sunday.toISOString().slice(0, 10) };
}

function fmtWeekLabel(start, end) {
  const opts = { day: "numeric", month: "short" };
  const format = value => new Date(`${value}T12:00:00Z`).toLocaleDateString("en-GB", { ...opts, timeZone: "UTC" });
  return `${format(start)} – ${format(end)}`;
}

function toDateInputValue(rawStr) {
  if (!rawStr) return "";
  const match = String(rawStr).match(/^(\d{4}-\d{2}-\d{2})/);
  return match?.[1] || "";
}

function fmtDateInputLabel(value) {
  if (!value) return "";
  const [year, month, day] = value.split("-").map(Number);
  const d = new Date(year, month - 1, day);
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

function abbrevAddr(addr) {
  if (!addr || addr === "—") return "—";
  return addr.split(",")[0].trim();
}

function extractUkPostcode(addr) {
  if (!addr || addr === "—") return "—";
  const text = String(addr).toUpperCase().replace(/\s+/g, " ");
  const match = text.match(/\b([A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2})\b/);
  return match ? match[1].replace(/\s+/g, "") : abbrevAddr(addr);
}

function driverTone(driver, assigned) {
  if (!assigned) return "neutral";
  if (!driver) return "warning";
  if (driver.compliance_status === "blocked") return "danger";
  if (driver.shift_status === "ready") return "success";
  return "warning";
}

function vehicleTone(vehicle, assigned) {
  if (!assigned) return "neutral";
  if (!vehicle) return "warning";
  if (["maintenance", "stopped"].includes(vehicle.status)) return "danger";
  if (vehicle.status === "available") return "success";
  return "warning";
}

function trolleyTone(trolley, assigned) {
  if (!assigned) return "neutral";
  if (!trolley) return "warning";
  if (trolley.status === "maintenance") return "danger";
  if (trolley.status === "available") return "success";
  return "warning";
}

// Open job with no driver or no truck. Same rule as "Assignment gaps" on the server.
function isAssignmentGap(job) {
  return ["planned", "loading", "active"].includes(job.status) && (!job.driverAssigned || !job.vehicleAssigned);
}

function jobDateKey(job) {
  return toDateInputValue(job.departureRaw || job.loadingDoneTime || job.etaRaw);
}

function isOverdueToStart(job) {
  const jobDate = jobDateKey(job);
  return ["planned", "loading"].includes(job.status) && Boolean(jobDate) && jobDate < ukNow().slice(0, 10);
}

function isPodPending(job) {
  return job.status === "completed" &&
    !["uploaded", "verified"].includes(String(job.podStatus || "").toLowerCase());
}

function fmtMins(mins) {
  if (!mins) return "—";
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function fmtTimeFull(rawStr) {
  return formatUkWall(rawStr);
}

function fmtRouteStamp(rawStr, fallback = "") {
  if (rawStr) return formatUkWall(rawStr);
  return fallback && fallback !== "—" ? fallback : "TBD";
}

function fmtGBP(n) {
  return `£${Number(n).toFixed(2)}`;
}

function sortJobs(jobs, sortBy) {
  const arr = [...jobs];
  switch (sortBy) {
    case "date_asc":   return arr.sort((a, b) => (a.departureRaw || "").localeCompare(b.departureRaw || ""));
    case "date_desc":  return arr.sort((a, b) => (b.departureRaw || "").localeCompare(a.departureRaw || ""));
    case "freight_desc": return arr.sort((a, b) => Number(b.freightValue || 0) - Number(a.freightValue || 0));
    case "freight_asc":  return arr.sort((a, b) => Number(a.freightValue || 0) - Number(b.freightValue || 0));
    case "driver":     return arr.sort((a, b) => (a.driver || "").localeCompare(b.driver || ""));
    case "customer":   return arr.sort((a, b) => (a.customer || "").localeCompare(b.customer || ""));
    case "status":     return arr.sort((a, b) => (a.status || "").localeCompare(b.status || ""));
    default:           return arr;
  }
}

function exportCsv(name, rows) {
  const csv = rows.map(row => row.map(v => `"${String(v ?? "").replaceAll('"', '""')}"`).join(",")).join("\n");
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

function JobDetailsModal({ job, onClose }) {
  const [tab, setTab] = useState(job._openTab || "notes");
  const [notes, setNotes] = useState([]);
  const [showForm, setShowForm] = useState(false);
  const [noteText, setNoteText] = useState("");
  const [authorName, setAuthorName] = useState(() => getAuthSession()?.name || "");
  const [saving, setSaving] = useState(false);
  const [noteError, setNoteError] = useState("");

  useEffect(() => {
    getJobNotes(job.id).then(res => setNotes(res.data.notes || [])).catch(() => {});
  }, [job.id]);

  async function submitNote(e) {
    e.preventDefault();
    if (!noteText.trim()) return;
    setSaving(true);
    setNoteError("");
    try {
      await addJobNote(job.id, { note_text: noteText.trim(), author_name: authorName.trim() || "Admin" });
      const res = await getJobNotes(job.id);
      setNotes(res.data.notes || []);
      setNoteText("");
      setShowForm(false);
    } catch (err) {
      setNoteError(apiErrorMessage(err, "Could not add note."));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="relay-modal-overlay" onClick={onClose}>
      <div className="rjd-modal" onClick={e => e.stopPropagation()}>
        <div className="rjd-modal-head">
          <span className="rjd-modal-title">Job {job.code} details</span>
          <button className="rjd-modal-close" type="button" onClick={onClose}>✕</button>
        </div>

        <div className="rjd-tabs">
          <button className={tab === "payout" ? "active" : ""} type="button" onClick={() => setTab("payout")}>Cost & contribution</button>
          <button className={tab === "notes" ? "active" : ""} type="button" onClick={() => setTab("notes")}>Notes</button>
          <button className={tab === "shipment" ? "active" : ""} type="button" onClick={() => setTab("shipment")}>Shipment Details</button>
        </div>

        <div className="rjd-modal-body">
          {tab === "payout" && (
            <div className="rjd-payout-section">
              {job.economics ? (
                <>
                  <table className="rjd-payout-table">
                    <thead>
                      <tr><th>Cost Item</th><th>Amount</th></tr>
                    </thead>
                    <tbody>
                      <tr><td>Fuel Cost ({job.economics.fuelSource === "receipts" ? "receipts" : "estimate"})</td><td>£{Number(job.economics.fuelCost || 0).toFixed(2)}</td></tr>
                      <tr><td>Driver Cost</td><td>£{Number(job.economics.driverCost || 0).toFixed(2)}</td></tr>
                      <tr><td>Fleet Cost</td><td>£{Number(job.economics.fleetCost || 0).toFixed(2)}</td></tr>
                      {Number(job.economics.recordedExpenses || 0) > 0 && <tr><td>Other Driver Expenses</td><td>£{Number(job.economics.recordedExpenses).toFixed(2)}</td></tr>}
                      <tr className="rjd-payout-subtotal"><td><strong>Total Cost</strong></td><td><strong>£{Number(job.economics.totalCost || 0).toFixed(2)}</strong></td></tr>
                      <tr><td>Suggested Price</td><td>£{Number(job.economics.suggestedPrice || 0).toFixed(2)}</td></tr>
                      <tr><td>Freight Charged</td><td>{job.freight || "—"}</td></tr>
                    </tbody>
                  </table>
                  <div className={`rjd-payout-pl ${job.isProfitable === true ? "profit" : job.isProfitable === false ? "loss" : ""}`}>
                    <span>{job.isProfitable == null ? "Contribution unavailable" : `${job.economics.basis === "actual" ? "Actual" : "Estimated"} Contribution ${job.isProfitable ? "Profit" : "Loss"}`}</span>
                    <strong>
                      {job.profitLossValue !== null && job.profitLossValue !== undefined
                        ? `${job.profitLossValue >= 0 ? "+" : "-"}£${Math.abs(job.profitLossValue).toFixed(2)}`
                        : "—"}
                    </strong>
                  </div>
                </>
              ) : (
                <table className="rjd-payout-table">
                  <thead>
                    <tr><th>ID</th><th>Freight Charged</th><th>Total</th></tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td>{job.code}</td>
                      <td>{job.freight || "—"}</td>
                      <td>{job.freight || "—"}</td>
                    </tr>
                    <tr className="rjd-payout-total">
                      <td></td>
                      <td><strong>Estimated payout</strong></td>
                      <td><strong>{job.freight || "—"}</strong></td>
                    </tr>
                  </tbody>
                </table>
              )}
            </div>
          )}

          {tab === "notes" && (
            <div className="rjd-notes-tab">
              {!showForm && (
                <button className="rjd-add-note-btn" type="button" onClick={() => setShowForm(true)}>
                  + Add a note
                </button>
              )}
              {showForm && (
                <form className="rjd-note-form" onSubmit={submitNote}>
                  <div className="rjd-note-form-field">
                    <label className="rjd-note-form-label">Load</label>
                    <div className="rjd-note-load-display">{job.code}</div>
                  </div>
                  <input
                    className="rjd-note-author-input"
                    placeholder="Your name"
                    value={authorName}
                    onChange={e => setAuthorName(e.target.value)}
                    required
                  />
                  <textarea
                    className="rjd-note-textarea"
                    placeholder="Type your note here"
                    value={noteText}
                    onChange={e => setNoteText(e.target.value)}
                    rows={3}
                    required
                  />
                  {noteError && <p className="relay-note-error">{noteError}</p>}
                  <div className="rjd-note-form-actions">
                    <button type="button" className="rjd-cancel-btn" onClick={() => { setShowForm(false); setNoteText(""); setNoteError(""); }}>Cancel</button>
                    <button type="submit" className="rjd-submit-btn" disabled={saving || !noteText.trim()}>
                      {saving ? "Saving..." : "Submit"}
                    </button>
                  </div>
                </form>
              )}
              <div className="rjd-notes-list">
                {notes.length === 0 && <p className="rjd-notes-empty">There are no notes for this job</p>}
                {notes.map(note => (
                  <div className="relay-note-item" key={note.id}>
                    <div className="relay-note-header">
                      <strong>{note.author_name}</strong>
                      <span>{note.createdAtLabel || "Time not recorded"}</span>
                    </div>
                    <p>{note.note_text}</p>
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === "shipment" && (
            <table className="rjd-shipment-table">
              <thead>
                <tr><th>ID</th><th>Reference #&apos;s</th><th>Special services</th></tr>
              </thead>
              <tbody>
                <tr>
                  <td>{job.code}</td>
                  <td>
                    {job.routeCode && job.routeCode !== "—" && <div><strong>Route Code</strong> {job.routeCode}</div>}
                    <div><strong>Job ID</strong> {job.code}</div>
                    {job.lane && job.lane !== "—" && <div><strong>Lane</strong> {job.lane}</div>}
                  </td>
                  <td>{job.loadType || "—"}</td>
                </tr>
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
}

function JobNotesSection({ jobId }) {
  const [notes, setNotes] = useState([]);
  const [noteText, setNoteText] = useState("");
  const [authorName, setAuthorName] = useState(() => getAuthSession()?.name || "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    getJobNotes(jobId).then(res => setNotes(res.data.notes || [])).catch(() => {});
  }, [jobId]);

  async function submit(e) {
    e.preventDefault();
    if (!noteText.trim()) return;
    setSaving(true);
    setError("");
    try {
      await addJobNote(jobId, { note_text: noteText.trim(), author_name: authorName.trim() || "Admin" });
      const res = await getJobNotes(jobId);
      setNotes(res.data.notes || []);
      setNoteText("");
    } catch (err) {
      setError(apiErrorMessage(err, "Could not add note."));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="relay-notes-section">
      <div className="relay-notes-label">Job Notes</div>
      <div className="relay-notes-list">
        {notes.length === 0 && <p className="relay-notes-empty">No notes yet — add one below.</p>}
        {notes.map(note => (
          <div className="relay-note-item" key={note.id}>
            <div className="relay-note-header">
              <strong>{note.author_name}</strong>
              <span>{note.createdAtLabel || "Time not recorded"}</span>
            </div>
            <p>{note.note_text}</p>
          </div>
        ))}
      </div>
      <form className="relay-note-form" onSubmit={submit}>
        <input
          className="relay-note-author"
          placeholder="Your name"
          value={authorName}
          onChange={e => setAuthorName(e.target.value)}
          required
        />
        <textarea
          className="relay-note-input"
          placeholder="Add a note — e.g. issue found, delay reason, update from driver..."
          value={noteText}
          onChange={e => setNoteText(e.target.value)}
          rows={2}
          required
        />
        {error && <p className="relay-note-error">{error}</p>}
        <button className="header-action-button" disabled={saving || !noteText.trim()} type="submit">
          {saving ? "Saving..." : "Add Note"}
        </button>
      </form>
    </div>
  );
}

export function JobsListPage() {
  const navigate = useNavigate();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [searchParams] = useSearchParams();
  // "Find a load" on the dashboard opens this page with ?q=<text>.
  const [search, setSearch] = useState(() => searchParams.get("q") || "");
  // Links can open a tab and a chip directly, e.g. ?tab=overdue (missed collection) or ?attention=eta_risk.
  const [tab, setTab] = useState(() => (JOB_TABS.some(t => t.key === searchParams.get("tab")) ? searchParams.get("tab") : "upcoming"));
  // null = all weeks (Upcoming used to show only this week, so next week's jobs looked missing).
  const [weekOffset, setWeekOffset] = useState(null);
  const [selectedDate, setSelectedDate] = useState("");
  const [showUnassignedOnly, setShowUnassignedOnly] = useState(false);
  const [statusFilter, setStatusFilter] = useState("");
  const [priorityFilter, setPriorityFilter] = useState("");
  const [sortBy, setSortBy] = useState("date_asc");
  const [attentionFilter, setAttentionFilter] = useState(() => searchParams.get("attention") || "");
  // Phone only: the filter row is folded behind one button so the first job is on screen.
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [expandedIds, setExpandedIds] = useState(new Set());
  const [goodsTarget, setGoodsTarget] = useState(null);
  const closeGoods = useCallback(() => setGoodsTarget(null), []);
  const [busyId, setBusyId] = useState(null);
  const [blockTarget, setBlockTarget] = useState(null);
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [delayTarget, setDelayTarget] = useState(null);
  const [delayReason, setDelayReason] = useState("");
  const [replaceTarget, setReplaceTarget] = useState(null);
  const [replaceVehicleId, setReplaceVehicleId] = useState("");
  const [replaceReason, setReplaceReason] = useState("");
  const [replaceErr, setReplaceErr] = useState("");
  const [replacePlace, setReplacePlace] = useState("");
  const [notesModalJob, setNotesModalJob] = useState(null);
  const [routeMapJob, setRouteMapJob] = useState(null);
  const [chatModalJob, setChatModalJob] = useState(null);
  const [chatDrivers, setChatDrivers] = useState([]);
  const [showImport, setShowImport] = useState(false);

  const loadVersion = useRef(0);
  // Finished jobs older than ~60 days are only loaded on request (keeps the page fast with years of data).
  const allHistoryRef = useRef(false);
  const [allHistory, setAllHistory] = useState(false);
  function load() {
    const version = ++loadVersion.current;
    return getJobs(allHistoryRef.current ? { history: "all" } : undefined)
      .then(r => { if (version === loadVersion.current) { setData(r.data); setError(""); } })
      .catch(() => { if (version === loadVersion.current) setError("Could not load jobs. Please refresh."); })
      .finally(() => { if (version === loadVersion.current) setLoading(false); });
  }

  useEffect(() => { load(); }, []);

  function loadChatDrivers() {
    return getDriverChats()
      .then(res => setChatDrivers(res.data.drivers || []))
      .catch(() => {});
  }

  useEffect(() => { loadChatDrivers(); }, []);

  useEffect(() => {
    const socket = getRealtimeSocket();
    const handleJobUpdate = () => load();
    const handleDriverMessage = () => loadChatDrivers();
    socket.connect();
    const unsubscribe = subscribeJobUpdates(handleJobUpdate);
    joinAdminChatRoom();
    socket.on("driver-chat:message", handleDriverMessage);
    return () => {
      unsubscribe();
      socket.off("driver-chat:message", handleDriverMessage);
      leaveAdminChatRoom();
    };
  }, []);

  const weekRange = useMemo(() => (weekOffset == null ? null : getWeekRange(weekOffset)), [weekOffset]);

  function toggleExpanded(id) {
    setExpandedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  function toggleAttention(key) {
    setAttentionFilter(prev => prev === key ? "" : key);
  }

  function clearAllFilters() {
    setSearch(""); setStatusFilter(""); setPriorityFilter("");
    setAttentionFilter(""); setShowUnassignedOnly(false); setSelectedDate("");
  }

  const activeFilterCount = [selectedDate, statusFilter, priorityFilter, attentionFilter, showUnassignedOnly, weekOffset != null]
    .filter(Boolean).length;
  const hasActiveFilters = Boolean(search || statusFilter || priorityFilter || attentionFilter || showUnassignedOnly || selectedDate);

  // The week selector applies to Upcoming and In transit only; it is hidden on the other tabs.
  function jobMatchesDateRange(job, tabId) {
    const jobDate = jobDateKey(job);
    if (tabId === "overdue") return isOverdueToStart(job) && (!selectedDate || jobDate === selectedDate);
    if (tabId === "upcoming" && isOverdueToStart(job)) return false;
    if (selectedDate) return jobDate === selectedDate;
    if (jobDate && weekRange && tabId !== "completed" && tabId !== "history") {
      return jobDate >= weekRange.start && jobDate <= weekRange.end;
    }
    return true;
  }

  // Search / status / priority only. "Needs attention" counts use this, so they match the server
  // numbers on Overview and Dispatch whatever tab or week is open.
  const searchFilteredJobs = useMemo(() => {
    const query = search.trim().toLowerCase();
    return (data?.jobs || []).filter(job => {
      if (statusFilter && job.status !== statusFilter) return false;
      if (priorityFilter && job.priority !== priorityFilter) return false;
      if (showUnassignedOnly && !isAssignmentGap(job)) return false;
      if (!query) return true;
      return [job.code, job.customer, job.driver, job.vehicle, job.trailer,
              job.pickupAddress, job.dropAddress, job.lane, job.routeCode, job.loadType,
              job.reference, job.loadId]
        .some(v => String(v || "").toLowerCase().includes(query));
    });
  }, [data, search, showUnassignedOnly, statusFilter, priorityFilter]);

  const baseFilteredJobs = useMemo(() => {
    const statusSet = new Set(TAB_STATUSES[tab] || []);
    return searchFilteredJobs.filter(job => statusSet.has(job.status) && jobMatchesDateRange(job, tab));
  }, [searchFilteredJobs, tab, weekRange, selectedDate]);

  const filteredJobs = useMemo(() => {
    // An attention filter shows every matching job, not only the ones in the open tab.
    return (attentionFilter ? searchFilteredJobs : baseFilteredJobs).filter(job => {
      if (attentionFilter === "eta_risk" && !job.etaRisk) return false;
      if (attentionFilter === "unassigned" && !isAssignmentGap(job)) return false;
      if (attentionFilter === "pod_pending" && !isPodPending(job)) return false;
      if (attentionFilter === "blocked" && job.status !== "blocked") return false;
      if (attentionFilter === "critical" && job.priority !== "critical") return false;
      return true;
    });
  }, [baseFilteredJobs, searchFilteredJobs, attentionFilter]);

  const jobs = useMemo(() => sortJobs(filteredJobs, sortBy), [filteredJobs, sortBy]);

  const tabCounts = useMemo(() => {
    const all = data?.jobs || [];
    return {
      upcoming: all.filter(j => TAB_STATUSES.upcoming.includes(j.status) && jobMatchesDateRange(j, "upcoming")).length,
      overdue: all.filter(j => TAB_STATUSES.overdue.includes(j.status) && jobMatchesDateRange(j, "overdue")).length,
      intransit: all.filter(j => TAB_STATUSES.intransit.includes(j.status) && jobMatchesDateRange(j, "intransit")).length,
      completed: all.filter(j => TAB_STATUSES.completed.includes(j.status) && jobMatchesDateRange(j, "completed")).length,
      history: all.filter(j => TAB_STATUSES.history.includes(j.status) && jobMatchesDateRange(j, "history")).length
    };
  }, [data, weekRange, selectedDate]);

  const attentionCounts = useMemo(() => ({
    eta_risk:    searchFilteredJobs.filter(j => j.etaRisk).length,
    unassigned:  searchFilteredJobs.filter(isAssignmentGap).length,
    pod_pending: searchFilteredJobs.filter(isPodPending).length,
    blocked:     searchFilteredJobs.filter(j => j.status === "blocked").length,
    critical:    searchFilteredJobs.filter(j => j.priority === "critical" && ["planned", "loading", "active"].includes(j.status)).length
  }), [searchFilteredJobs]);

  async function assign(job, payload, busyKey, problem = "") {
    if (problem && !(await confirmDialog({
      title: "The goods do not fit this trailer", message: `This trailer is ${problem}. Use it anyway?`, confirmLabel: "Use it anyway", cancelLabel: "Choose another"
    }))) return;
    const collectionPassed = job.departureRaw && job.departureRaw < ukNow();
    if (payload.driver_id && ["planned", "loading"].includes(job.status) && collectionPassed &&
      !(await confirmDialog({
        title: `Collection time for ${job.code} has passed`,
        message: `It was planned for ${fmtTimeFull(job.departureRaw)}. Assign the driver anyway? You may want to agree a new time with the customer first.`,
        confirmLabel: "Assign anyway"
      }))) return;
    setError("");
    setBusyId(`${busyKey}-${job.id}`);
    try {
      const message = await saveAssignment(job, payload);
      if (message && job.started) toast(message, "success");
      await load();
    } catch (err) {
      setError(apiErrorMessage(err, "Job could not be updated."));
    } finally {
      setBusyId(null);
    }
  }

  async function setStatus(job, status) {
    setError("");
    if (status === "blocked") {
      setBlockTarget(job); // Asks for the reason, then handleBlock saves it.
      return;
    }
    let reason;
    if (["failed", "cancelled"].includes(status)) {
      reason = await promptDialog({
        title: `Mark ${job.code || "this job"} as ${status}?`,
        message: status === "failed"
          ? "The job is closed as not delivered. Record why, so customer service and finance know."
          : "The job is cancelled and its driver, truck and trailer are released.",
        label: "Reason",
        placeholder: status === "failed" ? "e.g. Site closed on arrival, customer rebooking for Monday" : "e.g. Customer cancelled the order",
        minLength: 3,
        confirmLabel: status === "failed" ? "Mark failed" : "Cancel job",
        tone: "danger"
      });
      if (!reason) return;
    }
    setBusyId(job.id);
    try {
      const { data: saved } = await withComplianceOverride(extra => updateJobStatus(job.id, { status, reason, ...extra }));
      if (saved?.takenOff?.length) toast(saved.message, "warning");
      await load();
    } catch (err) {
      setError(apiErrorMessage(err, "Job status could not be updated."));
    } finally {
      setBusyId(null);
    }
  }

  // Block keeps the job open with a reason (it is not a cancel): same status call as Dispatch.
  async function handleBlock(payload) {
    if (!blockTarget) return;
    setError("");
    setBusyId(blockTarget.id);
    try {
      await updateJobStatus(blockTarget.id, { status: "blocked", reason: payload?.reason });
      setBlockTarget(null);
      await load();
    } catch (err) {
      setError(apiErrorMessage(err, "Job could not be blocked."));
    } finally {
      setBusyId(null);
    }
  }

  async function handleDelete(payload) {
    if (!deleteTarget) return;
    setError("");
    setBusyId(deleteTarget.id);
    try {
      await deleteJob(deleteTarget.id, payload);
      setDeleteTarget(null);
      await load();
    } catch (err) {
      setError(apiErrorMessage(err, "Job could not be deleted."));
      setDeleteTarget(null);
    } finally {
      setBusyId(null);
    }
  }

  async function submitDelay() {
    if (!delayTarget || !delayReason.trim()) return;
    setError("");
    setBusyId(delayTarget.id);
    try {
      await updateJobStatus(delayTarget.id, { status: delayTarget.status, reason: delayReason.trim(), delay_reason: delayReason.trim() });
      setDelayTarget(null);
      setDelayReason("");
      await load();
    } catch (err) {
      setError(apiErrorMessage(err, "Delay could not be reported."));
    } finally {
      setBusyId(null);
    }
  }

  async function submitReplaceVehicle() {
    if (!replaceTarget || !replaceVehicleId || !replaceReason.trim()) return;
    setReplaceErr("");
    setBusyId(replaceTarget.id);
    try {
      await withComplianceOverride(extra => replaceJobVehicle(replaceTarget.id, { vehicle_id: Number(replaceVehicleId), reason: replaceReason.trim(), meeting_place: replacePlace.trim() || undefined, ...extra }));
      setReplaceTarget(null);
      setReplaceVehicleId("");
      setReplaceReason("");
      await load();
    } catch (err) {
      setReplaceErr(apiErrorMessage(err, "Vehicle could not be replaced."));
    } finally {
      setBusyId(null);
    }
  }

  function exportJobs() {
    exportCsv("jobs-dispatch.csv", [
      ["Job code", "Customer", "Lane", "Load", "Priority", "Driver", "Vehicle", "Trailer",
       "Departure", "ETA", "Distance (mi)", "Status", "Freight GBP", "POD Status"],
      ...jobs.map(job => [job.code, job.customer, job.lane, job.loadType, job.priority,
        job.driver, job.vehicle, job.trailer, job.departureRaw, job.etaRaw,
        job.distanceMiles || "", job.status, job.freightValue, job.podStatus])
    ]);
  }

  const weekLabel = weekRange ? fmtWeekLabel(weekRange.start, weekRange.end) : "All weeks";

  const ATTENTION_CHIPS = [
    { key: "eta_risk",    label: "ETA risk",     tone: "danger"  },
    { key: "unassigned",  label: "Unassigned",   tone: "warning" },
    { key: "pod_pending", label: "POD pending",  tone: "warning" },
    { key: "blocked",     label: "Blocked",      tone: "danger"  },
    { key: "critical",    label: "Critical",     tone: "danger"  }
  ];

  return (
    <AdminWorkspaceLayout
      badge="Jobs"
      title="Jobs"
      highlights={[]}
      hideHeaderIntro
      className="jobs-page-shell"
    >
      <div className="relay-page">

        <section className="jobs-workspace-card">
        {/* ── Command bar: view tabs + page actions ── */}
        <div className="jb-command-bar">
          <div className="jb-tabs" role="tablist" aria-label="Job views">
            {JOB_TABS.map(item => (
              <button
                key={item.key}
                className={tab === item.key ? "active" : ""}
                type="button"
                role="tab"
                aria-selected={tab === item.key}
                onClick={() => { setTab(item.key); setAttentionFilter(""); }}
              >
                {item.label}
                <span className={`jb-tab-count${item.key === "intransit" && tabCounts.intransit ? " live" : ""}`}>{tabCounts[item.key]}</span>
              </button>
            ))}
          </div>
          <div className="jb-actions">
            <button className="jb-btn subtle" type="button" onClick={load}>
              <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M16 10a6 6 0 1 1-1.8-4.3M16 3.5V6h-2.5" /></svg>
              Refresh
            </button>
            <button className="jb-btn subtle" type="button" onClick={exportJobs}>
              <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 3v9m0 0-3.5-3.5M10 12l3.5-3.5M4 14.5V16h12v-1.5" /></svg>
              Export
            </button>
            <button className="jb-btn subtle" type="button" onClick={() => setShowImport(true)}>
              <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 13V4m0 0L6.5 7.5M10 4l3.5 3.5M4 14.5V16h12v-1.5" /></svg>
              Upload CSV
            </button>
            <button className="jb-btn primary" type="button" onClick={() => navigate("/admin/jobs/new")}>
              <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 4v12M4 10h12" /></svg>
              New job
            </button>
          </div>
        </div>

        {/* ── Filters ── */}
        <div className={`jb-filters${filtersOpen ? " open" : ""}`}>
          <label className="jb-search">
            <svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="9" cy="9" r="5.5" /><path d="m13 13 3.5 3.5" /></svg>
            <input
              placeholder="Search job, reference, load ID, place or driver"
              type="search"
              value={search}
              onChange={e => setSearch(e.target.value)}
            />
          </label>
          <button
            className={`jb-filter-toggle${activeFilterCount ? " has-active" : ""}`}
            type="button"
            aria-expanded={filtersOpen}
            onClick={() => setFiltersOpen(open => !open)}
          >
            {filtersOpen ? "Hide filters" : "Filters"}{activeFilterCount ? ` · ${activeFilterCount}` : ""}
          </button>

          {["upcoming", "intransit"].includes(tab) && (
            <div className="jb-week" aria-label="Week">
              <button type="button" aria-label="Previous week" onClick={() => { setSelectedDate(""); setWeekOffset(o => (o == null ? 0 : o - 1)); }}>‹</button>
              <span>{selectedDate ? fmtDateInputLabel(selectedDate) : weekLabel}</span>
              <button type="button" aria-label="Next week" onClick={() => { setSelectedDate(""); setWeekOffset(o => (o == null ? 0 : o + 1)); }}>›</button>
            </div>
          )}
          {["upcoming", "intransit"].includes(tab) && (weekOffset != null || selectedDate) && (
            <button type="button" className="header-action-button" onClick={() => { setSelectedDate(""); setWeekOffset(null); }}>
              All weeks
            </button>
          )}

          <input
            className="jb-input"
            aria-label="Filter jobs by exact date"
            type="date"
            value={selectedDate}
            onChange={e => setSelectedDate(e.target.value)}
          />

          <select className="jb-input" aria-label="Status" value={statusFilter} onChange={e => setStatusFilter(e.target.value)}>
            {STATUS_OPTIONS.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
          </select>

          <select className="jb-input" aria-label="Priority" value={priorityFilter} onChange={e => setPriorityFilter(e.target.value)}>
            {PRIORITY_OPTIONS.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
          </select>

          <select className="jb-input" aria-label="Sort by" value={sortBy} onChange={e => setSortBy(e.target.value)}>
            {SORT_OPTIONS.map(opt => <option key={opt.value} value={opt.value}>Sort: {opt.label}</option>)}
          </select>

          <label className="jb-switch">
            <input type="checkbox" role="switch" checked={showUnassignedOnly} onChange={() => setShowUnassignedOnly(v => !v)} />
            <span className="jb-switch-track" aria-hidden="true"><span /></span>
            Unassigned only
          </label>
        </div>

        {/* ── Attention filters + result count ── */}
        <div className={`jb-attention${filtersOpen ? " open" : ""}`}>
          <span className="jb-attention-label">Needs attention</span>
          {ATTENTION_CHIPS.map(chip => {
            const count = attentionCounts[chip.key];
            return (
              <button
                key={chip.key}
                className={`jb-chip ${chip.tone}${attentionFilter === chip.key ? " active" : ""}${count === 0 ? " empty" : ""}`}
                type="button"
                aria-pressed={attentionFilter === chip.key}
                onClick={() => toggleAttention(chip.key)}
              >
                {chip.label}
                <strong>{count}</strong>
              </button>
            );
          })}
          {hasActiveFilters && (
            <button className="jb-link-btn" type="button" onClick={clearAllFilters}>Clear filters</button>
          )}
          <span className="jb-results">{loading ? "Loading…" : `${jobs.length} ${jobs.length === 1 ? "job" : "jobs"}`}</span>
        </div>

        <StateNotice loading={loading} error={error} />
        {!allHistory && data?.history && !data.history.allLoaded && data.history.olderFinished > 0 && (
          <p className="jb-history-note" role="status">
            Showing every open job, and finished jobs from the last {data.history.days} days.{" "}
            {data.history.olderFinished.toLocaleString("en-GB")} older finished {data.history.olderFinished === 1 ? "job is" : "jobs are"} not loaded.{" "}
            <button type="button" className="jb-link-button" onClick={() => { allHistoryRef.current = true; setAllHistory(true); setLoading(true); load(); }}>
              Load all history
            </button>
          </p>
        )}

        {/* ── Job list ── */}
        <div className="relay-job-list">
          {jobs.length > 0 && (
            <div className="jb-list-head" aria-hidden="true">
              <span />
              <span>Job</span>
              <span>Route</span>
              <span>Distance</span>
              <span>Truck · trailer</span>
              <span>Driver</span>
              <span>Status</span>
              <span className="jb-right">Freight</span>
              <span />
            </div>
          )}
          {!loading && jobs.length === 0 && (
            <div className="relay-empty">
              <p>
                {hasActiveFilters
                  ? "No jobs match your current filters."
                  : tab === "upcoming" ? (weekRange ? "No upcoming jobs this week. Use All weeks to see later ones." : "No upcoming jobs.")
                  : tab === "overdue" ? "No overdue jobs. Every planned job is still ahead of its collection date."
                  : tab === "intransit" ? "No jobs currently in transit."
                  : tab === "completed" ? "No completed jobs."
                  : "No jobs found."}
              </p>
              {hasActiveFilters && (
                <button className="header-action-button" type="button" onClick={clearAllFilters}>Clear Filters</button>
              )}
              {tab === "upcoming" && !hasActiveFilters && !(data?.jobs || []).length && (
                <button className="af-submit-btn" type="button" onClick={() => navigate("/admin/jobs/new")}>
                  Create First Job
                </button>
              )}
            </div>
          )}

          {jobs.map(job => {
            const isExpanded = expandedIds.has(job.id);
            const isBlocked = job.status === "blocked";
            const isCompleted = job.status === "completed";
            const isActive = job.status === "active";
            const isLoading = job.status === "loading";

            const assignedDriver = (data?.drivers || []).find(d => Number(d.id) === Number(job.driverId));
            const assignedVehicle = (data?.vehicles || []).find(v => Number(v.id) === Number(job.vehicleId));
            const assignedTrolley = (data?.trailers || []).find(t => Number(t.id) === Number(job.trailerId));
            const driverToneVal = driverTone(assignedDriver, job.driverAssigned);
            const vehicleToneVal = vehicleTone(assignedVehicle, job.vehicleAssigned);
            const trolleyToneVal = trolleyTone(assignedTrolley, job.trailerAssigned);

            const routeStops = Array.isArray(job.stops) ? job.stops : [];
            // Collection = "C", drops numbered 1..n, return to yard = "R". Each time says whether it is actual or planned.
            const stamp = (actualRaw, plannedRaw) => actualRaw
              ? { text: fmtRouteStamp(actualRaw), kind: "Actual" }
              : { text: fmtRouteStamp(plannedRaw), kind: "Plan" };
            const routeTimelinePoints = (job.punctuality?.points || []).map(point => {
              const stop = routeStops.find(s => String(s.id) === point.key);
              const address = point.key === "pickup" ? job.pickupAddress : point.key === "drop-1" ? job.dropAddress : stop?.address;
              return {
                key: point.key,
                index: pointBadge(point),
                name: extractUkPostcode(address),
                title: `${point.label} · ${address || ""}`,
                arrival: stamp(point.actualArrival, point.plannedArrival),
                departure: stamp(point.actualDeparture, point.plannedDeparture),
                point
              };
            });
            const routeFirst = routeTimelinePoints[0] || null;
            const routeEnd = routeTimelinePoints.filter(point => point.point.kind !== "return");
            const routeLast = routeEnd.length > 1 ? routeEnd[routeEnd.length - 1] : routeTimelinePoints[1] || null;
            const extraStops = Math.max(0, routeEnd.length - 2);
            const hasGap = ["planned", "loading", "active"].includes(job.status) && (!job.driverAssigned || !job.vehicleAssigned);
            const podPending = isPodPending(job);
            const chatDriver = chatDrivers.find(driver => Number(driver.id) === Number(job.driverId));
            const chatUnreadCount = Number(chatDriver?.unreadCount || 0);

            // "unassigned" repeats the "Unassigned" driver name just above, so it is not shown twice.
            const driverStatusLabel = job.driverJobStatus && !["—", "unassigned"].includes(job.driverJobStatus)
              ? DRIVER_STATUS_LABEL[job.driverJobStatus] || job.driverJobStatus
              : null;
            const driverStatusToneVal = DRIVER_STATUS_TONE[job.driverJobStatus] || "neutral";

            // Every stop with its time: leaving the collection, then each arrival, and how long the truck stands there.
            const travelSteps = (job.punctuality?.points || []).map((point, index) => {
              const atStart = index === 0;
              const time = atStart ? point.actualDeparture || point.plannedDeparture : point.actualArrival || point.driverEta || point.plannedArrival;
              const actual = atStart ? point.actualDeparture : point.actualArrival;
              const stay = !atStart && point.plannedArrival && point.plannedDeparture ? ukMinutes(point.plannedArrival, point.plannedDeparture) : null;
              return {
                key: point.key, label: atStart ? "Leave collection" : point.kind === "return" ? "Back to yard" : point.label,
                time: fmtTimeFull(time), done: Boolean(actual),
                address: routeTimelinePoints[index]?.title,
                note: [actual ? "Actual" : !atStart && point.driverEta ? "Driver's time" : "Plan", stay > 0 ? `${fmtMins(stay)} there` : ""].filter(Boolean).join(" · ")
              };
            });
            const dropCount = Math.max(1, (job.punctuality?.points || []).filter(point => point.kind === "drop").length);

            return (
              <div
                key={job.id}
                className={[
                  "relay-job-card",
                  isBlocked ? "cancelled" : "",
                  job.priority === "critical" ? "critical" : "",
                  job.etaRisk ? "eta-risk" : "",
                  podPending ? "pod-pending" : ""
                ].filter(Boolean).join(" ")}
              >
                {/* ── Collapsed row ── */}
                {/* The whole row toggles on click; keyboard and screen readers use the chevron button
                    (a role="button" row cannot hold the job-code and action buttons inside it). */}
                <div className="relay-job-header jb-row" onClick={() => toggleExpanded(job.id)}>
                  <button
                    type="button"
                    className={`relay-chevron${isExpanded ? " open" : ""}`}
                    aria-expanded={isExpanded}
                    aria-label={`${isExpanded ? "Hide" : "Show"} details for job ${job.code}`}
                    onClick={e => { e.stopPropagation(); toggleExpanded(job.id); }}
                  >›</button>

                  <div className="jb-cell jb-job">
                    <button
                      className="jb-code"
                      type="button"
                      onClick={e => { e.stopPropagation(); navigate(`/admin/jobs/${job.id}`); }}
                    >
                      {job.code}
                    </button>
                    <small>{job.customer || "No customer"}</small>
                    {(job.reference || job.loadId) && (
                      <small className="jb-refs">
                        {job.reference && <>Ref {job.reference}</>}
                        {job.reference && job.loadId && " · "}
                        {job.loadId && <>Load {job.loadId}</>}
                      </small>
                    )}
                  </div>

                  <div className="jb-cell jb-route">
                    {routeFirst ? (
                      <>
                        <span className="jb-route-line" title={routeTimelinePoints.map(point => point.title).join("\n")}>
                          <span className={routeFirst.point.state === "late" || routeFirst.point.state === "overdue" ? "late" : ""}>{routeFirst.name}</span>
                          <span className="jb-route-arrow" aria-hidden="true">→</span>
                          <span className={routeLast?.point.state === "late" || routeLast?.point.state === "overdue" ? "late" : ""}>{routeLast?.name || "—"}</span>
                          {extraStops > 0 && <span className="jb-route-more">+{extraStops} {extraStops === 1 ? "stop" : "stops"}</span>}
                        </span>
                        <small>
                          Collect {routeFirst.arrival.text}
                          {routeFirst.arrival.kind === "Actual" && <em> · actual</em>}
                        </small>
                      </>
                    ) : <span className="jb-muted">Route not set</span>}
                  </div>

                  <div className="jb-cell jb-num">
                    <span>{job.distanceKm ? `${Math.round(job.distanceKm * 0.621371)} mi` : "—"}</span>
                    <small>{job.totalJobDurationMins ? fmtMins(job.totalJobDurationMins) : job.etaHours ? `${job.etaHours}h route` : ""}</small>
                  </div>

                  <div className="jb-cell">
                    <span>{job.vehicleAssigned ? job.vehicle : <em className="jb-missing">No truck</em>}</span>
                    <small>{job.trailerAssigned ? job.trailerCode : "No trailer"}</small>
                  </div>

                  <div className="jb-cell">
                    <span>{job.driverAssigned ? job.driver : <em className="jb-missing">Unassigned</em>}</span>
                    {driverStatusLabel && <small className={`jb-tone ${driverStatusToneVal}`}>{driverStatusLabel}</small>}
                  </div>

                  <div className="jb-cell jb-status">
                    <span className={`jb-badge ${STATUS_TONE[job.status] || "neutral"}`}>{STATUS_LABEL[job.status] || job.status}</span>
                    <span className="jb-flags">
                      {job.priority !== "standard" && <span className={`jb-flag ${PRIORITY_TONE[job.priority] || "neutral"}`}>{job.priority}</span>}
                      {job.missed && <span className="jb-flag danger">Missed</span>}
                      {job.complianceIssues?.length > 0 && <span className="jb-flag danger" title={job.complianceIssues.join("\n")}>Do not dispatch</span>}
                      {hasGap && <span className="jb-flag warning">Assignment gap</span>}
                      {podPending && <span className="jb-flag warning">POD pending</span>}
                      {job.hasDriverEtaUpdate && <span className="jb-flag info">Driver ETA {job.etaTime}</span>}
                    </span>
                    {!job.missed && <PunctualityPill summary={job.punctuality?.summary} />}
                  </div>

                  <div className="jb-cell jb-money">
                    <span>{job.freight}</span>
                    {["failed", "cancelled"].includes(job.status) ? (
                      // A job that did not deliver has no contribution to show; a green "+£" here misleads.
                      <small className="jb-muted">Not delivered</small>
                    ) : job.profitLoss && (
                      <small className={job.isProfitable ? "profit" : "loss"}>
                        {job.isProfitable ? "+" : "−"}{job.profitLoss.replace(/^[-−]/, "")} {job.economics?.basis === "actual" ? "" : "est."}
                      </small>
                    )}
                    {!["failed", "cancelled"].includes(job.status) && !job.profitLoss && job.economics && <small className="jb-muted">P&amp;L unavailable</small>}
                  </div>

                  <div className="jb-row-actions">
                    <button
                      className="jb-icon-btn"
                      type="button"
                      title={job.driverAssigned ? `Chat with ${job.driver}` : "Assign a driver to chat"}
                      aria-label={job.driverAssigned ? `Chat with ${job.driver}` : "Assign a driver to chat"}
                      disabled={!job.driverAssigned}
                      onClick={e => { e.stopPropagation(); setChatModalJob(job); }}
                    >
                      <svg viewBox="0 0 20 20" aria-hidden="true">
                        <path d="M16.5 3h-13a1 1 0 0 0-1 1v9.5a1 1 0 0 0 1 1h2V17l3.5-2.5h7.5a1 1 0 0 0 1-1V4a1 1 0 0 0-1-1z" />
                        <path d="M6.5 7.5h7M6.5 10.5h4.5" />
                      </svg>
                      {chatUnreadCount > 0 && <span className="jb-unread">{chatUnreadCount > 9 ? "9+" : chatUnreadCount}</span>}
                    </button>
                    <button
                      className="jb-icon-btn"
                      type="button"
                      title="Notes and details"
                      aria-label="Notes and details"
                      onClick={e => { e.stopPropagation(); setNotesModalJob(job); }}
                    >
                      <svg viewBox="0 0 20 20" aria-hidden="true">
                        <path d="M5.5 3h9a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z" />
                        <path d="M7.5 7h5M7.5 10h5M7.5 13h3" />
                      </svg>
                    </button>
                  </div>
                </div>

                {/* ── Expanded body ── */}
                {isExpanded && (
                  <div className="relay-job-body">

                    <JobAlerts job={job} busy={busyId === job.id} podPending={podPending} onReset={() => setStatus(job, "planned")} onReportDelay={() => setDelayTarget(job)} onChanged={load} />

                    <div className="relay-driver-progress">
                      <div className="relay-driver-progress-head">
                        <span className="card-label">Driver Timeline</span>
                        {driverStatusLabel && (
                          <StatusPill tone={driverStatusToneVal}>{driverStatusLabel}</StatusPill>
                        )}
                      </div>
                      <div className="relay-driver-progress-track">
                        {(job.driverStatusTimeline || []).map((event, index) => (
                          <div className={`relay-driver-progress-item ${event.tone || "neutral"}`} key={event.id || `${job.id}-driver-status-${index}`}>
                            <span className="relay-driver-progress-dot" />
                            <div>
                              <strong>{event.label}</strong>
                              <p>{event.at}</p>
                              {event.reason && <small>{event.reason}</small>}
                            </div>
                          </div>
                        ))}
                        {(!job.driverStatusTimeline || job.driverStatusTimeline.length === 0) && (
                          <p className="driver-empty">Driver status timeline will appear as the driver updates this job.</p>
                        )}
                      </div>
                    </div>

                    <JobStopsEditor
                      job={job}
                      onAddGoods={() => setGoodsTarget(job)}
                      onSaved={load}
                    />

                    {/* ── Time Calculation ── */}
                    {(job.loadingDoneTime || job.calculatedArrival) && (
                      <div className="relay-time-calc-strip">
                        {travelSteps.map((step, index) => (
                          <Fragment key={step.key}>
                            {index > 0 && <div className="relay-time-calc-arrow">→</div>}
                            <div className={`relay-time-calc-item${step.done ? " done" : ""}`} title={step.address}>
                              <span className="relay-time-calc-label">{step.label}</span>
                              <strong>{step.time}</strong>
                              <small>{step.note}</small>
                            </div>
                          </Fragment>
                        ))}
                        <div className="job-strip-end">
                        <div className="relay-time-calc-total">
                          <span className="relay-time-calc-label">Total Job</span>
                          <strong>{fmtMins(job.totalJobDurationMins)}</strong>
                        </div>
                        {job.economics?.distanceMiles && (
                          <div className="relay-time-calc-item relay-time-calc-per-drop">
                            <span className="relay-time-calc-label">Route · Per Drop</span>
                            <strong>{job.economics.distanceMiles.toFixed(1)} mi</strong>
                            <small>{(job.economics.distanceMiles / dropCount).toFixed(1)} mi × {dropCount} drop{dropCount > 1 ? "s" : ""}</small>
                          </div>
                        )}
                        </div>
                      </div>
                    )}

                    {/* ── Job Economics ── */}
                    {job.economics && (
                      <div className="relay-economics-strip">
                        <div className="relay-economics-col">
                          <span className="relay-economics-label">Fuel Cost</span>
                          <strong>{fmtGBP(job.economics.fuelCost)}</strong>
                          <small>{job.economics.fuelSource === "receipts" ? "Driver fuel receipts" : `${fmtGBP(job.economics.fuelCostPerMile)}/mi estimate${job.economics.fuelReceipts > 0 ? `. Receipts £${job.economics.fuelReceipts.toFixed(2)} do not match these miles` : ""}`}</small>
                        </div>
                        <div className="relay-economics-col">
                          <span className="relay-economics-label">Driver Cost</span>
                          <strong>{fmtGBP(job.economics.driverCost)}</strong>
                          <small>{fmtMins(job.economics.totalMins)} {job.economics.durationSource === "actual" ? "actual" : "planned"} time{job.economics.actualTimeRejected ? " (recorded times impossible)" : ""}</small>
                        </div>
                        <div className="relay-economics-col">
                          <span className="relay-economics-label">Fleet Cost</span>
                          <strong>{fmtGBP(job.economics.fleetCost)}</strong>
                          <small>{`${fmtGBP(job.economics.fleetCostPerHour)}/hr`}</small>
                        </div>
                        {Number(job.economics.recordedExpenses || 0) > 0 && (
                          <div className="relay-economics-col">
                            <span className="relay-economics-label">Recorded Expenses</span>
                            <strong>{fmtGBP(job.economics.recordedExpenses)}</strong>
                            <small>Parking, meals, repairs</small>
                          </div>
                        )}
                        <div className="relay-economics-col">
                          <span className="relay-economics-label">Total Cost</span>
                          <strong>{fmtGBP(job.economics.totalCost)}</strong>
                        </div>
                        <div className="relay-economics-col">
                          <span className="relay-economics-label">Suggested Price</span>
                          <strong>{fmtGBP(job.economics.suggestedPrice)}</strong>
                        </div>
                        <div className="relay-economics-col">
                          <span className="relay-economics-label">Freight Charged</span>
                          <strong>{job.freight}</strong>
                        </div>
                        <div className={`relay-economics-col profit-col ${job.isProfitable === true ? "profit" : job.isProfitable === false ? "loss" : ""}`}>
                          <span className="relay-economics-label">{`${job.economics.basis === "actual" ? "Actual" : "Est."} ${job.isProfitable ? "Contribution Profit" : job.isProfitable === false ? "Contribution Loss" : ""}`.trim() || "Contribution unavailable"}</span>
                          <strong>
                            {job.profitLossValue !== null
                              ? `${job.profitLossValue >= 0 ? "+" : "-"}${fmtGBP(Math.abs(job.profitLossValue))}`
                              : "—"}
                          </strong>
                          {job.profitLossValue !== null && (
                            <small>{job.isProfitable ? "In profit" : "At a loss"}</small>
                          )}
                        </div>
                      </div>
                    )}

                    <QuickDispatch
                      job={job} drivers={data?.drivers || []} vehicles={data?.vehicles || []} trailers={data?.trailers || []} busyId={busyId}
                      tones={{ driver: driverToneVal, vehicle: vehicleToneVal, trailer: trolleyToneVal }}
                      onAssign={(payload, kind, problem) => assign(job, payload, kind, problem)}
                      onStatus={status => setStatus(job, status)}
                    />

                    {/* ── Relay-style bottom bar ── */}
                    <div className="relay-bottom-bar">
                      <div className="relay-bottom-left">
                        {/* £ payout icon */}
                        <button className="relay-bottom-icon-btn" type="button" title="Estimated payout"
                          onClick={() => setNotesModalJob({ ...job, _openTab: "payout" })}>
                          <svg viewBox="0 0 20 20" fill="none" width="18" height="18">
                            <circle cx="10" cy="10" r="8.5" stroke="currentColor" strokeWidth="1.5"/>
                            <text x="10" y="14.5" textAnchor="middle" fontSize="10" fontWeight="700" fill="currentColor">£</text>
                          </svg>
                        </button>
                        {/* 📍 details icon */}
                        <button className="relay-bottom-icon-btn" type="button" title="View route map" aria-label="View route map"
                          onClick={() => setRouteMapJob(job)}>
                          <svg viewBox="0 0 20 20" fill="none" width="18" height="18">
                            <path d="M10 2a5.5 5.5 0 0 1 5.5 5.5c0 3.5-5.5 10-5.5 10S4.5 11 4.5 7.5A5.5 5.5 0 0 1 10 2z" stroke="currentColor" strokeWidth="1.5"/>
                            <circle cx="10" cy="7.5" r="1.8" stroke="currentColor" strokeWidth="1.5"/>
                          </svg>
                        </button>
                        {/* 💬 notes icon */}
                        <button className="relay-bottom-icon-btn" type="button" title="Job notes"
                          onClick={() => setNotesModalJob(job)}>
                          <svg viewBox="0 0 20 20" fill="none" width="18" height="18">
                            <path d="M17 2H3a1 1 0 00-1 1v11a1 1 0 001 1h2v3l4-3h8a1 1 0 001-1V3a1 1 0 00-1-1z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"/>
                            <path d="M6 7h8M6 10h5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
                          </svg>
                        </button>
                        {/* 🔧 breakdown / replace vehicle icon */}
                        {job.vehicleAssigned && ["planned", "loading", "active"].includes(job.status) && (
                          <button className="relay-bottom-icon-btn" type="button" title="Report breakdown & replace vehicle"
                            onClick={() => { setReplaceTarget(job); setReplaceVehicleId(""); setReplaceReason(""); setReplacePlace(""); setReplaceErr(""); }}>
                            <svg viewBox="0 0 20 20" fill="none" width="18" height="18">
                              <path d="M14.7 3.3a3.5 3.5 0 0 0-4.6 4.2L4 13.6a1.5 1.5 0 0 0 2.1 2.1l6.1-6.1a3.5 3.5 0 0 0 4.2-4.6l-2.2 2.2-1.6-.5-.5-1.6 2.2-2.2z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"/>
                            </svg>
                          </button>
                        )}
                        <button className="relay-bottom-link" type="button"
                          onClick={() => navigate(`/admin/jobs/${job.id}`)}>
                          View all shipment details
                        </button>
                      </div>
                      <div className="relay-bottom-right">
                        {!["completed", "cancelled", "failed"].includes(job.status) && (
                          <button className="relay-bottom-edit-btn" type="button"
                            onClick={() => navigate(`/admin/jobs/${job.id}/edit`)}>
                            Edit Job
                          </button>
                        )}
                        {(isActive || isLoading) && (
                          <button className="relay-bottom-delay-btn" type="button"
                            onClick={() => setDelayTarget(job)}>
                            Report delay
                          </button>
                        )}
                        {!isBlocked && !isCompleted && !["cancelled", "failed"].includes(job.status) && (
                          <button className="relay-bottom-block-btn" type="button"
                            disabled={busyId === job.id}
                            onClick={() => setBlockTarget(job)}>
                            {busyId === job.id ? "Saving…" : "Block"}
                          </button>
                        )}
                        {!isActive && !isLoading && (
                          <button className="relay-bottom-block-btn" type="button"
                            disabled={busyId === job.id}
                            onClick={() => setDeleteTarget(job)}>
                            Delete
                          </button>
                        )}
                      </div>
                    </div>

                  </div>
                )}
              </div>
            );
          })}
        </div>
        </section>
        {showImport && <ImportJobsModal existingJobs={data?.jobs || []} onClose={() => setShowImport(false)} onComplete={load} />}
      </div>

      {/* Block modal */}
      <DeleteReasonModal
        open={Boolean(blockTarget)}
        title="Block Job"
        recordLabel={blockTarget ? `${blockTarget.code} · ${blockTarget.customer}` : ""}
        body="The job will be blocked, its vehicle and trailer will be released, and this reason will be logged."
        confirmLabel="Block Job"
        loading={Boolean(busyId)}
        onCancel={() => setBlockTarget(null)}
        onConfirm={handleBlock}
      />

      <JobDeleteModal
        job={deleteTarget}
        loading={Boolean(busyId)}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={handleDelete}
      />

      {/* Job details modal (Notes / Payout / Shipment) */}
      {routeMapJob && <JobRouteMapModal job={routeMapJob} onClose={() => setRouteMapJob(null)} />}
      {notesModalJob && (
        <JobDetailsModal job={notesModalJob} onClose={() => setNotesModalJob(null)} />
      )}

      {/* Driver chat modal */}
      {chatModalJob && (
        <div className="relay-modal-overlay" onClick={() => setChatModalJob(null)}>
          <div className="relay-modal relay-chat-modal" onClick={e => e.stopPropagation()}>
            <div className="relay-modal-header">
              <strong>Driver Chat</strong>
              <span>{chatModalJob.code} · {chatModalJob.driver}</span>
            </div>
            <DriverChatWidget
              compact
              hideDriverList
              initialDriverId={chatModalJob.driverId}
              title={`Chat With ${chatModalJob.driver}`}
            />
          </div>
        </div>
      )}

      {/* Report delay modal */}
      {delayTarget && (
        <div className="relay-modal-overlay" onClick={() => setDelayTarget(null)}>
          <div className="relay-modal" onClick={e => e.stopPropagation()}>
            <div className="relay-modal-header">
              <strong>Report Delay</strong>
              <span>{delayTarget.code} · {delayTarget.customer}</span>
            </div>
            <div className="relay-modal-body">
              <label className="relay-modal-label">Delay Reason</label>
              <textarea
                className="af-input"
                rows={3}
                placeholder="e.g. Traffic on M6, vehicle breakdown, customer not ready..."
                value={delayReason}
                onChange={e => setDelayReason(e.target.value)}
                style={{ resize: "vertical" }}
              />
            </div>
            <div className="relay-modal-footer">
              <button className="header-action-button" type="button" onClick={() => { setDelayTarget(null); setDelayReason(""); }}>
                Cancel
              </button>
              <button
                className="af-submit-btn"
                type="button"
                disabled={!delayReason.trim() || Boolean(busyId)}
                onClick={submitDelay}
              >
                {busyId ? "Saving…" : "Submit Delay Report"}
              </button>
            </div>
          </div>
        </div>
      )}

      {goodsTarget && <AddGoodsModal job={goodsTarget} onClose={closeGoods} onSaved={load} />}

      {/* Replace vehicle (breakdown) modal */}
      {replaceTarget && (
        <div className="relay-modal-overlay" onClick={() => setReplaceTarget(null)}>
          <div className="relay-modal" onClick={e => e.stopPropagation()}>
            <div className="relay-modal-header">
              <strong>Report Breakdown & Replace Vehicle</strong>
              <span>{replaceTarget.code} · {replaceTarget.customer}</span>
            </div>
            <div className="relay-modal-body">
              <label className="relay-modal-label">Current Truck</label>
              <p style={{ margin: "0 0 12px", fontWeight: 700 }}>{replaceTarget.vehicle}</p>

              <label className="relay-modal-label">New Truck</label>
              <select
                className="af-select"
                value={replaceVehicleId}
                onChange={e => setReplaceVehicleId(e.target.value)}
              >
                <option value="">Select an available truck</option>
                {(data?.vehicles || [])
                  .filter(v => v.status === "available" && !v.busy_trip_id && Number(v.id) !== Number(replaceTarget.vehicleId))
                  .map(v => (
                    <option key={v.id} value={v.id}>
                      {v.registration_number} · {v.truck_type || v.model_name || "Truck"}{dispatchBlockLabel(v)}
                    </option>
                  ))}
              </select>

              <label className="relay-modal-label" style={{ marginTop: 12 }}>Reason for Replacing</label>
              <textarea
                className="af-input"
                rows={3}
                placeholder="e.g. Brake failure on M6, truck towed to garage..."
                value={replaceReason}
                onChange={e => setReplaceReason(e.target.value)}
                style={{ resize: "vertical" }}
              />
              {replaceTarget.started && <>
                <label className="relay-modal-label" style={{ marginTop: 12 }} htmlFor="replace-place">Meeting place</label>
                <input id="replace-place" className="af-input" placeholder="e.g. Keele services, M6 northbound" value={replacePlace} onChange={e => setReplacePlace(e.target.value)} />
                <p className="af-hint">Sent to the driver. The job carries on from the next stop.</p>
              </>}
              {replaceErr && <p className="lp-error">{replaceErr}</p>}
            </div>
            <div className="relay-modal-footer">
              <button className="header-action-button" type="button" onClick={() => setReplaceTarget(null)}>
                Cancel
              </button>
              <button
                className="af-submit-btn"
                type="button"
                disabled={!replaceVehicleId || !replaceReason.trim() || Boolean(busyId)}
                onClick={submitReplaceVehicle}
              >
                {busyId ? "Saving…" : "Replace Vehicle"}
              </button>
            </div>
          </div>
        </div>
      )}
    </AdminWorkspaceLayout>
  );
}
