import { asLabel } from "../../../utils/titleCase";
import { useCallback, useEffect, useRef, useState } from "react";
import { getJobHistory } from "../../../api/jobApi";
import { ukNow } from "../../../utils/ukJobTime";
import { extractUkPostcode } from "./jobPoints";
import { DelayTag, fmtDelay } from "./punctuality";

const OPEN = ["planned", "loading", "active"];
const REFRESH_MS = 60000;
const SHORT_LIST = 5;

const day = key => new Date(`${key.slice(0, 10)}T00:00:00Z`).toLocaleDateString("en-GB", { timeZone: "UTC", day: "2-digit", month: "short" });
const year = key => (key.slice(0, 4) === ukNow().slice(0, 4) ? "" : ` ${key.slice(0, 4)}`);
// "11:21", with the day in front when it is not today.
const clock = key => (!key ? "—" : key.slice(0, 10) === ukNow().slice(0, 10) ? key.slice(11, 16) : `${day(key)}, ${key.slice(11, 16)}`);

// Loads the live status and the history of one opened job, again after every change and every minute while it is open.
export function useJobMonitor(job) {
  const [data, setData] = useState(null), [failed, setFailed] = useState(false);
  const version = useRef(0);
  const reload = useCallback(() => {
    const mine = ++version.current;
    return getJobHistory(job.id)
      .then(res => { if (mine === version.current) { setData(res.data); setFailed(false); } })
      .catch(() => { if (mine === version.current) setFailed(true); });
  }, [job.id]);
  useEffect(() => { reload(); }, [job, reload]);   // the list hands over a new job object after each change
  const open = OPEN.includes(job.status);
  useEffect(() => {
    if (!open) return undefined;
    const timer = setInterval(() => { if (!document.hidden) reload(); }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [open, reload]);
  useEffect(() => () => { version.current += 1; }, []);
  return { data, failed, reload };
}

// Why the truck was late at this point: its own reason, or the one given at an earlier stop that still holds it up.
export function lateReasonFor(job, reasons, key) {
  const points = job.punctuality?.points || [], index = points.findIndex(point => point.key === String(key));
  const point = points[index];
  if (!point || !reasons?.length || point.state === "on_time") return null;   // made up the time: the reason stays in the history
  const own = reasons.filter(reason => reason.pointKey === point.key).pop();
  if (own) return { ...own, earlier: false };
  if (!["late", "overdue"].includes(point.state)) return null;
  const before = reasons.filter(reason => points.slice(0, index).some(item => item.key === reason.pointKey)).pop();
  return before ? { ...before, earlier: true } : null;
}

function Place({ place }) {
  return <b title={place.address}>{asLabel(place.label)}{place.address ? ` (${extractUkPostcode(place.address)})` : ""}</b>;
}
function Fact({ label, value, note, tone }) {
  return <div className={`job-live-fact${tone ? ` ${tone}` : ""}`}><span>{asLabel(label)}</span><strong>{value}</strong>{note && <small>{note}</small>}</div>;
}
const BASIS = { gps: "By the Truck's GPS", driver: "Driver's Own Time", delay: "Plan plus the delay so far", plan: "By the Plan" };

// One look: where the truck is going, when it gets there and leaves, how late, and why.
export function JobLive({ job, live, onAddReason }) {
  if (!live) return null;
  if (live.state === "finishing") return <div className="job-live" role="status"><div className="job-live-line">All stops are done. Waiting for the job to be completed.</div></div>;
  const late = live.lateMins > 0, { gps } = live;
  return (
    <div className={`job-live${late ? " late" : ""}`} role="status">
      <div className="job-live-line">
        {live.state === "going" && <span>{live.from ? <>Going from <Place place={live.from} /> to <Place place={live.to} /></> : <>Going to <Place place={live.to} /></>}{live.leftAt && <small>Left at {clock(live.leftAt)}</small>}</span>}
        {live.state === "at" && <span>Now at <Place place={live.to} />{live.next && <> · next <Place place={live.next} /></>}</span>}
        {live.state === "waiting" && <span>Not started yet · first stop <Place place={live.to} />{!job.driverAssigned && <small>No Driver Assigned</small>}</span>}
        <span className={`job-live-state ${late ? "late" : "ok"}`}>{late ? `${fmtDelay(live.lateMins)} Late` : live.state === "waiting" ? "On Plan" : "On Time"}</span>
      </div>
      <div className="job-live-facts">
        {live.state === "at"
          ? <Fact label="Arrived" value={live.since ? clock(live.since) : "—"} note={live.plannedArrival && `Planned ${clock(live.plannedArrival)}`} />
          : <Fact label="Arrives" value={clock(live.arrive)} tone={live.arrivalPassed ? "late" : ""} note={live.arrivalPassed ? "This time has passed, no arrival yet" : live.basis === "plan" ? BASIS.plan : `${BASIS[live.basis]} · planned ${clock(live.plannedArrival)}`} />}
        <Fact label="Leaves" value={live.leave ? `${live.arrivalPassed ? "after " : ""}${clock(live.leave)}` : "—"} note={live.plannedDeparture && `Planned ${clock(live.plannedDeparture)}`} />
        {live.finish && <Fact label={live.finishLabel} value={clock(live.finish)} note="Expected" />}
        {gps && <Fact label="Last GPS" tone={gps.fresh ? "" : "old"} value={gps.ageMins < 1 ? "Just now" : `${fmtDelay(gps.ageMins)} ago`}
          note={<>{gps.place && `${gps.place} · `}{gps.miles != null && (gps.byRoad ? `${gps.miles} mi to go · ` : `About ${gps.miles} mi away, straight line · `)}<a href={`https://www.google.com/maps?q=${gps.latitude},${gps.longitude}`} target="_blank" rel="noreferrer">Open Map</a></>} />}
      </div>
      {late && <div className="job-live-why">
        {live.reason
          ? <span><strong>Why Late</strong> {live.reason.text} <small>{live.reason.by}, {clock(live.reason.at)}{live.reason.pointLabel ? `, ${live.reason.pointLabel}` : ""}</small></span>
          : <span><strong>Why Late</strong> No reason given yet</span>}
        <button className="header-action-button" type="button" onClick={onAddReason}>{live.reason ? "New Reason" : "Add Reason"}</button>
      </div>}
    </div>
  );
}

const SOURCE = { driver: "Driver", gps: "GPS", office: "Office" };
function Line({ entry }) {
  const [open, setOpen] = useState(false);
  const shown = open ? entry.changes : entry.changes.slice(0, 3), more = entry.changes.length - shown.length;
  const who = entry.source === "gps" ? "GPS" : entry.by || SOURCE[entry.source];
  return (
    <li className={entry.tone}>
      <time dateTime={entry.at || undefined}>{entry.at ? <><b>{entry.at.slice(11, entry.exact ? 19 : 16)}</b><small>{day(entry.at)}{year(entry.at)}</small></> : <small>Time Not Recorded</small>}</time>
      <span className="job-history-dot" aria-hidden="true" />
      <div>
        <strong>{asLabel(entry.label)}</strong> {entry.lateMins != null && entry.kind !== "late_reason" && <DelayTag mins={entry.lateMins} />}
        {entry.reason && <p className="job-history-reason">Reason: {entry.reason}</p>}
        {shown.map((change, index) => <p key={index}>{change.what}: {change.from != null && <><s>{change.from}</s> → </>}{change.to ?? "removed"}</p>)}
        {more > 0 && <button type="button" onClick={() => setOpen(true)}>{more} More Change{more === 1 ? "" : "s"}</button>}
        {entry.receivedAt && <p className="job-history-muted">No signal then, received {clock(entry.receivedAt)}</p>}
      </div>
      <span className="job-history-who">{who}</span>
    </li>
  );
}

// Everything that happened to the job, newest first.
export function JobHistory({ monitor, status }) {
  const [all, setAll] = useState(false);
  const { data, failed, reload } = monitor;
  const entries = [...(data?.history || [])].reverse(), shown = all ? entries : entries.slice(0, SHORT_LIST);
  return (
    <div className="relay-driver-progress job-history">
      <div className="relay-driver-progress-head"><span className="card-label">Job History</span>{status}</div>
      {failed && <p className="job-history-muted">The history could not be loaded. <button type="button" onClick={reload}>Try again</button></p>}
      {!data && !failed && <p className="job-history-muted">Loading…</p>}
      {data && <ol className={all ? "all" : ""}>{shown.map(entry => <Line key={entry.id} entry={entry} />)}</ol>}
      {entries.length > SHORT_LIST && <button type="button" className="job-history-more" aria-expanded={all} onClick={() => setAll(value => !value)}>{all ? "Show Less" : `Show All ${entries.length}`}</button>}
      {data && !data.complete && <p className="job-history-muted">This job is older than the full history: earlier office changes were not saved here.</p>}
    </div>
  );
}

// Loads once for the opened row; the live line, the stops grid and the history all read from it.
export function JobMonitor({ job, children }) {
  return children(useJobMonitor(job));
}
