// Freeing a truck or trailer when a job ends must not wipe an off-road status set by
// maintenance (VOR), and must not mark it free while another open job still holds it.
// Any status other than "available" is written exactly as before.

const OPEN_JOB = `deleted_at IS NULL AND dispatch_status IN ('planned','loading','active')`;
const BUSY_FIRST = `ORDER BY dispatch_status='active' DESC, dispatch_status='loading' DESC LIMIT 1`;

async function releaseVehicle(conn, vehicleId, tripId) {
  if (!vehicleId) return;
  const [[other]] = await conn.query(
    `SELECT dispatch_status FROM trips WHERE vehicle_id=? AND id<>? AND ${OPEN_JOB} ${BUSY_FIRST}`,
    [vehicleId, tripId || 0]
  );
  const next = !other ? "available" : other.dispatch_status === "active" ? "in_transit" : "planned";
  await conn.query(
    `UPDATE vehicles SET status=? WHERE id=? AND status NOT IN ('maintenance','stopped')`,
    [next, vehicleId]
  );
}

async function releaseTrailer(conn, trailerId, tripId) {
  if (!trailerId) return;
  const [[other]] = await conn.query(
    `SELECT dispatch_status FROM trips WHERE trailer_id=? AND id<>? AND ${OPEN_JOB} ${BUSY_FIRST}`,
    [trailerId, tripId || 0]
  );
  const next = !other ? "available" : ["active", "loading"].includes(other.dispatch_status) ? "in_use" : "planned";
  await conn.query(
    `UPDATE trailers SET status=? WHERE id=? AND status <> 'maintenance'`,
    [next, trailerId]
  );
}

async function setVehicleStatus(conn, vehicleId, status, tripId) {
  if (!vehicleId) return;
  if (status === "available") return releaseVehicle(conn, vehicleId, tripId);
  await conn.query("UPDATE vehicles SET status=? WHERE id=?", [status, vehicleId]);
}

async function setTrailerStatus(conn, trailerId, status, tripId) {
  if (!trailerId) return;
  if (status === "available") return releaseTrailer(conn, trailerId, tripId);
  await conn.query("UPDATE trailers SET status=? WHERE id=?", [status, trailerId]);
}

// A truck / trailer was put on a job. With forward planning it may already be on another job (even on
// the road right now), so a planned job only turns a free asset into "planned"; it never overwrites
// in transit / in use, maintenance or stopped. Free assets also drop their old GPS position, as before.
async function bookVehicle(conn, vehicleId, dispatchStatus, tripId) {
  if (!vehicleId) return;
  if (dispatchStatus === "active") {
    await conn.query("UPDATE vehicles SET status='in_transit' WHERE id=? AND status NOT IN ('maintenance','stopped')", [vehicleId]);
  } else if (["planned", "loading"].includes(dispatchStatus)) {
    await conn.query(
      `UPDATE vehicles SET status='planned', current_location=NULL, speed_kph=0,
              gps_latitude=NULL, gps_longitude=NULL, gps_accuracy_m=NULL, last_ping_at=NULL
       WHERE id=? AND status='available'`,
      [vehicleId]
    );
  } else {
    await releaseVehicle(conn, vehicleId, tripId);
  }
}

async function bookTrailer(conn, trailerId, dispatchStatus, tripId) {
  if (!trailerId) return;
  if (["active", "loading"].includes(dispatchStatus)) {
    await conn.query("UPDATE trailers SET status='in_use' WHERE id=? AND status <> 'maintenance'", [trailerId]);
  } else if (dispatchStatus === "planned") {
    await conn.query("UPDATE trailers SET status='planned' WHERE id=? AND status='available'", [trailerId]);
  } else {
    await releaseTrailer(conn, trailerId, tripId);
  }
}

module.exports = { bookTrailer, bookVehicle, releaseTrailer, releaseVehicle, setTrailerStatus, setVehicleStatus };
