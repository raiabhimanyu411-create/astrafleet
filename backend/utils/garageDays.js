// The day a truck or trailer goes to the garage, chosen in Maintenance → Next week.
// Kept apart from the due date: booking the garage never moves a legal date. A garage day belongs to one cycle,
// so once a newer completed job of the same type exists it no longer counts.
const GARAGE_BOOKED = `j.garage_date IS NOT NULL AND j.status IN ('planned','booked','in_progress')
  AND (j.defect_id IS NOT NULL OR COALESCE(j.garage_after_job_id, 0) = COALESCE((
    SELECT done.id FROM maintenance_jobs done
    WHERE done.asset_type=j.asset_type AND done.service_type=j.service_type AND done.status='completed'
      AND done.vehicle_id <=> j.vehicle_id AND done.trailer_id <=> j.trailer_id
    ORDER BY done.service_date DESC, done.id DESC LIMIT 1), 0))`;

// [{ jobId, assetId, date, serviceType, garageName }] of these trucks (kind "vehicle") or trailers.
async function garageDays(conn, kind, ids) {
  const list = [...new Set((ids || []).map(Number).filter(Boolean))];
  if (!list.length) return [];
  const column = kind === "trailer" ? "trailer_id" : "vehicle_id";
  try {
    const [rows] = await conn.query(
      `SELECT j.id, j.${column} AS asset_id, DATE_FORMAT(j.garage_date, '%Y-%m-%d') AS garage_date, j.service_type, j.garage_name
       FROM maintenance_jobs j WHERE j.${column} IN (?) AND ${GARAGE_BOOKED} ORDER BY j.garage_date`,
      [list]
    );
    return rows.map((row) => ({ jobId: row.id, assetId: Number(row.asset_id), date: row.garage_date, serviceType: row.service_type, garageName: row.garage_name || "" }));
  } catch (error) {
    // Maintenance adds its table and columns a moment after the server starts.
    if (["ER_NO_SUCH_TABLE", "ER_BAD_FIELD_ERROR"].includes(error.code)) return [];
    throw error;
  }
}

module.exports = { GARAGE_BOOKED, garageDays };
