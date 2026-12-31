import { Fragment, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { updateJobStatus } from "../../../api/jobApi";
import { confirmDialog, formDialog, toast } from "../../../components/AppDialog";
import { apiErrorMessage } from "../../../utils/apiError";
import { saveAssignment } from "../../../utils/assignment";
import { withComplianceOverride } from "../../../utils/complianceOverride";
import { clashFor, describeBooking } from "../../../utils/schedule";
import { ukNow } from "../../../utils/ukJobTime";
import { spaceProblem } from "./QuickDispatch";
import { extractUkPostcode } from "./jobPoints";
import "./DayPlan.css";
import { DateInput } from "../../../components/DateInput";

// Day Plan: one day's jobs in one table, in collection-time order. This is where a job is planned, given its
// driver, truck and trailer, and sent out. A job never moves when it is assigned: the table stays in time order.
// No rules live here: assignment goes through saveAssignment (PATCH /api/jobs/:id/assignment) and status through
// PATCH /api/jobs/:id/status, so the server still checks MOT, insurance, tax, off-road and double booking.

const KINDS = ["driver", "vehicle", "trailer"];
const FIELD = { driver: "driver_id", vehicle: "vehicle_id", trailer: "trailer_id" };
const LIST = { driver: "drivers", vehicle: "vehicles", trailer: "trailers" };
const STATUS_TEXT = { planned: "Planned", loading: "Loading", active: "On the Road", completed: "Completed", blocked: "Blocked", failed: "Failed", cancelled: "Cancelled" };

const dayKey = (value) => String(value || "").slice(0, 10);
const timeOf = (value) => String(value || "").slice(11, 16);
export function addDays(key, days) {
  const date = new Date(`${key}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}
const longDay = new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
const shortDay = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
const fmtDay = (key, format = longDay) => format.format(new Date(`${key}T12:00:00Z`));
// "14:30", or "Thu 1 Jan 14:30" when the time is not on the day being planned.
const when = (value, day) => (!value ? "" : dayKey(value) === day ? timeOf(value) : `${fmtDay(dayKey(value), shortDay)} ${timeOf(value)}`);

const needsTrailer = (truckType) => /artic|tractor/i.test(String(truckType || ""));
const trailerMissing = (job) => job.vehicleAssigned && needsTrailer(job.vehicleType) && !job.trailerAssigned;
const needsCover = (job) => ["planned", "loading"].includes(job.status) && (!job.driverAssigned || !job.vehicleAssigned || trailerMissing(job));

const nameOf = (kind, row) => (!row ? "" : kind === "driver" ? row.full_name : kind === "vehicle" ? row.registration_number : row.trailer_code || row.registration_number);
const detailOf = (kind, row) => (kind === "vehicle" ? [row.truck_type, row.capacity_tonnes ? `${Number(row.capacity_tonnes)} t` : ""] : kind === "trailer" ? [row.trailer_type] : [])
  .filter(Boolean).join(" · ");

const POD_IN = ["uploaded", "verified"];

// Asks when something really happened (UK time, not in the future). Resolves to "YYYY-MM-DDTHH:mm", or null.
async function askTime({ title, message, label, confirmLabel, notBefore }) {
  const now = ukNow();
  const answer = await formDialog({
    title, message, confirmLabel,
    fields: [
      { name: "date", label: `${label} Date`, type: "date", required: true, defaultValue: now.slice(0, 10), max: now.slice(0, 10) },
      { name: "time", label: `${label} Time (UK)`, type: "text", required: true, defaultValue: now.slice(11, 16), placeholder: "14:30",
        validate: (value, values) => {
          if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) return "Enter the time as HH:MM, e.g. 14:30.";
          const at = `${values.date}T${value}`;
          if (at > ukNow()) return "This time is in the future.";
          if (notBefore && at < notBefore.slice(0, 16)) return `This is before the truck left (${notBefore.slice(11, 16)}).`;
          return "";
        } }
    ]
  });
  return answer ? `${answer.date}T${answer.time}` : null;
}

// The trailer code, or its registration when it has no code.
const trailerName = (job, trailers) => (job.trailerCode && job.trailerCode !== "—" ? job.trailerCode
  : nameOf("trailer", (trailers || []).find((row) => Number(row.id) === Number(job.trailerId))) || "Assigned");

// The one next step of a job, or null when there is nothing to press.
function nextStep(job) {
  if (needsCover(job)) return { key: "assign", label: "Assign" };
  if (job.status === "planned") return { key: "loading", label: "Start Loading" };
  if (job.status === "loading") return { key: "active", label: "Start Job" };
  if (job.status === "active") return { key: "completed", label: "Mark Delivered" };
  return null;
}

// Every place after the collection, in route order, with its planned time.
function deliveries(job) {
  const points = (job.punctuality?.points || []).slice(1).filter((point) => point.kind !== "return");
  if (!points.length) return [{ key: "drop-1", label: "Delivery", address: job.dropAddress, time: job.etaRaw }];
  return points.map((point) => ({
    key: point.key,
    label: point.label,
    address: point.key === "drop-1" ? job.dropAddress : (job.stops || []).find((stop) => String(stop.id) === point.key)?.address,
    time: point.actualArrival || point.plannedArrival,
    done: point.status === "completed"
  }));
}

function Place({ address, label, time, day, done }) {
  // The last part of the address holds the town and postcode ("Rugby CV21 1AA"); a bare postcode gets the part before it.
  const parts = String(address || "").split(",").map((part) => part.trim()).filter(Boolean);
  const last = parts.at(-1) || "";
  const postcode = (last.match(/\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/i) || [""])[0];
  const town = last.replace(postcode, "").trim() || (parts.length > 1 ? parts.at(-2) : "");
  const text = [town, postcode ? extractUkPostcode(postcode) : ""].filter(Boolean).join(" ");
  return (
    <span className={`dp-place${done ? " is-done" : ""}`} title={address || ""}>
      {label && <em>{label}</em>}
      <strong>{text || "—"}</strong>
      {time && <small>{when(time, day)}</small>}
    </span>
  );
}

// What one box offers: what is free at the job's time and allowed out, then (on request) the rest with the reason.
function optionsFor(kind, rows, job) {
  const free = [];
  const unavailable = [];
  for (const row of rows) {
    const hard = row.dispatch_hard_blockers || [];
    const soft = (row.dispatch_blockers || []).filter((reason) => !hard.includes(reason));
    const clash = clashFor(row, job);
    const detail = detailOf(kind, row);
    const base = `${nameOf(kind, row)}${detail ? ` (${detail})` : ""}`;
    if (hard.length || clash) {
      unavailable.push({ value: String(row.id), label: `${base}: ${[...hard, clash ? `Booked on ${describeBooking(clash)}` : ""].filter(Boolean).join(", ")}` });
      continue;
    }
    const notes = [];
    if (kind === "driver" && row.shift_status && row.shift_status !== "ready") notes.push(row.shift_status === "rest" ? "On Rest Now" : "Off Shift Now");
    if (soft.length) notes.push(`Needs Override: ${soft.join(", ")}`);
    free.push({ value: String(row.id), soft: soft.length > 0, name: nameOf(kind, row), label: `${base}${notes.length ? `: ${notes.join("; ")}` : ""}` });
  }
  free.sort((a, b) => Number(a.soft) - Number(b.soft) || String(a.name).localeCompare(String(b.name)));
  return { free, unavailable };
}

function AssignEditor({ job, resources, busy, onSave, onCancel }) {
  const current = { driver: job.driverAssigned ? String(job.driverId) : "", vehicle: job.vehicleAssigned ? String(job.vehicleId) : "", trailer: job.trailerAssigned ? String(job.trailerId) : "" };
  const [pick, setPick] = useState(current);
  const [showAll, setShowAll] = useState(false);
  const options = useMemo(() => Object.fromEntries(KINDS.map((kind) => [kind, optionsFor(kind, resources[LIST[kind]] || [], job)])), [resources, job]);
  const truck = (resources.vehicles || []).find((row) => String(row.id) === pick.vehicle);
  const truckType = pick.vehicle === current.vehicle && !truck ? job.vehicleType : truck?.truck_type;
  const artic = Boolean(pick.vehicle) && needsTrailer(truckType);
  const trailerNeeded = artic && !pick.trailer;
  const changed = KINDS.some((kind) => pick[kind] !== current[kind]);
  const label = { driver: "Driver", vehicle: "Truck", trailer: artic ? "Trailer" : "Trailer (Optional)" };
  const currentName = { driver: job.driver, vehicle: job.vehicle, trailer: trailerName(job, resources.trailers) };
  return (
    <div className="dp-editor" role="group" aria-label={`Assign ${job.code}`}>
      <div className="dp-editor-fields">
        {KINDS.map((kind) => {
          const { free, unavailable } = options[kind];
          const keepCurrent = current[kind] && !free.some((option) => option.value === current[kind]);
          return (
            <label key={kind} className="dp-field">
              <span>{label[kind]}</span>
              <select value={pick[kind]} disabled={busy} onChange={(event) => setPick((value) => ({ ...value, [kind]: event.target.value }))}>
                <option value="">{kind === "trailer" && !artic ? "No Trailer" : "Not Assigned Yet"}</option>
                {keepCurrent && <option value={current[kind]}>{currentName[kind]} (on this job now)</option>}
                <optgroup label="Free at This Time">
                  {free.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                </optgroup>
                {showAll && unavailable.length > 0 && (
                  <optgroup label="Unavailable">
                    {unavailable.filter((option) => option.value !== current[kind]).map((option) => <option key={option.value} value={option.value} disabled>{option.label}</option>)}
                  </optgroup>
                )}
              </select>
              {!free.length && <small className="dp-note">None free at this time</small>}
              {kind === "trailer" && trailerNeeded && <small className="dp-note is-bad">This truck is articulated: choose a trailer.</small>}
            </label>
          );
        })}
      </div>
      <div className="dp-editor-actions">
        <label className="dp-check">
          <input type="checkbox" checked={showAll} onChange={(event) => setShowAll(event.target.checked)} /> Show Unavailable
        </label>
        <button className="jb-btn" type="button" disabled={busy} onClick={onCancel}>Cancel</button>
        <button className="jb-btn primary" type="button" disabled={busy || !changed || trailerNeeded} onClick={() => onSave(job, pick, current)}>
          {busy ? "Saving…" : "Save"}
        </button>
      </div>
      {showAll && (
        <ul className="dp-unavailable" aria-label="Unavailable at this time">
          {KINDS.flatMap((kind) => options[kind].unavailable.map((option) => <li key={`${kind}-${option.value}`}>{option.label}</li>))}
          {!KINDS.some((kind) => options[kind].unavailable.length) && <li>Everything is free at this time.</li>}
        </ul>
      )}
    </div>
  );
}

export function DayPlan({ data, loading, onReload, onOpenMissed }) {
  const today = ukNow().slice(0, 10);
  const [params, setParams] = useSearchParams();
  const asked = params.get("day");
  const day = /^\d{4}-\d{2}-\d{2}$/.test(asked || "") ? asked : today;
  const [editingId, setEditingId] = useState(() => Number(params.get("assign")) || null);
  const [busyId, setBusyId] = useState(null);
  const setDay = (key) => {
    setEditingId(null);
    setParams({ tab: "day", day: key }, { replace: true });
  };

  const jobs = useMemo(() => data?.jobs || [], [data]);
  const rows = useMemo(() => jobs
    .filter((job) => dayKey(job.departureRaw) === day && job.status !== "cancelled")
    .sort((a, b) => String(a.departureRaw).localeCompare(String(b.departureRaw)) || Number(a.id) - Number(b.id)), [jobs, day]);
  // Same rule as the Overdue tab, so the number matches what the link opens.
  const missed = useMemo(() => jobs.filter((job) => ["planned", "loading"].includes(job.status) && dayKey(job.departureRaw) && dayKey(job.departureRaw) < today).length, [jobs, today]);
  const resources = useMemo(() => ({ drivers: data?.drivers || [], vehicles: data?.vehicles || [], trailers: data?.trailers || [] }), [data]);
  const counts = {
    needs: rows.filter(needsCover).length,
    moving: rows.filter((job) => ["loading", "active"].includes(job.status)).length
  };
  const nextBusyDay = useMemo(() => jobs
    .filter((job) => ["planned", "loading", "active"].includes(job.status) && dayKey(job.departureRaw) > day)
    .map((job) => dayKey(job.departureRaw)).sort()[0] || "", [jobs, day]);
  const quickDays = [0, 1, 2].map((offset) => addDays(today, offset));
  const otherDay = !quickDays.includes(day);

  async function save(job, pick, current) {
    const payload = {};
    const names = [];
    for (const kind of KINDS) {
      if (pick[kind] === current[kind]) continue;
      payload[FIELD[kind]] = pick[kind] ? Number(pick[kind]) : null;
      const row = (resources[LIST[kind]] || []).find((item) => String(item.id) === pick[kind]);
      names.push(pick[kind] ? nameOf(kind, row) || "Saved" : `${kind === "vehicle" ? "Truck" : kind === "driver" ? "Driver" : "Trailer"} Removed`);
    }
    const trailer = pick.trailer && pick.trailer !== current.trailer ? resources.trailers.find((row) => String(row.id) === pick.trailer) : null;
    const tooSmall = trailer ? spaceProblem(trailer, job.onBoard) : "";
    if (tooSmall && !(await confirmDialog({ title: "The Goods Do Not Fit This Trailer", message: `This trailer is ${tooSmall}. Use it anyway?`, confirmLabel: "Use It Anyway", cancelLabel: "Choose Another" }))) return;
    if (payload.driver_id && job.status === "planned" && job.departureRaw && job.departureRaw < ukNow() && !(await confirmDialog({
      title: `Collection Time for ${job.code} Has Passed`,
      message: `It was planned for ${when(job.departureRaw, today)}. Assign the driver anyway? You may want to agree a new time with the customer first.`,
      confirmLabel: "Assign Anyway"
    }))) return;
    setBusyId(job.id);
    try {
      const message = await saveAssignment(job, payload);
      if (message === null) return;   // the reason box was closed
      toast(`${names.join(", ")} saved on ${job.code}.`, "success");
      setEditingId(null);
      await onReload();
    } catch (err) {
      toast(apiErrorMessage(err, "The assignment could not be saved."), "danger");
    } finally {
      setBusyId(null);
    }
  }

  async function advance(job, status) {
    const body = { status };
    // The server needs the real times: leaving the collection to go on the road, arriving to be delivered.
    // A time the driver app already sent is used as it is.
    if (status === "active" && !job.actualDepartureRaw) {
      body.actual_departure = await askTime({ title: `Start Job ${job.code}`, message: "When did the truck leave the collection?", label: "Departure", confirmLabel: "Start Trip" });
      if (!body.actual_departure) return;
    }
    if (status === "completed") {
      if (!job.actualArrivalRaw) {
        body.actual_arrival = await askTime({ title: `Mark ${job.code} as Delivered`, message: "Do this only when every drop is done. When did the truck arrive at the delivery?", label: "Arrival", confirmLabel: "Mark Delivered", notBefore: job.actualDepartureRaw });
        if (!body.actual_arrival) return;
      } else if (!(await confirmDialog({ title: `Mark ${job.code} as Delivered?`, message: "Do this only when every drop is done. The driver app shows the job as delivered.", confirmLabel: "Mark Delivered" }))) return;
    }
    setBusyId(job.id);
    try {
      const { data: saved } = await withComplianceOverride((extra) => updateJobStatus(job.id, { ...body, ...extra }));
      toast(saved?.takenOff?.length ? saved.message : `${job.code} is now ${STATUS_TEXT[status]}.`, saved?.takenOff?.length ? "warning" : "success");
      await onReload();
    } catch (err) {
      toast(apiErrorMessage(err, "The job status could not be changed."), "danger");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="dp">
      <div className="dp-head">
        <div>
          <h2>{day === today ? "Today" : day === addDays(today, 1) ? "Tomorrow" : fmtDay(day)}{day === today || day === addDays(today, 1) ? <small> · {fmtDay(day)}</small> : null}</h2>
          <p>{loading ? "Loading…" : `${rows.length} ${rows.length === 1 ? "Job" : "Jobs"} · ${counts.needs} Need a Driver or Truck · ${counts.moving} Loading or On the Road`}</p>
        </div>
        <nav className="dp-days" aria-label="Choose Day">
          {quickDays.map((key, index) => (
            <button key={key} type="button" className={`dp-day${day === key ? " is-active" : ""}`} aria-pressed={day === key} onClick={() => setDay(key)}>
              {index === 0 ? "Today" : index === 1 ? "Tomorrow" : fmtDay(key, new Intl.DateTimeFormat("en-GB", { weekday: "long", timeZone: "UTC" }))}
            </button>
          ))}
          <label className={`dp-day dp-other${otherDay ? " is-active" : ""}`}>
            <span>Other Day</span>
            <DateInput value={day} aria-label="Other Day" onChange={(event) => event.target.value && setDay(event.target.value)} />
          </label>
        </nav>
      </div>

      {day === today && missed > 0 && (
        <button type="button" className="dp-missed" onClick={onOpenMissed}>
          <strong>{missed} Missed {missed === 1 ? "Job" : "Jobs"}</strong>
          <span>From earlier days and never started. Open the Overdue tab →</span>
        </button>
      )}

      {!loading && rows.length === 0 ? (
        <div className="dp-empty">
          <strong>No jobs on {day === today ? "today" : fmtDay(day)}.</strong>
          <div>
            {nextBusyDay && <button type="button" className="jb-btn primary" onClick={() => setDay(nextBusyDay)}>Go to {fmtDay(nextBusyDay)}</button>}
            <Link className="jb-btn" to="/admin/jobs/new">New Job</Link>
          </div>
        </div>
      ) : (
        <table className="dp-table" aria-label={`Jobs on ${fmtDay(day)}`}>
          <thead>
            <tr><th>Time</th><th>Customer and Job Number</th><th>Collection</th><th>Delivery</th><th>Driver</th><th>Truck and Trailer</th><th>Status</th><th><span className="dp-sr">Next Step</span></th></tr>
          </thead>
          <tbody>
            {rows.map((job) => {
              const step = nextStep(job);
              const editing = editingId === job.id;
              const busy = busyId === job.id;
              // White rows; colour only on a small label: red must stop, amber needs work.
              const flags = [
                job.status === "blocked" && { text: "Blocked", tone: "danger" },
                job.complianceIssues?.length > 0 && { text: "Not Road-Legal", tone: "danger", title: job.complianceIssues.join("\n") },
                needsCover(job) && { text: "Needs Cover", tone: "warning", title: "A driver, truck or trailer is still missing." },
                (job.etaRisk || job.missed) && { text: "Late", tone: "warning" }
              ].filter(Boolean);
              const open = ["planned", "loading", "active"].includes(job.status);
              // Delivered needs the proof of delivery, which only the driver app sends.
              const waitingPod = step?.key === "completed" && !POD_IN.includes(String(job.podStatus || "").toLowerCase());
              return (
                <Fragment key={job.id}>
                  <tr className={`dp-row${needsCover(job) ? " is-needs" : ""}${open ? "" : " is-closed"}${editing ? " is-editing" : ""}`}>
                    <td data-label="Time" className="dp-time">{timeOf(job.departureRaw) || "—"}</td>
                    <td data-label="Customer and Job Number">
                      <span className="dp-customer">{job.customer || "No Customer"}</span>
                      <Link className="dp-code" to={`/admin/jobs/${job.id}`}>{job.code}</Link>
                    </td>
                    <td data-label="Collection"><Place address={job.pickupAddress} time={job.loadingDoneTime} day={day} /></td>
                    <td data-label="Delivery">
                      <span className="dp-stops">{deliveries(job).map((stop, index, all) => <Place key={stop.key} {...stop} label={all.length > 1 ? stop.label : ""} day={day} />)}</span>
                    </td>
                    <td data-label="Driver">{job.driverAssigned ? job.driver : <span className="dp-missing">Not Assigned Yet</span>}</td>
                    <td data-label="Truck and Trailer">
                      {job.vehicleAssigned ? <span>{job.vehicle}</span> : <span className="dp-missing">Not Assigned Yet</span>}
                      {job.trailerAssigned ? <small>Trailer {trailerName(job, resources.trailers)}</small>
                        : trailerMissing(job) ? <small className="dp-missing">Trailer Needed</small>
                        : <small className="dp-muted">No Trailer</small>}
                    </td>
                    <td data-label="Status">
                      <span className={`dp-status is-${job.status}`}>{STATUS_TEXT[job.status] || job.status}</span>
                      {flags.map((flag) => <span key={flag.text} className={`dp-flag is-${flag.tone}`} title={flag.title}>{flag.text}</span>)}
                    </td>
                    <td className="dp-action">
                      {step && !editing && (
                        <button type="button" className={`jb-btn${step.key === "assign" ? " primary" : ""}`} disabled={busy || waitingPod}
                          title={waitingPod ? "The driver has not sent the proof of delivery yet." : undefined}
                          onClick={() => (step.key === "assign" ? setEditingId(job.id) : advance(job, step.key))}>
                          {busy ? "Saving…" : step.label}
                        </button>
                      )}
                      {waitingPod && !editing && <small className="dp-muted">Waiting for the POD</small>}
                      {open && step?.key !== "assign" && !editing && (
                        <button type="button" className="dp-link" disabled={busy} onClick={() => setEditingId(job.id)}>Change Driver or Truck</button>
                      )}
                      {job.status === "blocked" && <Link className="dp-link" to={`/admin/jobs/${job.id}`}>Open Job</Link>}
                    </td>
                  </tr>
                  {editing && (
                    <tr className="dp-editor-row">
                      <td colSpan={8}>
                        {job.started && <p className="dp-note">This job has started. A change asks for the reason, and the driver is told.</p>}
                        <AssignEditor job={job} resources={resources} busy={busy} onSave={save} onCancel={() => setEditingId(null)} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
            {loading && !rows.length && <tr><td colSpan={8} className="dp-muted">Loading…</td></tr>}
          </tbody>
        </table>
      )}
    </div>
  );
}
