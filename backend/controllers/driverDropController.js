const { podEvidenceIssue } = require("../utils/podEvidence");
// One drop at a time: the driver either delivers it with its own POD, or records why it could not be delivered
// and carries on to the next drop. Closing the last drop closes the job.
const db = require("../db/connection");
const { getDriverFromSession, dropHelpers } = require("./driverController");
const { emitJobUpdate } = require("../realtime");
const { releaseTrailer, releaseVehicle } = require("../utils/assetStatus");
const { dateTimeKey } = require("../utils/jobDateTimes");
const { snapshotCostSettings } = require("../utils/jobCostSettings");
const { ensureDropOutcomeSchema } = require("../utils/dropOutcomes");
const { jobEventTime } = require("../utils/driverEventTime");
const { transactionalJobAction } = require("../utils/jobTransaction");

const { createControlRoomAlert, ensureDriverOpsSchema, extractPostcode, hasActiveShift, isReturnStop } = dropHelpers;
const isDone = drop => ["completed", "skipped"].includes(drop.status);

// Delivery drops in driving order, numbered like the driver app. The return to the yard is not a delivery.
async function loadDrops(conn, job) {
  const [stops] = await conn.query(`SELECT id, address, status, actual_arrival FROM job_stops WHERE trip_id=? ORDER BY stop_order ASC`, [job.id]);
  const pickupPostcode = extractPostcode(job.pickup_address || job.origin_hub);
  const lastStopId = stops.length ? stops[stops.length - 1].id : null;
  return [
    { key: "drop-1", label: "Drop 1", status: job.primary_drop_status || "pending", arrivedAt: job.primary_drop_arrived_at },
    ...stops
      .map((stop, index) => ({ key: String(stop.id), stopId: stop.id, label: `Drop ${index + 2}`, status: stop.status, arrivedAt: stop.actual_arrival, isReturn: isReturnStop(stop, pickupPostcode, lastStopId) }))
      .filter(stop => !stop.isReturn)
  ];
}

async function closeDrop(req, res, outcome) {
  const conn = req.jobConnection;
  try {
    const driver = await getDriverFromSession(req);
    if (!driver) return res.status(404).json({ message: "Driver profile not linked to this login." });

    const { jobId, dropKey } = req.params;
    const { signatureData, photoData, deliveryNotes } = req.body || {};
    const reason = String(req.body?.reason || "").trim();
    if (outcome === "delivered" && !signatureData && !photoData) return res.status(400).json({ message: "POD signature or delivery photo is required." });
    const evidenceIssue = outcome === "delivered" ? podEvidenceIssue({ signatureData, photoData }) : null;
    if (evidenceIssue) return res.status(400).json(evidenceIssue);
    if (outcome === "failed" && !reason) return res.status(400).json({ message: "Enter why this drop could not be delivered." });

    const [[job]] = await conn.query(
      `SELECT t.id, t.vehicle_id, t.trailer_id, t.dispatch_status, t.driver_job_status, t.primary_drop_status, t.primary_drop_arrived_at, t.failed_delivery_reason, t.pickup_address, r.origin_hub
       FROM trips t
       LEFT JOIN routes r ON r.id = t.route_id
       WHERE t.id=? AND t.driver_id=? AND t.deleted_at IS NULL`,
      [jobId, driver.id]
    );
    if (!job) return res.status(404).json({ message: "Assigned job not found." });

    const drops = await loadDrops(conn, job);
    const index = drops.findIndex(drop => drop.key === String(dropKey));
    if (index < 0) return res.status(404).json({ message: "This drop is no longer on the job." });
    const drop = drops[index];

    if (isDone(drop)) {
      // The phone resends when it lost the reply to its first attempt; that must not look like an error.
      const [[saved]] = await conn.query(`SELECT outcome FROM job_drop_outcomes WHERE trip_id=? AND drop_key=?`, [job.id, drop.key]);
      if (saved?.outcome === outcome) return res.json({ message: `${drop.label} is already recorded.`, jobStatus: job.driver_job_status });
      return res.status(409).json({ message: `${drop.label} is already closed.` });
    }
    if (["completed", "blocked", "cancelled", "failed"].includes(job.dispatch_status)) return res.status(409).json({ message: "This job is closed or blocked. Dispatch must reopen it." });
    if (!["in_transit", "arrived_drop"].includes(job.driver_job_status) || job.dispatch_status !== "active") return res.status(409).json({ message: "Start the journey before updating a drop." });
    if (!(await hasActiveShift(driver.id))) return res.status(409).json({ message: "Start your shift before updating a drop." });
    if (drops.slice(0, index).some(earlier => !isDone(earlier))) return res.status(409).json({ message: "Complete the preceding drop before updating this one." });
    if (outcome === "delivered" && drop.status !== "arrived") return res.status(409).json({ message: `Record arrival at ${drop.label} before submitting POD.` });

    const at = await jobEventTime(conn, req, job.id);
    const dropStatus = outcome === "delivered" ? "completed" : "skipped";
    // A drop refused by phone was never visited, so it gets no arrival or departure time.
    const leftAt = drop.status === "arrived" ? at : null;
    if (drop.stopId) {
      await conn.query(`UPDATE job_stops SET status=?, actual_departure=COALESCE(actual_departure, ?) WHERE id=? AND trip_id=?`, [dropStatus, leftAt, drop.stopId, job.id]);
    } else {
      await conn.query(`UPDATE trips SET primary_drop_status=?, primary_drop_completed_at=COALESCE(primary_drop_completed_at, ?) WHERE id=?`, [dropStatus, leftAt, job.id]);
    }
    drop.status = dropStatus;

    const notes = outcome === "delivered" ? String(deliveryNotes || "").trim() || null : reason;
    await conn.query(
      `INSERT INTO job_drop_outcomes (trip_id, driver_id, drop_key, outcome, signature_data, photo_data, notes, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE driver_id=VALUES(driver_id), outcome=VALUES(outcome), signature_data=VALUES(signature_data), photo_data=VALUES(photo_data), notes=VALUES(notes), recorded_at=VALUES(recorded_at)`,
      [job.id, driver.id, drop.key, outcome, outcome === "delivered" ? signatureData || null : null, outcome === "delivered" ? photoData || null : null, notes, at]
    );

    if (outcome === "failed") {
      await conn.query(`UPDATE trips SET failed_delivery_reason=? WHERE id=?`, [[job.failed_delivery_reason, `${drop.label}: ${reason}`].filter(Boolean).join(" | "), job.id]);
      await createControlRoomAlert({
        title: `${drop.label} not delivered`,
        description: `${driver.full_name}: ${reason}`,
        severity: "high",
        driverId: driver.id,
        tripId: job.id,
        vehicleId: job.vehicle_id || null
      }, conn);
    }

    const remaining = drops.filter(item => !isDone(item)).length;
    const delivered = drops.filter(item => item.status === "completed");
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
        [job.id, driver.id, jobStatus, outcome === "failed" ? `${drop.label} not delivered: ${reason}` : `${drop.label} delivered.`, at]
      );
    }
    if (jobStatus !== "in_transit") {
      if (job.vehicle_id) await releaseVehicle(conn, job.vehicle_id, job.id);
      if (job.trailer_id) await releaseTrailer(conn, job.trailer_id, job.id);
    }
    if (jobStatus === "delivered") await snapshotCostSettings(conn, job.id);

    req.jobEvents.push({ jobId: Number(job.id), source: "driver-drop", dropKey: drop.key, dropOutcome: outcome, status: jobStatus });
    res.json({ message: outcome === "delivered" ? `${drop.label} delivered.` : `${drop.label} recorded as not delivered.`, jobStatus, remainingDrops: remaining });
  } catch (err) {
    res.status(500).json({ message: "Drop update error", error: err.message });
  }
}

// Tables are prepared before the transaction starts: CREATE TABLE inside it would commit it halfway.
const ensureSchema = async () => { await ensureDriverOpsSchema(); await ensureDropOutcomeSchema(); };
const action = outcome => transactionalJobAction(db, ensureSchema, emitJobUpdate, (req, res) => closeDrop(req, res, outcome));

// POST /api/drivers/me/jobs/:jobId/drops/:dropKey/pod      { signatureData, photoData, deliveryNotes, occurredAt }
exports.submitDropPod = action("delivered");
// POST /api/drivers/me/jobs/:jobId/drops/:dropKey/failed   { reason, occurredAt }
exports.failDrop = action("failed");
