// What happened at each drop of a job: its own proof of delivery, or why it was not delivered.
// drop_key is "drop-1" for the main drop (trips.drop_address) and the job_stops id for every further drop.
// trips.pod_* keeps holding one POD for the whole job, so everything that already reads it is unchanged.
const db = require("../db/connection");
const { fmtUkDateTime } = require("./jobDateTimes");

let schemaReady = null;

function ensureDropOutcomeSchema() {
  schemaReady ||= db.query(
    `CREATE TABLE IF NOT EXISTS job_drop_outcomes (
      id INT AUTO_INCREMENT PRIMARY KEY,
      trip_id INT NOT NULL,
      driver_id INT DEFAULT NULL,
      drop_key VARCHAR(40) NOT NULL,
      outcome ENUM('delivered','failed') NOT NULL,
      signature_data LONGTEXT DEFAULT NULL,
      photo_data LONGTEXT DEFAULT NULL,
      notes TEXT DEFAULT NULL,
      recorded_at DATETIME NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uniq_job_drop_outcome (trip_id, drop_key),
      CONSTRAINT fk_job_drop_outcome_trip FOREIGN KEY (trip_id) REFERENCES trips (id) ON DELETE CASCADE
    ) ENGINE=InnoDB`
  ).catch(error => {
    schemaReady = null;
    throw error;
  });
  return schemaReady;
}

// For the admin job page. Never throws: without rows (or before the table exists) the page looks as it always did.
async function loadDropOutcomes(tripId, points = []) {
  try {
    const [rows] = await db.query(`SELECT * FROM job_drop_outcomes WHERE trip_id=? ORDER BY recorded_at ASC, id ASC`, [tripId]);
    const order = new Map(points.map((point, index) => [String(point.key), index]));
    const labels = new Map(points.map(point => [String(point.key), point.label]));
    return rows
      .map(row => ({
        key: row.drop_key,
        label: labels.get(row.drop_key) || "Removed drop",
        outcome: row.outcome,
        signatureData: row.signature_data || "",
        photoData: row.photo_data || "",
        notes: row.notes || "",
        at: fmtUkDateTime(row.recorded_at)
      }))
      .sort((a, b) => (order.get(a.key) ?? 999) - (order.get(b.key) ?? 999));
  } catch (error) {
    if (error.code !== "ER_NO_SUCH_TABLE") console.error("[Drop outcomes] Skipped:", error.message);
    return [];
  }
}

module.exports = { ensureDropOutcomeSchema, loadDropOutcomes };
