const { podEvidenceIssue } = require("../utils/podEvidence");
// One drop at a time: the driver either delivers it with its own POD, or records why it could not be delivered
// and carries on to the next drop. Closing the last drop closes the job.
const db = require("../db/connection");
const { getDriverFromSession, dropHelpers } = require("./driverController");
const { emitJobUpdate } = require("../realtime");
const { ensureDropOutcomeSchema } = require("../utils/dropOutcomes");
const { ensureJobGoodsSchema } = require("../utils/jobGoods");
const { jobEventTime } = require("../utils/driverEventTime");
const { transactionalJobAction } = require("../utils/jobTransaction");
const { isDone, settleJob } = require("../utils/jobSettle");

const { createControlRoomAlert, ensureDriverOpsSchema, hasActiveShift, loadDrops } = dropHelpers;

async function closeDrop(req, res, outcome) {
  const conn = req.jobConnection;
  try {
    const driver = await getDriverFromSession(req);
    if (!driver) return res.status(404).json({ message: "Driver profile not linked to this login." });

    const { jobId, dropKey } = req.params;
    const { signatureData, photoData, deliveryNotes } = req.body || {};
    const reason = String(req.body?.reason || "").trim();
    const evidenceIssue = outcome === "delivered" && (signatureData || photoData) ? podEvidenceIssue({ signatureData, photoData }) : null;
    if (evidenceIssue) return res.status(400).json(evidenceIssue);
    if (outcome === "failed" && !reason) return res.status(400).json({ message: "Enter why this drop could not be delivered." });

    const [[job]] = await conn.query(
      `SELECT t.id, t.vehicle_id, t.trailer_id, t.dispatch_status, t.driver_job_status, t.primary_drop_status, t.primary_drop_arrived_at, t.failed_delivery_reason, t.pickup_address, t.primary_drop_type, r.origin_hub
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
    // Goods are only loaded here, or it is a waypoint: there is nothing to sign for.
    const needsProof = drop.kind === "drop";
    if (outcome === "delivered" && needsProof && !signatureData && !photoData) return res.status(400).json({ message: "POD signature or delivery photo is required." });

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
    if (outcome === "delivered" && drop.status !== "arrived") return res.status(409).json({ message: `Record arrival at ${drop.label} before ${needsProof ? "submitting POD" : "carrying on"}.` });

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
      // The app asks whether the goods waiting at this stop were still loaded.
      if (needsProof && req.body?.goodsLoaded === true) await conn.query("UPDATE job_goods SET loaded_anyway=1 WHERE trip_id=? AND load_point=?", [job.id, drop.key]);
      await conn.query(`UPDATE trips SET failed_delivery_reason=? WHERE id=?`, [[job.failed_delivery_reason, `${drop.label}: ${reason}`].filter(Boolean).join(" | "), job.id]);
      await createControlRoomAlert({
        title: `${drop.label} ${needsProof ? "not delivered" : drop.kind === "load" ? "not collected" : "skipped"}`,
        description: `${driver.full_name}: ${reason}`,
        severity: "high",
        driverId: driver.id,
        tripId: job.id,
        vehicleId: job.vehicle_id || null
      }, conn);
    }

    const done = needsProof ? "delivered" : drop.kind === "load" ? "collected" : "passed";
    const { jobStatus, remaining } = await settleJob(conn, job, drops, {
      driverId: driver.id, at, reason: outcome === "failed" ? `${drop.label} not ${done}: ${reason}` : `${drop.label} ${done}.`
    });

    req.jobEvents.push({ jobId: Number(job.id), source: "driver-drop", dropKey: drop.key, dropOutcome: outcome, status: jobStatus });
    res.json({ message: outcome === "delivered" ? `${drop.label} ${done}.` : `${drop.label} recorded as not ${done}.`, jobStatus, remainingDrops: remaining });
  } catch (err) {
    res.status(500).json({ message: "Drop update error", error: err.message });
  }
}

// Tables are prepared before the transaction starts: CREATE TABLE inside it would commit it halfway.
const ensureSchema = async () => { await ensureDriverOpsSchema(); await ensureDropOutcomeSchema(); await ensureJobGoodsSchema(); };
const action = outcome => transactionalJobAction(db, ensureSchema, emitJobUpdate, (req, res) => closeDrop(req, res, outcome));

// POST /api/drivers/me/jobs/:jobId/drops/:dropKey/pod      { signatureData, photoData, deliveryNotes, occurredAt }
exports.submitDropPod = action("delivered");
// POST /api/drivers/me/jobs/:jobId/drops/:dropKey/failed   { reason, goodsLoaded, occurredAt }
exports.failDrop = action("failed");
