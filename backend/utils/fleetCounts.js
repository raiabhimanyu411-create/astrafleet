// Truck counts shown on Overview, Vehicles and Live tracking. One definition, so the pages always agree.
// Every truck is in exactly ONE bucket, so the buckets always add up to the total (a truck that was both
// "on a job" and "not road-legal" used to be counted twice: 12 trucks showed as 14). First match wins:
//   offRoad    VOR (maintenance / stopped)
//   onRoad     its job is loading or on the road
//   notLegal   fails a legal check (MOT, insurance, road tax, PMI, serious defect): do not dispatch
//   booked     a job today that has not started (planned to collect today, or earlier and not started)
//   free       everything else: road-legal with no job today
// onJob = onRoad + booked. Forward planning: a truck booked only for a later day is still free today.
// Deleted jobs never count.
const { assetBlockers } = require("./dispatchCompliance");

// A planned job that has not started holds its truck / driver from its collection day, and for one day after
// (a late start). Older ones are stuck records (e.g. June jobs never started) and must not keep a truck
// "booked" for months; they are listed under Jobs → Overdue / missed instead.
// Late in the evening a collection just after midnight counts too: the truck is already going there.
// A blocked job (police stop, refused delivery) holds them the same way: the goods are still on the truck.
const HOLDS_TODAY_SQL = `(t.dispatch_status IN ('loading','active')
  OR (t.dispatch_status IN ('planned','blocked') AND (t.planned_departure IS NULL
      OR (t.planned_departure >= CURDATE() - INTERVAL 1 DAY
          AND t.planned_departure < GREATEST(CURDATE() + INTERVAL 1 DAY, NOW() + INTERVAL 4 HOUR)))))`;

async function fleetCounts(conn) {
  const [rows] = await conn.query(
    `SELECT v.id, v.status,
            EXISTS (SELECT 1 FROM trips t WHERE t.vehicle_id = v.id AND t.deleted_at IS NULL
                      AND ${HOLDS_TODAY_SQL}) AS on_job,
            EXISTS (SELECT 1 FROM trips t WHERE t.vehicle_id = v.id AND t.deleted_at IS NULL
                      AND t.dispatch_status IN ('loading','active')) AS on_road
     FROM vehicles v`
  );
  const blockers = await assetBlockers(conn, "vehicle", rows.map(row => row.id));
  const isVor = row => ["maintenance", "stopped"].includes(row.status);
  const freeIds = new Set();
  const counts = { total: rows.length, free: 0, onJob: 0, onRoad: 0, booked: 0, offRoad: 0, notLegal: 0 };
  for (const row of rows) {
    const onJob = Boolean(Number(row.on_job));
    const onRoad = Boolean(Number(row.on_road));
    const blocked = blockers.has(Number(row.id));
    if (isVor(row)) counts.offRoad += 1;
    else if (onRoad) counts.onRoad += 1;
    else if (blocked) counts.notLegal += 1;
    else if (onJob) counts.booked += 1;
    else {
      counts.free += 1;
      freeIds.add(Number(row.id));
    }
  }
  counts.onJob = counts.onRoad + counts.booked;
  return { ...counts, freeIds };
}

module.exports = { fleetCounts, HOLDS_TODAY_SQL };
