// Columns the shared compliance rules (utils/dispatchCompliance.js) rely on. Safe to run on every start:
// each step only acts when something is missing.
//   - drivers.dvla_check_date / penalty_points: DVLA licence check and endorsements.
//   - drivers.archived_at: an archived driver can never be dispatched.
//   - drivers.license_expiry / medical_expiry may be NULL ("not recorded"), and the old 2099-12-31
//     placeholder is turned back into NULL, so a missing date is treated as blocked instead of "safe".
//   - trips.compliance_override_*: the written override an admin gave for this job, so the driver can
//     still start it later.
//   - trips.planned_charges_gbp / vehicles.fuel_mpg: tolls & charges per job, a truck's own mpg.
const db = require("../db/connection");

const PLACEHOLDER_FROM = "2090-01-01";

async function columnInfo(table, column) {
  const [[row]] = await db.query(
    `SELECT IS_NULLABLE, COLUMN_TYPE FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    [table, column]
  );
  return row || null;
}

async function addColumnIfMissing(table, column, definition) {
  if (!(await columnInfo(table, column))) await db.query(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

let ready = null;

async function run() {
  await addColumnIfMissing("drivers", "dvla_check_date", "DATE DEFAULT NULL");
  await addColumnIfMissing("drivers", "penalty_points", "INT DEFAULT NULL");
  await addColumnIfMissing("drivers", "archived_at", "DATETIME DEFAULT NULL");
  for (const column of ["license_expiry", "medical_expiry"]) {
    const info = await columnInfo("drivers", column);
    if (info && info.IS_NULLABLE === "NO") await db.query(`ALTER TABLE drivers MODIFY ${column} DATE NULL DEFAULT NULL`);
  }
  const cleared = {};
  for (const column of ["license_expiry", "medical_expiry", "cpc_expiry", "tacho_card_expiry"]) {
    if (!(await columnInfo("drivers", column))) continue;
    const [result] = await db.query(`UPDATE drivers SET ${column} = NULL WHERE ${column} >= ?`, [PLACEHOLDER_FROM]);
    if (result.affectedRows) cleared[column] = result.affectedRows;
  }
  await addColumnIfMissing("trips", "compliance_override_reason", "VARCHAR(500) DEFAULT NULL");
  await addColumnIfMissing("trips", "compliance_override_at", "DATETIME DEFAULT NULL");
  // Costing: planned tolls / charges per job and a truck's own fuel economy.
  await addColumnIfMissing("trips", "planned_charges_gbp", "DECIMAL(10,2) DEFAULT NULL");
  await addColumnIfMissing("vehicles", "fuel_mpg", "DECIMAL(5,2) DEFAULT NULL");
  // A job without a driver has no driver status (the column used to default to "accepted").
  if (await columnInfo("trips", "driver_job_status")) {
    await db.query("ALTER TABLE trips ALTER COLUMN driver_job_status SET DEFAULT NULL");
    const [result] = await db.query(
      "UPDATE trips SET driver_job_status = NULL WHERE driver_id IS NULL AND driver_job_status = 'accepted'"
    );
    if (result.affectedRows) cleared.driver_job_status = result.affectedRows;
  }
  await upgradeLegacyDefectReports();
  // What was repaired, by whom, and who signed it off (utils/defectClosure.js).
  if (await columnInfo("defect_reports", "id")) {
    await addColumnIfMissing("defect_reports", "workflow_status", "ENUM('reported','reviewed','booked','fixed','verified') NOT NULL DEFAULT 'reported'");
    await addColumnIfMissing("defect_reports", "repair_notes", "TEXT DEFAULT NULL");
    await addColumnIfMissing("defect_reports", "repaired_by", "VARCHAR(120) DEFAULT NULL");
    await addColumnIfMissing("defect_reports", "verified_by", "VARCHAR(120) DEFAULT NULL");
  }
  // Older databases also have driver_expenses.expense_date (required, no default). The app records the
  // time in expense_at, so every expense a driver submitted failed in strict mode.
  const expenseDate = await columnInfo("driver_expenses", "expense_date");
  if (expenseDate && expenseDate.IS_NULLABLE === "NO") {
    await db.query("ALTER TABLE driver_expenses MODIFY expense_date DATE NULL DEFAULT NULL");
  }
  if (Object.keys(cleared).length) console.log("[Compliance] Placeholder expiry dates cleared:", cleared);
}

// Older databases created defect_reports with driver_id / description required and a status list of
// open / in_repair / resolved. Defects raised by the office, inspections and breakdowns have no driver,
// and booking a repair sets status "in_progress", so those inserts and updates failed in strict mode.
async function upgradeLegacyDefectReports() {
  const driverId = await columnInfo("defect_reports", "driver_id");
  if (!driverId) return;
  if (driverId.IS_NULLABLE === "NO") await db.query("ALTER TABLE defect_reports MODIFY driver_id INT NULL DEFAULT NULL");
  const description = await columnInfo("defect_reports", "description");
  if (description && description.IS_NULLABLE === "NO") await db.query("ALTER TABLE defect_reports MODIFY description TEXT NULL");
  const status = await columnInfo("defect_reports", "status");
  if (status && !status.COLUMN_TYPE.includes("'in_progress'")) {
    await db.query(
      "ALTER TABLE defect_reports MODIFY status ENUM('open','in_progress','in_repair','resolved') NOT NULL DEFAULT 'open'"
    );
    await db.query("UPDATE defect_reports SET status = 'in_progress' WHERE status = 'in_repair'");
  }
}

function ensureComplianceSchema() {
  if (!ready) ready = run().catch((error) => { ready = null; throw error; });
  return ready;
}

module.exports = { ensureComplianceSchema };
