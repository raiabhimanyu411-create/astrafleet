// After a point of a job is closed: is anything left to do, and if not, is the job delivered or failed?
// Used when a drop is delivered or refused, and when the last point was only a loading place or a waypoint.
const { releaseTrailer, releaseVehicle } = require("./assetStatus");
const { dateTimeKey } = require("./jobDateTimes");
const { snapshotCostSettings } = require("./jobCostSettings");

const isDone = point => ["completed", "skipped"].includes(point.status);

// points: every point after the collection except the way back to the yard, in order:
//   { key, label, kind: "drop" | "load" | "waypoint", status, arrivedAt }
async function settleJob(conn, job, points, { driverId, at, reason }) {
  const drops = points.filter(point => point.kind === "drop");
  const delivered = drops.filter(point => point.status === "completed");
  const remaining = points.filter(point => !isDone(point)).length;
  const jobStatus = remaining ? "in_transit" : delivered.length ? "delivered" : "failed_delivery";

  if (jobStatus === "in_transit") {
    await conn.query(`UPDATE trips SET driver_job_status='in_transit' WHERE id=?`, [job.id]);
  } else if (jobStatus === "failed_delivery") {
    await conn.query(`UPDATE trips SET driver_job_status='failed_delivery', dispatch_status='blocked' WHERE id=?`, [job.id]);
  } else {
    const [saved] = await conn.query(`SELECT drop_key, outcome, signature_data, photo_data, notes FROM job_drop_outcomes WHERE trip_id=?`, [job.id]);
    const outcomeOf = key => saved.find(row => row.drop_key === key);
    const proof = delivered.map(item => outcomeOf(item.key)).filter(row => row?.signature_data || row?.photo_data).pop();
    const summary = drops.map(item => {
      const row = outcomeOf(item.key);
      if (item.status === "skipped") return `${item.label}: NOT DELIVERED${row?.notes ? ` - ${row.notes}` : ""}`;
      if (!row?.notes) return null;
      return drops.length > 1 ? `${item.label}: ${row.notes}` : row.notes;
    }).filter(Boolean).join("\n");
    await conn.query(
      `UPDATE trips
       SET driver_job_status='delivered', dispatch_status='completed', actual_arrival=COALESCE(actual_arrival, ?), delivery_notes=?,
           pod_signature_data=?, pod_photo_data=?, pod_status=?
       WHERE id=?`,
      [dateTimeKey(delivered[delivered.length - 1].arrivedAt) || null, summary || null, proof?.signature_data || null, proof?.photo_data || null, proof ? "uploaded" : "pending", job.id]
    );
  }

  if (job.driver_job_status !== jobStatus) {
    await conn.query(
      `INSERT INTO driver_job_status_events (trip_id, driver_id, status, reason, source, created_at) VALUES (?, ?, ?, ?, 'driver', ?)`,
      [job.id, driverId, jobStatus, reason || null, at]
    );
  }
  if (jobStatus !== "in_transit") {
    if (job.vehicle_id) await releaseVehicle(conn, job.vehicle_id, job.id);
    if (job.trailer_id) await releaseTrailer(conn, job.trailer_id, job.id);
  }
  if (jobStatus === "delivered") await snapshotCostSettings(conn, job.id);
  return { jobStatus, remaining };
}

module.exports = { isDone, settleJob };
