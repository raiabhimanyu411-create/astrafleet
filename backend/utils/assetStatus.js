// Freeing a truck or trailer when a job ends must not wipe an off-road status set by
// maintenance (VOR), and must not mark it free while another open job still holds it.
// Any status other than "available" is written exactly as before.

const OPEN_JOB = `deleted_at IS NULL AND dispatch_status IN ('planned','loading','active')`;
const BUSY_FIRST = `ORDER BY dispatch_status='active' DESC, dispatch_status='loading' DESC LIMIT 1`;

// The busiest other open job on this truck / trailer (active first), ignoring tripId.
async function busiestOtherJob(conn, column, assetId, tripId) {
  const [[other]] = await conn.query(
    `SELECT dispatch_status FROM trips WHERE ${column}=? AND id<>? AND ${OPEN_JOB} ${BUSY_FIRST}`,
    [assetId, tripId || 0]
  );
  return other?.dispatch_status || null;
}
const vehicleStatusFor = busiest => (!busiest ? "available" : busiest === "active" ? "in_transit" : "planned");
const trailerStatusFor = busiest => (!busiest ? "available" : ["active", "loading"].includes(busiest) ? "in_use" : "planned");

async function releaseVehicle(conn, vehicleId, tripId) {
  if (!vehicleId) return;
  const next = vehicleStatusFor(await busiestOtherJob(conn, "vehicle_id", vehicleId, tripId));
  await conn.query(
    `UPDATE vehicles SET status=? WHERE id=? AND status NOT IN ('maintenance','stopped')`,
    [next, vehicleId]
  );
}

async function releaseTrailer(conn, trailerId, tripId) {
  if (!trailerId) return;
  const next = trailerStatusFor(await busiestOtherJob(conn, "trailer_id", trailerId, tripId));
  await conn.query(
    `UPDATE trailers SET status=? WHERE id=? AND status <> 'maintenance'`,
    [next, trailerId]
  );
}

// A job's progress moved (driver app or office). Off-road (maintenance / stopped) is only cleared by the
// maintenance screens, never by a job update; and a truck on the road for another job stays "in transit"
// while this job is only planned.
async function setVehicleStatus(conn, vehicleId, status, tripId) {
  if (!vehicleId) return;
  if (status === "available") return releaseVehicle(conn, vehicleId, tripId);
  if (["maintenance", "stopped"].includes(status)) {
    await conn.query("UPDATE vehicles SET status=? WHERE id=?", [status, vehicleId]);
    return;
  }
  const next = status === "planned" && (await busiestOtherJob(conn, "vehicle_id", vehicleId, tripId)) === "active" ? "in_transit" : status;
  await conn.query(`UPDATE vehicles SET status=? WHERE id=? AND status NOT IN ('maintenance','stopped')`, [next, vehicleId]);
}

async function setTrailerStatus(conn, trailerId, status, tripId) {
  if (!trailerId) return;
  if (status === "available") return releaseTrailer(conn, trailerId, tripId);
  if (status === "maintenance") {
    await conn.query("UPDATE trailers SET status='maintenance' WHERE id=?", [trailerId]);
    return;
  }
  const busy = status === "planned" && ["active", "loading"].includes(await busiestOtherJob(conn, "trailer_id", trailerId, tripId));
  await conn.query(`UPDATE trailers SET status=? WHERE id=? AND status <> 'maintenance'`, [busy ? "in_use" : status, trailerId]);
}

async function firstRow(conn, sql, params) {
  try {
    const [[row]] = await conn.query(sql, params);
    return row || null;
  } catch (error) {
    // The DVSA compliance tables are created the first time Maintenance is opened.
    if (error.code === "ER_NO_SUCH_TABLE") return null;
    throw error;
  }
}

// Why an off-road truck / trailer may not go back on the road yet, or null. Applies whether or not a VOR
// date was recorded: an open serious defect, a failed DVSA inspection or a missed one with no approved
// inspection since.
async function roadworthinessBlock(conn, assetType, assetId) {
  const idField = assetType === "trailer" ? "trailer_id" : "vehicle_id";
  const defects = await firstRow(conn,
    `SELECT COUNT(*) AS total FROM defect_reports WHERE ${idField}=? AND status<>'resolved' AND severity IN ('high','critical')`,
    [assetId]
  );
  if (Number(defects?.total)) return "It has an open high or critical defect. Record the repair first.";
  const failed = await firstRow(conn,
    `SELECT f.id FROM compliance_inspections f
     WHERE f.asset_type=? AND f.asset_id=? AND (f.overall_result='fail' OR f.brake_result='fail') AND f.qa_status<>'approved'
       AND NOT EXISTS (SELECT 1 FROM compliance_inspections ok
         WHERE ok.asset_type=f.asset_type AND ok.asset_id=f.asset_id AND ok.qa_status='approved'
           AND (ok.inspection_date>f.inspection_date OR (ok.inspection_date=f.inspection_date AND ok.id>f.id)))
     LIMIT 1`,
    [assetType, assetId]
  );
  if (failed) return "Its last DVSA inspection failed. An approved inspection is needed first.";
  const missed = await firstRow(conn,
    `SELECT m.id FROM compliance_missed_inspections m
     WHERE m.asset_type=? AND m.asset_id=?
       AND NOT EXISTS (SELECT 1 FROM compliance_inspections ok
         WHERE ok.asset_type=m.asset_type AND ok.asset_id=m.asset_id AND ok.qa_status='approved' AND ok.inspection_date>=m.due_date)
     LIMIT 1`,
    [assetType, assetId]
  );
  return missed ? "It missed a safety inspection. An approved inspection is needed first." : null;
}

// Maintenance / VOR is over: back to what its open jobs say (planned, in transit / in use), else available.
async function returnVehicleToRoad(conn, vehicleId, fromStatuses = ["maintenance"]) {
  if (!vehicleId || (await roadworthinessBlock(conn, "vehicle", vehicleId))) return;
  const next = vehicleStatusFor(await busiestOtherJob(conn, "vehicle_id", vehicleId, 0));
  await conn.query(`UPDATE vehicles SET status=? WHERE id=? AND vor_marked_at IS NULL AND status IN (?)`, [next, vehicleId, fromStatuses]);
}

async function returnTrailerToRoad(conn, trailerId) {
  if (!trailerId || (await roadworthinessBlock(conn, "trailer", trailerId))) return;
  const next = trailerStatusFor(await busiestOtherJob(conn, "trailer_id", trailerId, 0));
  await conn.query(`UPDATE trailers SET status=? WHERE id=? AND vor_marked_at IS NULL AND status='maintenance'`, [next, trailerId]);
}

// A truck / trailer was put on a job. With forward planning it may already be on another job (even on
// the road right now), so a planned job only turns a free asset into "planned"; it never overwrites
// in transit / in use, maintenance or stopped. The last known GPS position stays, with its age.
async function bookVehicle(conn, vehicleId, dispatchStatus, tripId) {
  if (!vehicleId) return;
  if (dispatchStatus === "active") {
    await conn.query("UPDATE vehicles SET status='in_transit' WHERE id=? AND status NOT IN ('maintenance','stopped')", [vehicleId]);
  } else if (["planned", "loading"].includes(dispatchStatus)) {
    await conn.query(
      "UPDATE vehicles SET status='planned' WHERE id=? AND status='available'",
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

// A status set by hand (Vehicles or Live tracking page) must not undo what jobs and Maintenance decide.
// Returns the reason it is refused, or null when the change is allowed.
async function manualVehicleStatusBlock(conn, vehicleId, nextStatus) {
  const [[vehicle]] = await conn.query(`SELECT * FROM vehicles WHERE id = ?`, [vehicleId]);
  if (!vehicle || nextStatus === vehicle.status) return null;
  // An open VOR is closed only from Maintenance ("Back on road"), which also closes the VOR record.
  if (vehicle.status === "maintenance" && vehicle.vor_marked_at && nextStatus !== "maintenance") {
    return `${vehicle.registration_number} is off road (VOR). Put it back on the road from Maintenance.`;
  }
  if (["maintenance", "stopped"].includes(vehicle.status) && !["maintenance", "stopped"].includes(nextStatus)) {
    const reason = vehicle.vor_marked_at
      ? "It is off road (VOR). Put it back on the road from Maintenance."
      : await roadworthinessBlock(conn, "vehicle", vehicleId);
    if (reason) return `${vehicle.registration_number} cannot go back on the road yet. ${reason}`;
  }
  // A truck that is loading or on the road cannot be marked free or off road behind dispatch's back.
  if (["available", "maintenance", "stopped"].includes(nextStatus)) {
    const [[onJob]] = await conn.query(
      `SELECT trip_code FROM trips
       WHERE vehicle_id = ? AND deleted_at IS NULL AND dispatch_status IN ('loading','active') LIMIT 1`,
      [vehicleId]
    );
    if (onJob) {
      return `${vehicle.registration_number} is on job ${onJob.trip_code}. Finish or reassign the job before changing it to ${nextStatus.replace("_", " ")}.`;
    }
    return null;
  }
  return jobStatusBlock(conn, "vehicle_id", vehicleId, vehicle.registration_number, nextStatus);
}

// Planned / in transit / in use come from the job. By hand they are only accepted when a job says the same
// (e.g. a truck repaired at the roadside in the middle of its job).
async function jobStatusBlock(conn, column, assetId, name, nextStatus) {
  const [rows] = await conn.query(
    `SELECT trip_code, dispatch_status FROM trips WHERE ${column}=? AND deleted_at IS NULL AND dispatch_status IN ('planned','loading','active','blocked')`,
    [assetId]
  );
  const moving = rows.find(job => ["active", "blocked"].includes(job.dispatch_status) || (column === "trailer_id" && job.dispatch_status === "loading"));
  if (nextStatus === "planned") {
    if (moving) return `${name} is on the road with job ${moving.trip_code}, so it cannot be set to planned.`;
    return rows.length ? null : `${name} has no planned job. This status is set when it is given a job.`;
  }
  return moving ? null : `${name} is not on a running job. This status is set when its job starts.`;
}

// The same rule for a trailer's status on the Vehicles page.
async function manualTrailerStatusBlock(conn, trailer, nextStatus) {
  if (nextStatus === trailer.status) return null;
  const name = trailer.registration_number || trailer.trailer_code;
  if (["available", "maintenance"].includes(nextStatus)) {
    const [[onJob]] = await conn.query(
      `SELECT trip_code FROM trips WHERE trailer_id=? AND deleted_at IS NULL AND dispatch_status IN ('loading','active') LIMIT 1`,
      [trailer.id]
    );
    if (onJob) return `${name} is on job ${onJob.trip_code}. Finish or reassign the job before changing it to ${nextStatus}.`;
  } else {
    const blocked = await jobStatusBlock(conn, "trailer_id", trailer.id, name, nextStatus);
    if (blocked) return blocked;
  }
  if (trailer.status !== "maintenance") return null;
  const reason = trailer.vor_marked_at
    ? "It is off road (VOR). Put it back on the road from Maintenance."
    : await roadworthinessBlock(conn, "trailer", trailer.id);
  return reason ? `${name} cannot go back on the road yet. ${reason}` : null;
}

// Only an articulated truck (tractor unit) pulls a trailer; a rigid HGV, box van, tipper etc. carries its own load.
function vehicleNeedsTrailer(truckType) {
  return /artic|tractor/i.test(String(truckType || ""));
}

// An articulated truck booked without a trailer cannot carry the load. Used by every path that books a
// truck (Jobs, Dispatch, Planning board, replace truck). Returns { status, body } or null.
async function trailerNeededBlock(conn, vehicleId, trailerId) {
  if (!vehicleId || trailerId) return null;
  const [[truck]] = await conn.query("SELECT registration_number, truck_type FROM vehicles WHERE id=?", [vehicleId]);
  if (!truck || !vehicleNeedsTrailer(truck.truck_type)) return null;
  return {
    status: 400,
    body: { field: "trailer_id", message: `${truck.registration_number} is an articulated truck, so it needs a trailer. Choose the trailer.` }
  };
}

module.exports = {
  trailerNeededBlock, vehicleNeedsTrailer, manualVehicleStatusBlock, manualTrailerStatusBlock, roadworthinessBlock, bookTrailer, bookVehicle, releaseTrailer, releaseVehicle, returnTrailerToRoad, returnVehicleToRoad, setTrailerStatus, setVehicleStatus };
