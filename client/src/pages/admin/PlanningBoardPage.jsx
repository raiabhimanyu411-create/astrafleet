import { asLabel } from "../../utils/titleCase";
import { statusLabel } from "../../components/StatusPill";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { getJobFormData, getJobs } from "../../api/jobApi";
import { confirmDialog, formDialog, toast } from "../../components/AppDialog";
import { saveAssignment } from "../../utils/assignment";
import { clashFor, describeBooking } from "../../utils/schedule";
import { ukNow } from "../../utils/ukJobTime";
import { AdminWorkspaceLayout } from "./AdminWorkspaceLayout";
import "./PlanningBoardPage.css";
import { apiErrorMessage } from "../../utils/apiError";

// Planning board: one day's jobs on the left, free trucks / drivers / trailers on the right.
// Drag a resource onto a job to assign it, or use "Assign" on the card (keyboard, touch, screen readers).
// The board only offers what the server would accept:
//   - forward planning: a driver / truck / trailer can hold several jobs, never at overlapping times; while
//     dragging, jobs that clash with that resource's bookings are not drop targets (utils/schedule.js)
//   - hard blocks (VOR, expired MOT / insurance / road tax, blocked driver) are shown greyed and cannot be dragged
//   - soft blocks are draggable; the server asks for a written override reason (logged)
// Every assignment goes through the same API as the Jobs page, so all compliance rules still apply.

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
  if (kind === "driver") return row.shift_status === "ready" ? "Ready" : row.shift_status === "rest" ? "On rest" : statusLabel(row.shift_status) || "";
  if (kind === "vehicle") return [row.truck_type, row.capacity_tonnes ? `${Number(row.capacity_tonnes)} t` : ""].filter(Boolean).join(" · ");
  return row.trailer_type || "";
}

function ResourceChip({ kind, row, day, onDragStart, onDragEnd }) {
  const bookings = (row.booked_windows || []).filter((booked) => dayKey(booked.start) <= day && dayKey(booked.end) >= day);
  const hard = row.dispatch_hard_blockers || [];
  const soft = (row.dispatch_blockers || []).filter((reason) => !hard.includes(reason));
  const blocked = hard.length > 0;
  const restDriver = kind === "driver" && row.shift_status !== "ready";
  return (
    <li
      className={`pb-chip${blocked ? " is-blocked" : ""}${soft.length || restDriver ? " is-warning" : ""}`}
      draggable={!blocked}
      onDragStart={(event) => {
        if (blocked) return;
        event.dataTransfer.effectAllowed = "link";
        event.dataTransfer.setData("application/x-astrafleet-resource", JSON.stringify({ kind, id: row.id }));
        onDragStart({ kind, row });
      }}
      onDragEnd={onDragEnd}
      aria-disabled={blocked || undefined}
      title={blocked ? `Cannot Be Dispatched: ${hard.join(", ")}` : soft.length ? `Needs an Override: ${soft.join(", ")}` : "Drag onto a job to assign"}
    >
      {!blocked && <span className="pb-grip" aria-hidden="true">⋮⋮</span>}
      <span className="pb-chip-text">
        <strong>{resourceName(kind, row)}</strong>
        <small>{resourceSub(kind, row)}</small>
        {blocked && <small className="pb-chip-reason danger">Cannot Dispatch: {hard.map(text => asLabel(text)).join(", ")}</small>}
        {!blocked && soft.length > 0 && <small className="pb-chip-reason warning">Needs Override: {soft.map(text => asLabel(text)).join(", ")}</small>}
        {bookings.map((booked) => (
          <small className="pb-chip-booking" key={booked.jobId}>
            {booked.status === "planned" ? "Booked" : "On the Road"} {timeOf(booked.start)}–{timeOf(booked.end)} · {booked.code}
          </small>
        ))}
      </span>
    </li>
  );
}

function Slot({ kind, job }) {
  const assigned = kind === "driver" ? job.driverAssigned : kind === "vehicle" ? job.vehicleAssigned : job.trailerAssigned;
  const name = kind === "driver" ? job.driver : kind === "vehicle" ? job.vehicle : job.trailer;
  return (
    <span className={`pb-slot${assigned ? " is-filled" : ""}`}>
      <small>{KIND_LABEL[kind]}</small>
      <span>{assigned ? name : kind === "trailer" ? "No Trailer" : `Needs ${KIND_LABEL[kind].toLowerCase()}`}</span>
    </span>
  );
}

function JobCard({ job, day, dragging, locked, onDropResource, onAssign, busy }) {
  const otherDay = dayKey(job.departureRaw) !== day;
  const [over, setOver] = useState(false);
  const clash = dragging && !locked ? clashFor(dragging.row, job) : null;
  const accepts = Boolean(dragging) && !locked && !clash;
  const problems = [
    ...(job.complianceIssues || []).map((issue) => `Do not dispatch: ${issue}`),
    job.missed ? "Collection missed" : "",
    job.etaRisk && !job.missed ? "Running late" : ""
  ].filter(Boolean);
  return (
    <li
      className={`pb-job${over && accepts ? " is-over" : ""}${accepts ? " is-target" : ""}${clash ? " is-clash" : ""}${problems.length ? " has-problem" : ""}${busy ? " is-busy" : ""}`}
      onDragOver={(event) => {
        if (!accepts) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "link";
        if (!over) setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(event) => {
        setOver(false);
        if (!accepts) return;
        event.preventDefault();
        try {
          onDropResource(job, JSON.parse(event.dataTransfer.getData("application/x-astrafleet-resource")));
        } catch {
          // Not one of our chips (e.g. text dragged from elsewhere): ignore.
        }
      }}
    >
      <div className="pb-job-time">
        <strong>{timeOf(job.departureRaw)}</strong>
        <small>{otherDay
          ? dayKey(job.departureRaw).split("-").reverse().slice(0, 2).join("/")
          : job.etaTime && job.etaTime !== "—" ? `→ ${job.etaTime}` : ""}</small>
      </div>
      <div className="pb-job-main">
        <div className="pb-job-head">
          <Link to={`/admin/jobs/${job.id}`} className="pb-job-code">{job.code}</Link>
          <span className="pb-job-customer">{job.customer}</span>
          {job.priority === "critical" && <span className="pb-tag danger">Critical</span>}
          {locked && <span className="pb-tag">{job.status === "active" ? "On the Road" : "Loading"}</span>}
        </div>
        <p className="pb-job-route">{shortPlace(job.pickupAddress)} → {shortPlace(job.dropAddress)}{job.distanceMiles ? ` · ${job.distanceMiles} mi` : ""}</p>
        <div className="pb-slots">
          <Slot kind="driver" job={job} />
          <Slot kind="vehicle" job={job} />
          <Slot kind="trailer" job={job} />
        </div>
        {problems.length > 0 && <p className="pb-job-problem">{problems.map(text => asLabel(text)).join(" · ")}</p>}
        {clash && <p className="pb-job-clash">Booked Then: {describeBooking(clash)}</p>}
      </div>
      {!locked && (
        <button className="pb-btn" type="button" onClick={() => onAssign(job)} disabled={busy}>
          {busy ? "Saving…" : "Assign"}
        </button>
      )}
    </li>
  );
}

export function PlanningBoardPage() {
  const today = dayKey(ukNow());
  // ?day=YYYY-MM-DD opens a given day (the dashboard's "Assign" links use it).
  const [params, setParams] = useSearchParams();
  const requestedDay = /^\d{4}-\d{2}-\d{2}$/.test(params.get("day") || "") ? params.get("day") : today;
  const [day, setDayState] = useState(requestedDay);
  const setDay = (next) => {
    const value = typeof next === "function" ? next(day) : next;
    setDayState(value);
    setParams(value === today ? {} : { day: value }, { replace: true });
  };
  const [jobs, setJobs] = useState([]);
  const [resources, setResources] = useState({ drivers: [], vehicles: [], trailers: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [dragging, setDragging] = useState(null);
  const [busyId, setBusyId] = useState(null);
  const [filter, setFilter] = useState("");
  const [showDone, setShowDone] = useState(false);
  const [railKind, setRailKind] = useState("all");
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
  useEffect(() => {
    const tick = () => { if (document.visibilityState === "visible" && !dragging && !busyId) load(); };
    const timer = window.setInterval(tick, 60000);
    return () => window.clearInterval(timer);
  }, [load, dragging, busyId]);

  const groups = useMemo(() => {
    const onDay = jobs.filter((job) => dayKey(job.departureRaw) === day && job.status !== "cancelled");
    // Open jobs from earlier days that never started are carried onto today, so nothing is forgotten.
    const carried = day === today
      ? jobs.filter((job) => dayKey(job.departureRaw) < today && job.status === "planned")
      : [];
    const byTime = (a, b) => String(a.departureRaw).localeCompare(String(b.departureRaw));
    const needs = [...carried, ...onDay.filter((job) => job.status === "planned")]
      .filter((job) => !job.driverAssigned || !job.vehicleAssigned || job.complianceIssues?.length).sort(byTime);
    const needIds = new Set(needs.map((job) => job.id));
    return {
      carriedIds: new Set(carried.map((job) => job.id)),
      needs,
      ready: onDay.filter((job) => job.status === "planned" && !needIds.has(job.id)).sort(byTime),
      moving: onDay.filter((job) => ["loading", "active"].includes(job.status)).sort(byTime),
      done: onDay.filter((job) => !OPEN.includes(job.status)).sort(byTime)
    };
  }, [jobs, day, today]);

  const totalOnDay = groups.needs.length + groups.ready.length + groups.moving.length + groups.done.length;
  // When the chosen day is empty, point to the next day that has open jobs.
  const nextBusyDay = useMemo(() => jobs
    .filter((job) => OPEN.includes(job.status) && dayKey(job.departureRaw) > day)
    .map((job) => dayKey(job.departureRaw))
    .sort()[0] || "", [jobs, day]);

  const match = (text) => !filter.trim() || String(text || "").toLowerCase().includes(filter.trim().toLowerCase());
  const visible = {
    vehicles: resources.vehicles.filter((row) => match(`${row.registration_number} ${row.truck_type}`)),
    drivers: resources.drivers.filter((row) => match(`${row.full_name} ${row.employee_code}`)),
    trailers: resources.trailers.filter((row) => match(`${row.trailer_code} ${row.registration_number} ${row.trailer_type}`))
  };
  // How many of a resource's bookings touch the chosen day (free ones sort first).
  const bookedOnDay = (row) => (row.booked_windows || []).filter((booked) => dayKey(booked.start) <= day && dayKey(booked.end) >= day).length;
  const lookup = (kind, id) => resources[`${kind}s`].find((row) => Number(row.id) === Number(id));

  async function assign(job, payload, label) {
    const collectionPassed = job.departureRaw && job.departureRaw < ukNow();
    if (payload.driver_id && collectionPassed && !(await confirmDialog({
      title: `Collection Time for ${job.code} Has Passed`,
      message: `It was planned for ${timeOf(job.departureRaw)} on ${dayKey(job.departureRaw).split("-").reverse().join("/")}. Assign anyway? You may want to agree a new time with the customer first.`,
      confirmLabel: "Assign Anyway"
    }))) return;
    setBusyId(job.id);
    try {
      if (!(await saveAssignment(job, payload))) return;
      toast(`${label} assigned to ${job.code}.`, "success");
      await load();
    } catch (err) {
      toast(apiErrorMessage(err, "The assignment could not be saved."), "danger");
    } finally {
      setBusyId(null);
    }
  }

  function dropResource(job, { kind, id }) {
    const row = lookup(kind, id);
    if (!row) return;
    assign(job, { [KIND_FIELD[kind]]: row.id }, `${KIND_LABEL[kind]} ${resourceName(kind, row)}`);
  }

  // Keyboard / touch alternative to drag and drop.
  async function assignWithDialog(job) {
    const option = (kind) => (row) => {
      const hard = row.dispatch_hard_blockers || [];
      const soft = (row.dispatch_blockers || []).filter((reason) => !hard.includes(reason));
      const clash = clashFor(row, job);
      return {
        value: String(row.id),
        disabled: hard.length > 0 || Boolean(clash),
        label: `${resourceName(kind, row)}${hard.length ? ` — cannot dispatch: ${hard.join(", ")}` : clash ? ` — booked ${describeBooking(clash)}` : soft.length ? ` — needs override: ${soft.join(", ")}` : ""}`
      };
    };
    const keep = (kind, name) => ({ value: "", label: name ? `Keep ${name}` : `No ${KIND_LABEL[kind].toLowerCase()} Yet` });
    const values = await formDialog({
      title: `Assign ${job.code}`,
      message: `${job.customer} · collects ${timeOf(job.departureRaw)} · ${shortPlace(job.pickupAddress)} → ${shortPlace(job.dropAddress)}`,
      confirmLabel: "Assign",
      fields: [
        { name: "driver", label: "Driver", type: "select", options: [keep("driver", job.driverAssigned && job.driver), ...resources.drivers.map(option("driver"))] },
        { name: "vehicle", label: "Truck", type: "select", options: [keep("vehicle", job.vehicleAssigned && job.vehicle), ...resources.vehicles.map(option("vehicle"))] },
        { name: "trailer", label: "Trailer", type: "select", options: [keep("trailer", job.trailerAssigned && job.trailer), ...resources.trailers.map(option("trailer"))] }
      ]
    });
    if (!values) return;
    const payload = {};
    const names = [];
    for (const kind of ["driver", "vehicle", "trailer"]) {
      if (!values[kind]) continue;
      payload[KIND_FIELD[kind]] = Number(values[kind]);
      names.push(resourceName(kind, lookup(kind, values[kind])));
    }
    if (!names.length) return;
    assign(job, payload, names.join(", "));
  }

  const cardProps = { day, dragging, onDropResource: dropResource, onAssign: assignWithDialog };
  const counts = { needs: groups.needs.length, ready: groups.ready.length, moving: groups.moving.length };

  return (
    <AdminWorkspaceLayout title="Planning Board" description="" highlights={[]} hideHeaderIntro className="planning-board-shell">
      <div className="pb-page">
        <header className="pb-head">
          <div>
            <h1>Planning Board</h1>
            <p>
              {loading ? "Loading…" : `${counts.needs} need assigning · ${counts.ready} ready · ${counts.moving} on the road`}
              <span className="pb-hint"> · Drag a truck, driver or trailer onto a job, or use Assign.</span>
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
            <input className="pb-date" type="date" value={day} onChange={(event) => event.target.value && setDay(event.target.value)} aria-label="Pick a date" />
            <button className="pb-btn" type="button" onClick={() => setDay((key) => addDays(key, 1))} aria-label="Next day">›</button>
          </nav>
        </header>

        {!guideHidden && (
          <ol className="pb-guide" aria-label="How the planning board works">
            <li><b>1</b><span><strong>Pick the Day</strong> you are planning.</span></li>
            <li><b>2</b><span><strong>Look at "Needs assigning".</strong> These jobs are missing a driver or a truck.</span></li>
            <li><b>3</b><span><strong>Drag</strong> a truck, driver or trailer from the right onto the job, or press <strong>Assign</strong> on the job.</span></li>
            <li className="pb-guide-note">Grey ones cannot be used (MOT, insurance or tax expired, or off road). Booked ones show when they are busy.</li>
            <li className="pb-guide-close-item"><button className="pb-guide-close" type="button" onClick={hideGuide} aria-label="Hide these tips">Got It</button></li>
          </ol>
        )}

        {error && <div className="pb-error" role="alert">{error} <button className="pb-btn" type="button" onClick={load}>Try Again</button></div>}

        <div className="pb-layout">
          <section className="pb-jobs" aria-label={`Jobs for ${describeDay(day, today)}`}>
            {!loading && !error && totalOnDay === 0 ? (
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
            ) : (<>
            <h2 className="pb-section">Needs Assigning <span className="pb-count">{counts.needs}</span></h2>
            {groups.needs.length ? (
              <ul className="pb-list">
                {groups.needs.map((job) => (
                  <JobCard key={job.id} job={groups.carriedIds.has(job.id) ? { ...job, missed: true } : job} busy={busyId === job.id} {...cardProps} />
                ))}
              </ul>
            ) : <p className="pb-empty">{loading ? "Loading…" : "Every job on this day has a driver and a truck."}</p>}

            <h2 className="pb-section">Ready to Go <span className="pb-count">{counts.ready}</span></h2>
            {groups.ready.length ? (
              <ul className="pb-list">{groups.ready.map((job) => <JobCard key={job.id} job={job} busy={busyId === job.id} {...cardProps} />)}</ul>
            ) : <p className="pb-empty">No fully assigned jobs yet.</p>}

            {groups.moving.length > 0 && (
              <>
                <h2 className="pb-section">Loading or on the Road <span className="pb-count">{counts.moving}</span></h2>
                <ul className="pb-list">{groups.moving.map((job) => <JobCard key={job.id} job={job} locked {...cardProps} />)}</ul>
              </>
            )}

            {groups.done.length > 0 && (
              <button className="pb-done-toggle" type="button" aria-expanded={showDone} onClick={() => setShowDone((value) => !value)}>
                {showDone ? "Hide" : "Show"} {groups.done.length} Finished Job{groups.done.length === 1 ? "" : "s"}
              </button>
            )}
            {showDone && <ul className="pb-list is-done">{groups.done.map((job) => <JobCard key={job.id} job={job} locked {...cardProps} />)}</ul>}
            </>)}
          </section>

          <aside className="pb-rail" aria-label="Trucks, drivers and trailers">
            <div className="pb-tabs" role="group" aria-label="Show">
              {[["all", "All"], ["vehicle", "Trucks"], ["driver", "Drivers"], ["trailer", "Trailers"]].map(([key, label]) => (
                <button key={key} type="button" className={`pb-tab${railKind === key ? " is-active" : ""}`} aria-pressed={railKind === key} onClick={() => setRailKind(key)}>{asLabel(label)}</button>
              ))}
            </div>
            <input className="pb-filter" type="search" placeholder="Search by name or registration" value={filter} onChange={(event) => setFilter(event.target.value)} aria-label="Search trucks, drivers and trailers" />
            {[["vehicle", "Trucks", visible.vehicles, resources.vehicles], ["driver", "Drivers", visible.drivers, resources.drivers], ["trailer", "Trailers", visible.trailers, resources.trailers]]
              .filter(([kind]) => railKind === "all" || railKind === kind)
              .map(([kind, title, rows, all]) => (
              <section className="pb-rail-group" key={kind}>
                <h2 className="pb-section">{asLabel(title, 14)} <span className="pb-count" title="Free and dispatchable on this day">{rows.filter((row) => !(row.dispatch_hard_blockers || []).length && !bookedOnDay(row)).length} Free</span></h2>
                {rows.length ? (
                  <ul className="pb-chips">
                    {[...rows]
                      .sort((a, b) => (a.dispatch_hard_blockers?.length || 0) - (b.dispatch_hard_blockers?.length || 0)
                        || bookedOnDay(a) - bookedOnDay(b)
                        || (a.dispatch_blockers?.length || 0) - (b.dispatch_blockers?.length || 0))
                      .map((row) => <ResourceChip key={row.id} kind={kind} row={row} day={day} onDragStart={setDragging} onDragEnd={() => setDragging(null)} />)}
                  </ul>
                ) : (
                  <p className="pb-empty">
                    {loading ? "Loading…" : filter.trim() && all.length
                      ? <>No {title.toLowerCase()} match “{filter.trim()}”. <button className="pb-link" type="button" onClick={() => setFilter("")}>Clear Search</button></>
                      : `No ${title.toLowerCase()} added yet.`}
                  </p>
                )}
              </section>
            ))}
          </aside>
        </div>
      </div>
    </AdminWorkspaceLayout>
  );
}
