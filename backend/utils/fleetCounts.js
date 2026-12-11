// Truck counts shown on Overview, Vehicles and Live tracking. One definition, so the pages always agree:
//   free       not VOR, road-legal (utils/dispatchCompliance.js) and no job today
//   onJob      has a job today: loading or on the road, or planned to collect today (or earlier, not started)
//   onRoad     its job is loading or on the road
//   booked     its job today is planned but not started yet
// Forward planning: a truck booked only for a later day is still free today.
//   offRoad    VOR (maintenance / stopped)
//   notLegal   not VOR, but fails a legal check (MOT, insurance, road tax, PMI, serious defect)
// Deleted jobs never count.
const { assetBlockers } = require("./dispatchCompliance");

async function fleetCounts(conn) {
  const [rows] = await conn.query(
    `SELECT v.id, v.status,
            EXISTS (SELECT 1 FROM trips t WHERE t.vehicle_id = v.id AND t.deleted_at IS NULL
                      AND (t.dispatch_status IN ('loading','active')
                           OR (t.dispatch_status = 'planned' AND (t.planned_departure IS NULL OR DATE(t.planned_departure) <= CURDATE())))) AS on_job,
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
    if (onJob) counts.onJob += 1;
    if (onRoad) counts.onRoad += 1;
    else if (onJob) counts.booked += 1;
    if (isVor(row)) counts.offRoad += 1;
    else if (blocked) counts.notLegal += 1;
    if (["available", "planned"].includes(row.status) && !onJob && !blocked) {
      counts.free += 1;
      freeIds.add(Number(row.id));
    }
  }
  return { ...counts, freeIds };
}

module.exports = { fleetCounts };
