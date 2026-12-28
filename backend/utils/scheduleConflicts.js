// Can this driver / truck / trailer take this job? Forward planning rule (Dec 2026):
//   A driver, truck or trailer may hold several open jobs, as long as their time windows do not overlap.
//   Window of a job = planned collection time → planned unload end (calculated_unload_end), falling back to
//   the ETA, then collection + total job duration, then collection + 8 hours.
//   A job that is loading or on the road holds its resources until it is actually finished: its window
//   runs until its planned end or now, whichever is later, so a late running job still blocks the next one.
//   A job with no collection time cannot be checked against others, so any other open job counts as a clash.
// Times are UK wall-clock, the same as everywhere else in the app (see db/connection.js).
const { garageDays } = require("./garageDays");
const OPEN = "('planned','loading','active')";
const DEFAULT_WINDOW_MINS = 480;

const END_SQL = `COALESCE(t.calculated_unload_end, t.eta,
  DATE_ADD(t.planned_departure, INTERVAL COALESCE(t.total_job_duration_mins, ${DEFAULT_WINDOW_MINS}) MINUTE))`;
const HELD_UNTIL_SQL = `IF(t.dispatch_status IN ('loading','active'), GREATEST(${END_SQL}, NOW()), ${END_SQL})`;

const FIELDS = { driver: "driver_id", vehicle: "vehicle_id", trailer: "trailer_id" };
// A truck or trailer with a garage day (Maintenance → Next week) cannot be on a job during the garage's hours that day.
const GARAGE_HOURS = { from: "06:00", to: "18:00" };
const garageWindow = (date) => ({ start: `${date} ${GARAGE_HOURS.from}:00`, end: `${date} ${GARAGE_HOURS.to}:00` });

const LABELS = { driver: "Driver", vehicle: "Truck", trailer: "Trailer" };

const pad = (n) => String(n).padStart(2, "0");
function toKey(value) {
  if (!value) return null;
  if (value instanceof Date) {
    return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())} ${pad(value.getHours())}:${pad(value.getMinutes())}:00`;
  }
  const text = String(value).trim().replace("T", " ");
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(text)) return null;
  return text.length === 16 ? `${text}:00` : text.slice(0, 19);
}
function addMinutes(key, minutes) {
  const [date, time] = key.split(" ");
  const [y, m, d] = date.split("-").map(Number);
  const [hh, mm] = time.split(":").map(Number);
  const value = new Date(Date.UTC(y, m - 1, d, hh, mm + Number(minutes)));
  return value.toISOString().slice(0, 19).replace("T", " ");
}
function display(key) {
  const text = toKey(key);
  if (!text) return "time not set";
  const [date, time] = text.split(" ");
  const [y, m, d] = date.split("-").map(Number);
  const day = new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-GB", { day: "2-digit", month: "short", timeZone: "UTC" });
  return `${day} ${time.slice(0, 5)}`;
}

// The window of a job from its (possibly not yet saved) plan: { start, end } as "YYYY-MM-DD HH:MM:SS", or null.
function jobWindow(plan = {}) {
  const start = toKey(plan.planned_departure);
  if (!start) return null;
  const end = toKey(plan.calculated_unload_end) || toKey(plan.eta)
    || addMinutes(start, Number(plan.total_job_duration_mins) > 0 ? Number(plan.total_job_duration_mins) : DEFAULT_WINDOW_MINS);
  return { start, end: end > start ? end : addMinutes(start, DEFAULT_WINDOW_MINS) };
}

// First open job of this resource that clashes with `window` (ignoring job `excludeJobId`), or null.
async function findClash(conn, kind, resourceId, window, excludeJobId = 0) {
  if (!resourceId) return null;
  const field = FIELDS[kind];
  const params = [resourceId, excludeJobId || 0];
  let overlap = "";
  if (window) {
    overlap = `AND (t.planned_departure IS NULL OR (t.planned_departure < ? AND ${HELD_UNTIL_SQL} > ?))`;
    params.push(window.end, window.start);
  }
  const [[row]] = await conn.query(
    `SELECT t.id, t.trip_code, t.dispatch_status, t.planned_departure, ${END_SQL} AS planned_end
     FROM trips t
     WHERE t.${field} = ? AND t.id <> ? AND t.deleted_at IS NULL AND t.dispatch_status IN ${OPEN} ${overlap}
     ORDER BY t.planned_departure LIMIT 1`,
    params
  );
  return row || null;
}

// A job that ends on a later day shows the end date too ("14 Sep 08:00–16 Sep 17:00"), not just "17:00".
const sameDay = (a, b) => toKey(a).slice(0, 10) === toKey(b).slice(0, 10);

function clashMessage(kind, clash) {
  const where = clash.dispatch_status === "planned"
    ? `${display(clash.planned_departure)}–${sameDay(clash.planned_departure, clash.planned_end) ? display(clash.planned_end).slice(-5) : display(clash.planned_end)}`
    : `on the road now, planned to finish ${display(clash.planned_end)}`;
  return `${LABELS[kind]} is already on job ${clash.trip_code} (${where}), which overlaps this job. Choose another ${LABELS[kind].toLowerCase()} or change the times.`;
}

// Checks every resource given; returns { status, body } for the first clash, or null when all are free.
// resources: { driver: id, vehicle: id, trailer: id } (missing / null ones are skipped).
async function checkScheduleClashes(conn, resources, plan, excludeJobId = 0) {
  const window = jobWindow(plan);
  for (const kind of ["driver", "vehicle", "trailer"]) {
    const clash = await findClash(conn, kind, resources[kind], window, excludeJobId);
    if (clash) {
      return { status: 409, body: { code: "SCHEDULE_CLASH", message: clashMessage(kind, clash), clash: { kind, jobId: clash.id, jobCode: clash.trip_code } } };
    }
    const garage = window && kind !== "driver" && resources[kind]
      ? (await garageDays(conn, kind, [resources[kind]])).find((day) => garageWindow(day.date).start < window.end && garageWindow(day.date).end > window.start)
      : null;
    if (garage) {
      return {
        status: 409,
        body: {
          code: "SCHEDULE_CLASH",
          message: `${LABELS[kind]} is at the garage on ${display(`${garage.date} 00:00:00`).slice(0, -6)} (${garage.serviceType}). Choose another ${LABELS[kind].toLowerCase()}, change the times, or move the garage day in Maintenance → Next week.`,
          clash: { kind, jobId: null, jobCode: "Garage" }
        }
      };
    }
  }
  return null;
}

// Open job windows per resource: Map id -> [{ jobId, code, status, start, end }].
async function jobWindows(conn, kind, ids) {
  const list = [...new Set((ids || []).map(Number).filter(Boolean))];
  if (!list.length) return new Map();
  const field = FIELDS[kind];
  const [rows] = await conn.query(
    `SELECT t.${field} AS resource_id, t.id, t.trip_code, t.dispatch_status,
            DATE_FORMAT(t.planned_departure, '%Y-%m-%dT%H:%i') AS start_at,
            DATE_FORMAT(${HELD_UNTIL_SQL}, '%Y-%m-%dT%H:%i') AS end_at
     FROM trips t
     WHERE t.${field} IN (?) AND t.deleted_at IS NULL AND t.dispatch_status IN ${OPEN}
     ORDER BY t.planned_departure`,
    [list]
  );
  const map = new Map();
  for (const row of rows) {
    const key = Number(row.resource_id);
    map.set(key, [...(map.get(key) || []), { jobId: row.id, code: row.trip_code, status: row.dispatch_status, start: row.start_at, end: row.end_at }]);
  }
  return map;
}

// The same for pick-lists and the planning board, with the garage days added (jobId null).
async function openWindows(conn, kind, ids) {
  const map = await jobWindows(conn, kind, ids);
  if (kind === "driver") return map;
  for (const day of await garageDays(conn, kind, ids)) {
    const window = garageWindow(day.date);
    const booked = { jobId: null, code: `Garage (${day.serviceType})`, status: "planned", start: window.start.slice(0, 16).replace(" ", "T"), end: window.end.slice(0, 16).replace(" ", "T") };
    map.set(day.assetId, [...(map.get(day.assetId) || []), booked]);
  }
  return map;
}

// Starting a job (loading / on the road): its driver, truck and trailer must not be working on another job
// right now. Planned future jobs are fine; this is about two jobs physically running at once.
// Returns { status, body } or null. jobRow needs driver_id, vehicle_id, trailer_id.
async function checkNotBusyNow(conn, jobRow, jobId) {
  for (const kind of ["driver", "vehicle", "trailer"]) {
    const resourceId = jobRow[FIELDS[kind]];
    if (!resourceId) continue;
    const [[busy]] = await conn.query(
      `SELECT trip_code FROM trips WHERE ${FIELDS[kind]} = ? AND id <> ? AND deleted_at IS NULL AND dispatch_status IN ('loading','active') LIMIT 1`,
      [resourceId, jobId]
    );
    if (busy) {
      return { status: 409, body: { code: "RESOURCE_BUSY", message: `${LABELS[kind]} is still working on job ${busy.trip_code}. Finish that job before starting this one.` } };
    }
  }
  return null;
}

module.exports = { jobWindow, findClash, checkScheduleClashes, checkNotBusyNow, garageWindow, jobWindows, openWindows, clashMessage };
