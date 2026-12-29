// Changing the driver, truck or trailer of a job that has already started: the driver fell ill, a truck broke down.
// The job carries on exactly where it stopped. A reason is always recorded, and the driver is told where to meet.
const { ukNowDateTimeKey } = require("./jobDateTimes");

const STARTED = ["arrived_pickup", "loaded", "in_transit", "arrived_drop"];

// Started = loading or on the road for the office, or any step already recorded by the driver.
function jobHasStarted(job) {
  if (["completed", "cancelled", "failed"].includes(job.dispatch_status)) return false;
  return ["loading", "active"].includes(job.dispatch_status) || STARTED.includes(job.driver_job_status);
}

const REASON_NEEDED = {
  code: "HANDOVER_REASON_NEEDED", field: "change_reason",
  message: "This job has already started. Enter why the driver, truck or trailer is changing."
};

async function nameOf(conn, kind, id) {
  if (!id) return "none";
  const [column, table] = { driver: ["full_name", "drivers"], vehicle: ["registration_number", "vehicles"], trailer: ["trailer_code", "trailers"] }[kind];
  const [[row]] = await conn.query(`SELECT ${column} AS name FROM ${table} WHERE id=?`, [id]);
  return row?.name || "unknown";
}

// before / after: rows with driver_id, vehicle_id, trailer_id. Returns the names for messages.
async function recordHandover(conn, { job, after, reason, meetingPlace, changedBy }) {
  const parts = [];
  for (const [kind, label] of [["driver", "Driver"], ["vehicle", "Truck"], ["trailer", "Trailer"]]) {
    const from = job[`${kind}_id`] || null;
    const to = after[`${kind}_id`] || null;
    if (String(from || "") === String(to || "")) continue;
    parts.push({ kind, label, from: await nameOf(conn, kind, from), to: await nameOf(conn, kind, to) });
  }
  if (!parts.length) return null;
  const changes = parts.map(part => `${part.label} changed: ${part.from} → ${part.to}`).join(" · ");
  const place = String(meetingPlace || "").trim().slice(0, 255) || null;
  // An earlier change nobody confirmed is over once a new one is made.
  const now = ukNowDateTimeKey();
  await conn.query("UPDATE job_handovers SET accepted_at=COALESCE(accepted_at, ?) WHERE trip_id=?", [now, job.id]);
  const driverChanged = parts.some(part => part.kind === "driver") && Boolean(after.driver_id);
  await conn.query(
    `INSERT INTO job_handovers (trip_id, from_driver_id, to_driver_id, changes, reason, meeting_place, changed_by, created_at, accepted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [job.id, job.driver_id || null, after.driver_id || null, changes, String(reason).slice(0, 1000), place, changedBy || null, now, driverChanged ? null : now]
  );
  return { changes, parts, meetingPlace: place, driverChanged };
}

// Entries for the Driver Timeline.
function handoverTimeline(handovers, format) {
  return (handovers || []).map(row => ({
    id: `handover-${row.id}`, status: "handover", label: row.changes, tone: "warning",
    reason: [row.reason, row.meeting_place && `Meeting place: ${row.meeting_place}`].filter(Boolean).join(" · "),
    source: "dispatch", driverName: row.changed_by || "Office", at: format(row.created_at), atRaw: row.created_at
  }));
}

module.exports = { REASON_NEEDED, handoverTimeline, jobHasStarted, recordHandover };
