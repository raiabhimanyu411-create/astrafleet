import { asLabel } from "../../utils/titleCase";
import { statusLabel } from "../../components/StatusPill";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { getJobFormData, getJobs } from "../../api/jobApi";
import { confirmDialog, toast } from "../../components/AppDialog";
import { saveAssignment } from "../../utils/assignment";
import { clashFor } from "../../utils/schedule";
import { ukNow } from "../../utils/ukJobTime";
import { AdminWorkspaceLayout } from "./AdminWorkspaceLayout";
import "./PlanningBoardPage.css";
import { apiErrorMessage } from "../../utils/apiError";
import { DateInput } from "../../components/DateInput";

// Planning board: one day's jobs in one table, in time order, like a spreadsheet.
// A job without a driver or a truck is a yellow row with an "Assign" button; pressing it opens three boxes in that
// same row (driver, truck, trailer) that only offer what is free at that job's time and allowed on the road:
//   - forward planning: a driver / truck / trailer can hold several jobs, never at overlapping times (utils/schedule.js)
//   - hard blocks (VOR, expired MOT / insurance / road tax, blocked driver) are left out
//   - soft blocks are offered, marked "needs override"; the server asks for a written reason (logged)
// Saving never moves the row: the table stays in time order. Every assignment goes through the same API as the
// Jobs page, so all compliance rules still apply on the server.

const OPEN = ["planned", "loading", "active"];
const KIND_LABEL = { driver: "Driver", vehicle: "Truck", trailer: "Trailer" };
const KIND_FIELD = { driver: "driver_id", vehicle: "vehicle_id", trailer: "trailer_id" };

const dayKey = (value) => String(value || "").slice(0, 10);
const timeOf = (value) => String(value || "").slice(11, 16) || "—";
function addDays(key, days) {
  const date = new Date(`${key}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}
const dayLabel = new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
function describeDay(key, today) {
  if (key === today) return "Today";
  if (key === addDays(today, 1)) return "Tomorrow";
  if (key === addDays(today, -1)) return "Yesterday";
  return dayLabel.format(new Date(`${key}T12:00:00Z`)).split(" ")[0];
}
const shortPlace = (address) => {
  const text = String(address || "").trim();
  if (!text || text === "—") return "—";
  const parts = text.split(",").map((part) => part.trim()).filter(Boolean);
  return parts.length > 1 ? parts[parts.length - 1] : text;
};

function resourceName(kind, row) {
  if (kind === "driver") return row.full_name;
  if (kind === "vehicle") return row.registration_number;
  return row.trailer_code || row.registration_number;
}
function resourceSub(kind, row) {
  if (kind === "driver") return row.shift_status === "ready" ? "Ready" : row.shift_status === "rest" ? "On Rest" : statusLabel(row.shift_status) || "";
  if (kind === "vehicle") return [row.truck_type, row.capacity_tonnes ? `${Number(row.capacity_tonnes)} t` : ""].filter(Boolean).join(" · ");
  return row.trailer_type || "";
}

// What one box offers for one job: only what is free at that job's time and allowed on the road.
// Soft blocks stay, marked, because the office may override them with a written reason.
function choicesFor(kind, rows, job) {
  return rows
    .filter((row) => !(row.dispatch_hard_blockers || []).length && !clashFor(row, job))
    .map((row) => {
      const hard = row.dispatch_hard_blockers || [];
      const soft = (row.dispatch_blockers || []).filter((reason) => !hard.includes(reason));
      const notes = [];
      if (kind === "driver" && row.shift_status && row.shift_status !== "ready") notes.push(`${resourceSub(kind, row)} now`);
      if (soft.length) notes.push(`needs override: ${soft.join(", ")}`);
      const sub = kind === "driver" ? "" : resourceSub(kind, row);
      return {
        value: String(row.id),
        soft: soft.length > 0,
        name: resourceName(kind, row),
        label: `${resourceName(kind, row)}${sub ? ` (${sub})` : ""}${notes.length ? ` — ${notes.join("; ")}` : ""}`
      };
    })
    .sort((a, b) => Number(a.soft) - Number(b.soft) || String(a.name).localeCompare(String(b.name)));
}

// Only an articulated truck (tractor unit) pulls a trailer; the server refuses one without (utils/assetStatus.js).
const needsTrailer = (truckType) => /artic|tractor/i.test(String(truckType || ""));
const trailerMissing = (job) => job.vehicleAssigned && needsTrailer(job.vehicleType) && !job.trailerAssigned;
const needsCover = (job) => job.status === "planned" && (!job.driverAssigned || !job.vehicleAssigned || trailerMissing(job));

function AssetCell({ kind, job, editing, choices, value, onChange, note }) {
  const assigned = kind === "driver" ? job.driverAssigned : kind === "vehicle" ? job.vehicleAssigned : job.trailerAssigned;
  const name = kind === "driver" ? job.driver : kind === "vehicle" ? job.vehicle : job.trailer;
  if (editing) {
    return (
      <td className="pb-cell-edit">
        <select className="pb-select" value={value} onChange={(event) => onChange(event.target.value)} aria-label={`${KIND_LABEL[kind]} for ${job.code}`}>
          <option value="">{assigned ? `Keep ${name}` : `Choose ${KIND_LABEL[kind].toLowerCase()}…`}</option>
          {kind === "trailer" && assigned && <option value="none">No trailer</option>}
          {choices.map((choice) => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
        </select>
        {!choices.length && <small className="pb-none-free">None free at this time</small>}
        {note && <small className="pb-cell-note">{note}</small>}
      </td>
    );
  }
  if (assigned) return <td>{name}</td>;
  // A trailer is only needed behind an artic truck; anywhere else an empty trailer is not a warning.
  if (kind === "trailer") return trailerMissing(job) ? <td><span className="pb-missing">No trailer</span></td> : <td className="pb-muted">—</td>;
  return <td><span className="pb-missing">No {KIND_LABEL[kind].toLowerCase()}</span></td>;
}

function JobRow({ job, carried, editing, busy, resources, onEdit, onCancel, onSave }) {
  const [pick, setPick] = useState({ driver: "", vehicle: "", trailer: "" });
  useEffect(() => { if (editing) setPick({ driver: "", vehicle: "", trailer: "" }); }, [editing]);
  const editable = job.status === "planned";
  const needs = needsCover(job);
  const finished = !OPEN.includes(job.status);
  const problems = [
    ...(job.complianceIssues || []).map((issue) => `Not Road-Legal: ${issue}`),
    carried ? "Collection missed" : "",
    job.etaRisk && !carried ? "Running late" : ""
  ].filter(Boolean);
  const choices = editing ? {
    driver: choicesFor("driver", resources.drivers, job),
    vehicle: choicesFor("vehicle", resources.vehicles, job),
    trailer: choicesFor("trailer", resources.trailers, job)
  } : {};
  // An artic truck (kept or newly chosen) cannot be saved without a trailer: say so before the server does.
  const truckType = pick.vehicle ? resources.vehicles.find((row) => String(row.id) === pick.vehicle)?.truck_type : job.vehicleType;
  const hasTruck = Boolean(pick.vehicle) || job.vehicleAssigned;
  const hasTrailer = pick.trailer ? pick.trailer !== "none" : job.trailerAssigned;
  const trailerNeeded = editing && hasTruck && needsTrailer(truckType) && !hasTrailer;
  const chosen = Object.values(pick).some(Boolean);
  const set = (kind) => (value) => setPick((current) => ({ ...current, [kind]: value }));
  return (
    <tr className={`pb-row${needs ? " is-needs" : ""}${problems.length ? " has-problem" : ""}${finished ? " is-finished" : ""}${editing ? " is-editing" : ""}${busy ? " is-busy" : ""}`}>
      <td className="pb-time">
        <strong>{timeOf(job.departureRaw)}</strong>
        {carried && <small>{dayKey(job.departureRaw).split("-").reverse().slice(0, 2).join("/")}</small>}
      </td>
      <td className="pb-job-cell">
        <span className="pb-job-customer">{job.customer}</span>
        <span className="pb-job-sub">
          <Link to={`/admin/jobs/${job.id}`} className="pb-job-code">{job.code}</Link>
          {job.priority === "critical" && <span className="pb-tag danger">Critical</span>}
        </span>
        {problems.length > 0 && <small className="pb-job-problem">{problems.map((text) => asLabel(text)).join(" · ")}</small>}
      </td>
      <td className="pb-route" title={`${job.pickupAddress || ""} → ${job.dropAddress || ""}`}>
        {shortPlace(job.pickupAddress)} → {shortPlace(job.dropAddress)}
        {job.distanceMiles ? <small>{job.distanceMiles} mi</small> : null}
      </td>
      {["driver", "vehicle", "trailer"].map((kind) => (
        <AssetCell key={kind} kind={kind} job={job} editing={editing} choices={choices[kind] || []} value={pick[kind]} onChange={set(kind)}
          note={kind === "trailer" && trailerNeeded ? "This truck is an artic: choose a trailer" : ""} />
      ))}
      <td className="pb-status">{statusLabel(job.status) || asLabel(job.status)}</td>
      <td className="pb-action">
        {editing ? (
          <span className="pb-action-group">
            <button className="pb-btn is-primary" type="button" disabled={busy || !chosen || trailerNeeded} onClick={() => onSave(job, pick)}>{busy ? "Saving…" : "Save"}</button>
            <button className="pb-btn" type="button" disabled={busy} onClick={onCancel}>Cancel</button>
          </span>
        ) : editable ? (
          <button className={`pb-btn${needs ? " is-primary" : ""}`} type="button" disabled={busy} onClick={() => onEdit(job.id)}>
            {needs ? "Assign" : "Change"}
          </button>
        ) : null}
      </td>
    </tr>
  );
}

export function PlanningBoardPage() {
  const today = dayKey(ukNow());
  // ?day=YYYY-MM-DD opens a given day (the dashboard's "Assign" links use it).
  const [params, setParams] = useSearchParams();
  const requestedDay = /^\d{4}-\d{2}-\d{2}$/.test(params.get("day") || "") ? params.get("day") : today;
  const [day, setDayState] = useState(requestedDay);
  const [editingId, setEditingId] = useState(null);
  const setDay = (next) => {
    const value = typeof next === "function" ? next(day) : next;
    setDayState(value);
    setEditingId(null);
    setParams(value === today ? {} : { day: value }, { replace: true });
  };
  const [jobs, setJobs] = useState([]);
  const [resources, setResources] = useState({ drivers: [], vehicles: [], trailers: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [busyId, setBusyId] = useState(null);
  const [guideHidden, setGuideHidden] = useState(() => {
    try { return window.localStorage.getItem("af-pb-guide-hidden") === "1"; } catch { return false; }
  });
  const hideGuide = () => {
    setGuideHidden(true);
    try { window.localStorage.setItem("af-pb-guide-hidden", "1"); } catch { /* private mode */ }
  };
  const loadRef = useRef(0);

  const load = useCallback(async () => {
    const request = ++loadRef.current;
    try {
      const [jobsRes, formRes] = await Promise.all([getJobs(), getJobFormData()]);
      if (request !== loadRef.current) return;
      setJobs(jobsRes.data.jobs || []);
      setResources({ drivers: formRes.data.drivers || [], vehicles: formRes.data.vehicles || [], trailers: formRes.data.trailers || [] });
      setError("");
    } catch (err) {
      if (request === loadRef.current) setError(apiErrorMessage(err, "The planning board could not be loaded."));
    } finally {
      if (request === loadRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);
  // Refresh every minute, but never while someone is choosing in a row.
  useEffect(() => {
    const tick = () => { if (document.visibilityState === "visible" && !editingId && !busyId) load(); };
    const timer = window.setInterval(tick, 60000);
    return () => window.clearInterval(timer);
  }, [load, editingId, busyId]);

  const rows = useMemo(() => {
    const byTime = (a, b) => String(a.departureRaw).localeCompare(String(b.departureRaw)) || Number(a.id) - Number(b.id);
    const onDay = jobs.filter((job) => dayKey(job.departureRaw) === day && job.status !== "cancelled").sort(byTime);
    // Open jobs from earlier days that never started are carried onto today, so nothing is forgotten.
    const carried = day === today
      ? jobs.filter((job) => dayKey(job.departureRaw) < today && job.status === "planned").sort(byTime)
      : [];
    return { carried, onDay };
  }, [jobs, day, today]);

  const all = [...rows.carried, ...rows.onDay];
  const counts = {
    total: all.length,
    needs: all.filter(needsCover).length,
    moving: all.filter((job) => ["loading", "active"].includes(job.status)).length
  };
  // When the chosen day is empty, point to the next day that has open jobs.
  const nextBusyDay = useMemo(() => jobs
    .filter((job) => OPEN.includes(job.status) && dayKey(job.departureRaw) > day)
    .map((job) => dayKey(job.departureRaw))
    .sort()[0] || "", [jobs, day]);

  const lookup = (kind, id) => resources[`${kind}s`].find((row) => Number(row.id) === Number(id));

  async function assign(job, payload, label) {
    const collectionPassed = job.departureRaw && job.departureRaw < ukNow();
    if (payload.driver_id && collectionPassed && !(await confirmDialog({
      title: `Collection Time for ${job.code} Has Passed`,
      message: `It was planned for ${timeOf(job.departureRaw)} on ${dayKey(job.departureRaw).split("-").reverse().join("/")}. Assign anyway? You may want to agree a new time with the customer first.`,
      confirmLabel: "Assign Anyway"
    }))) return false;
    setBusyId(job.id);
    try {
      if (!(await saveAssignment(job, payload))) return false;
      toast(`${label} saved on ${job.code}.`, "success");
      await load();
      return true;
    } catch (err) {
      toast(apiErrorMessage(err, "The assignment could not be saved."), "danger");
      return false;
    } finally {
      setBusyId(null);
    }
  }

  async function saveRow(job, pick) {
    const payload = {};
    const names = [];
    for (const kind of ["driver", "vehicle", "trailer"]) {
      const value = pick[kind];
      if (!value) continue;
      if (value === "none") {
        payload[KIND_FIELD[kind]] = null;
        names.push(`No ${KIND_LABEL[kind].toLowerCase()}`);
        continue;
      }
      payload[KIND_FIELD[kind]] = Number(value);
      names.push(resourceName(kind, lookup(kind, value)));
    }
    if (!names.length) return;
    if (await assign(job, payload, names.join(", "))) setEditingId(null);
  }

  const rowProps = (job, carried) => ({
    key: job.id,
    job,
    carried,
    editing: editingId === job.id,
    busy: busyId === job.id,
    resources,
    onEdit: setEditingId,
    onCancel: () => setEditingId(null),
    onSave: saveRow
  });

  return (
    <AdminWorkspaceLayout title="Planning Board" description="" highlights={[]} hideHeaderIntro className="planning-board-shell">
      <div className="pb-page">
        <header className="pb-head">
          <div>
            <h1>Planning Board</h1>
            <p>
              {loading ? "Loading…" : `${counts.total} ${counts.total === 1 ? "job" : "jobs"} · ${counts.needs} need a driver or truck · ${counts.moving} on the road`}
            </p>
          </div>
          <nav className="pb-days" aria-label="Choose day">
            <button className="pb-btn" type="button" onClick={() => setDay((key) => addDays(key, -1))} aria-label="Previous day">‹</button>
            {[0, 1, 2].map((offset) => {
              const key = addDays(today, offset);
              return (
                <button key={key} type="button" className={`pb-day${day === key ? " is-active" : ""}`} aria-pressed={day === key} onClick={() => setDay(key)}>
                  {describeDay(key, today)}
                </button>
              );
            })}
            <DateInput className="pb-date" value={day} onChange={(event) => event.target.value && setDay(event.target.value)} aria-label="Pick a date" />
            <button className="pb-btn" type="button" onClick={() => setDay((key) => addDays(key, 1))} aria-label="Next day">›</button>
          </nav>
        </header>

        {!guideHidden && (
          <ol className="pb-guide" aria-label="How the planning board works">
            <li><b>1</b><span><strong>Pick the Day</strong> you are planning.</span></li>
            <li><b>2</b><span><strong>Yellow rows</strong> still need a driver or a truck (or a trailer behind an artic).</span></li>
            <li><b>3</b><span>Press <strong>Assign</strong>, choose, then <strong>Save</strong>. The job stays where it is.</span></li>
            <li className="pb-guide-note">The boxes only offer drivers, trucks and trailers that are free at that time and allowed on the road.</li>
            <li className="pb-guide-close-item"><button className="pb-guide-close" type="button" onClick={hideGuide} aria-label="Hide these tips">Got It</button></li>
          </ol>
        )}

        {error && <div className="pb-error" role="alert">{error} <button className="pb-btn" type="button" onClick={load}>Try Again</button></div>}

        {!loading && !error && all.length === 0 ? (
          <div className="pb-noday">
            <strong>No jobs on {describeDay(day, today) === "Today" || describeDay(day, today) === "Tomorrow" ? describeDay(day, today).toLowerCase() : dayLabel.format(new Date(`${day}T12:00:00Z`))}.</strong>
            <p>There is nothing to plan for this day. Pick another day, or add a job.</p>
            <div className="pb-noday-actions">
              {nextBusyDay && (
                <button className="pb-btn is-primary" type="button" onClick={() => setDay(nextBusyDay)}>
                  Go to next day with jobs ({dayLabel.format(new Date(`${nextBusyDay}T12:00:00Z`))})
                </button>
              )}
              <Link className="pb-btn" to="/admin/jobs/new">New Job</Link>
            </div>
          </div>
        ) : (
          <div className="pb-table-shell">
            <table className="pb-table" aria-label={`Jobs for ${describeDay(day, today)}`}>
              <thead>
                <tr><th>Time</th><th>Customer · Job</th><th>From → To</th><th>Driver</th><th>Truck</th><th>Trailer</th><th>Status</th><th aria-label="Action" /></tr>
              </thead>
              <tbody>
                {loading && !all.length && <tr><td colSpan={8} className="pb-muted">Loading…</td></tr>}
                {rows.carried.length > 0 && (
                  <tr className="pb-group-row"><td colSpan={8}>From earlier days, never started ({rows.carried.length})</td></tr>
                )}
                {rows.carried.map((job) => <JobRow {...rowProps(job, true)} />)}
                {rows.carried.length > 0 && rows.onDay.length > 0 && (
                  <tr className="pb-group-row"><td colSpan={8}>{describeDay(day, today)}</td></tr>
                )}
                {rows.onDay.map((job) => <JobRow {...rowProps(job, false)} />)}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </AdminWorkspaceLayout>
  );
}
