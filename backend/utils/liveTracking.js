// Live tracking: which job a truck is on, and which truck a driver's phone is in.
const { dateTimeKey, ukNowDateTimeKey, wallMinutesBetween } = require("./jobDateTimes");

const GPS_FRESH_MINS = 15;
const MOVING_KPH = 5;
const MAX_KPH = 90;                 // 56 mph, the UK HGV limiter
const MAX_ACCURACY_M = 5000;        // a phone that only knows its town says nothing about the truck
const toMph = kph => Math.round(Number(kph || 0) * 0.621371);

// The job of a truck (v.id = vehicles row). Today's work comes before a job somebody never closed, and a
// job only planned for a later day comes last. Planned jobs from before yesterday were missed: they do not count.
const JOB_OF_TRUCK_SQL = `(
  SELECT j.id FROM trips j
  WHERE j.vehicle_id = v.id AND j.deleted_at IS NULL
    AND (j.dispatch_status IN ('active','loading','blocked')
      OR (j.dispatch_status = 'planned' AND (j.planned_departure IS NULL OR DATE(j.planned_departure) >= CURDATE() - INTERVAL 1 DAY)))
  ORDER BY
    CASE
      -- A job leaving in the next hours is the current work, also when it starts after midnight
      -- (at 23:30 a 00:30 collection beats an old job that was never closed).
      WHEN j.planned_departure BETWEEN NOW() - INTERVAL 12 HOUR AND NOW() + INTERVAL 12 HOUR THEN 0
      WHEN j.dispatch_status = 'planned' AND DATE(j.planned_departure) > CURDATE() THEN 2
      WHEN DATE(COALESCE(j.planned_departure, j.created_at)) = CURDATE()
        OR COALESCE(j.calculated_unload_end, j.calculated_arrival) >= NOW() - INTERVAL 12 HOUR THEN 0
      ELSE 1
    END,
    FIELD(j.dispatch_status, 'active','loading','blocked','planned'), j.planned_departure, j.id DESC
  LIMIT 1)`;

// The truck a driver's GPS moves, or null. In this order: the job they are on (also when it is blocked or the
// delivery failed: the goods are still on board), else the next one. A driver who finished a job in this shift is
// still in that truck until the next collection is an hour away.
async function truckOfDriver(db, driverId) {
  const [jobs] = await db.query(
    `SELECT t.id, t.vehicle_id, t.planned_departure, t.dispatch_status, COALESCE(t.driver_job_status, 'accepted') AS step,
            EXISTS (SELECT 1 FROM job_handovers h WHERE h.trip_id = t.id AND h.to_driver_id = t.driver_id AND h.accepted_at IS NULL
                      AND NOT EXISTS (SELECT 1 FROM driver_job_status_events e
                                      WHERE e.trip_id = t.id AND e.driver_id = t.driver_id AND e.created_at >= h.created_at)) AS not_taken_over
     FROM trips t
     WHERE t.driver_id = ? AND t.vehicle_id IS NOT NULL AND t.deleted_at IS NULL
       AND COALESCE(t.dispatch_status, 'planned') IN ('planned','loading','active','blocked')
       AND COALESCE(t.driver_job_status, 'accepted') IN ('accepted','arrived_pickup','loaded','in_transit','arrived_drop','failed_delivery')
     ORDER BY
       -- Today's work first: a job running today (or a multi-day job still inside its timings) beats an
       -- old job a driver never closed, even if that one is stuck "in transit" on another truck.
       CASE
         WHEN DATE(COALESCE(t.planned_departure, t.created_at)) = CURDATE() THEN 0
         WHEN COALESCE(t.planned_departure, t.created_at) < NOW()
           AND COALESCE(t.calculated_unload_end, t.calculated_arrival) >= NOW() - INTERVAL 12 HOUR THEN 0
         ELSE 1
       END,
       FIELD(COALESCE(t.driver_job_status, 'accepted'), 'in_transit','loaded','arrived_pickup','arrived_drop','failed_delivery','accepted'),
       ABS(TIMESTAMPDIFF(MINUTE, COALESCE(t.planned_departure, t.created_at), NOW()))`,
    [driverId]
  );
  const now = ukNowDateTimeKey();
  const minsToCollection = job => (job.planned_departure ? wallMinutesBetween(now, dateTimeKey(job.planned_departure)) : 0);
  const started = job => job.step !== "accepted" || ["loading", "active", "blocked"].includes(job.dispatch_status);
  // A job nobody started says where the truck is only near its collection time.
  const current = jobs.find(job => started(job) || (minsToCollection(job) <= 12 * 60 && minsToCollection(job) >= -24 * 60));
  if (current && (started(current) || minsToCollection(current) <= 60)) {
    // Dispatch gave them this running trip, but they have not reached the truck yet.
    return current.not_taken_over ? null : { jobId: current.id, vehicleId: current.vehicle_id };
  }
  const [[finished]] = await db.query(
    `SELECT t.id, t.vehicle_id FROM trips t
     INNER JOIN driver_shifts s ON s.driver_id = t.driver_id AND s.status = 'active'
     INNER JOIN driver_job_status_events e ON e.trip_id = t.id AND e.driver_id = t.driver_id AND e.status = 'delivered' AND e.created_at >= s.shift_start
     WHERE t.driver_id = ? AND t.vehicle_id IS NOT NULL AND t.deleted_at IS NULL AND t.dispatch_status = 'completed'
       AND NOT EXISTS (SELECT 1 FROM trips o WHERE o.vehicle_id = t.vehicle_id AND o.driver_id <> t.driver_id
                         AND o.deleted_at IS NULL AND o.dispatch_status IN ('loading','active'))
     ORDER BY e.created_at DESC, e.id DESC LIMIT 1`,
    [driverId]
  );
  if (finished) return { jobId: finished.id, vehicleId: finished.vehicle_id };
  return current ? { jobId: current.id, vehicleId: current.vehicle_id } : null;
}

// One truck's state, the same on the list, the map and its own page.
function describeTruck(row) {
  const mins = row.last_ping_at ? Math.max(0, Math.round((Date.now() - new Date(row.last_ping_at)) / 60000)) : null;
  const hasGps = row.gps_latitude != null && row.gps_longitude != null;
  const stale = !hasGps || mins == null || mins > GPS_FRESH_MINS;
  // A speed from hours ago is not a speed.
  const speed = stale ? null : Number(row.speed_kph || 0);
  const onDuty = Boolean(row.trip_id && ["active", "loading", "blocked"].includes(row.dispatch_status));
  const dueToday = row.dispatch_status === "planned" && (!row.planned_departure
    || dateTimeKey(row.planned_departure).slice(0, 10) <= ukNowDateTimeKey().slice(0, 10)
    // Late in the evening: a collection just after midnight is work the truck is already driving to.
    || wallMinutesBetween(ukNowDateTimeKey(), dateTimeKey(row.planned_departure)) <= 4 * 60);
  const moving = speed != null && speed >= MOVING_KPH;
  let state = "Parked";
  if (["maintenance", "stopped"].includes(row.status)) state = "Off Road";
  else if (stale) state = "Tracking Offline";
  else if (moving) state = onDuty || dueToday || Number(row.just_finished) ? "Moving" : "Moving Without Duty";
  else if (onDuty) state = "Stopped On Duty";
  else if (dueToday) state = "Assigned";
  return { mins, hasGps, stale, speed, onDuty, dueToday, state, overspeed: speed != null && speed > MAX_KPH };
}

module.exports = { GPS_FRESH_MINS, JOB_OF_TRUCK_SQL, MAX_ACCURACY_M, MAX_KPH, describeTruck, toMph, truckOfDriver };
