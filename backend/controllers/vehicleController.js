const { dataErrorBody } = require("../middleware/safeErrors");
const { firstMissing } = require("../utils/fieldErrors");
const { manualTrailerStatusBlock, manualVehicleStatusBlock } = require("../utils/assetStatus");
const { LEGAL_DATES, legalDateChangeBlock, legalDateRangeIssue } = require("../utils/complianceDates");
const { closeDefect, inspectionDefectBlock, readRepairDetails } = require("../utils/defectClosure");
const { ensureComplianceSchema } = require("../utils/complianceSchema");
const db = require("../db/connection");
const { dateFieldError, ukDateKey, ukDaysUntil } = require("../utils/maintenanceDates");
const { buildChangeSet, logActivity } = require("../utils/auditLogger");
const { settingNumber } = require("./settingsController");
const { assetBlockers, assetDueDates } = require("../utils/dispatchCompliance");
const { fleetCounts, HOLDS_TODAY_SQL } = require("../utils/fleetCounts");
const { ensureJobGoodsSchema } = require("../utils/jobGoods");
const { canSeeMoney } = require("../utils/workspaceRoles");

const vehicleColumns = [
  ["make", "make VARCHAR(80) DEFAULT NULL"],
  ["model", "model VARCHAR(80) DEFAULT NULL"],
  ["fuel_type", "fuel_type VARCHAR(30) DEFAULT NULL"],
  ["capacity_tonnes", "capacity_tonnes DECIMAL(6,2) DEFAULT NULL"],
  ["year_of_manufacture", "year_of_manufacture INT DEFAULT NULL"],
  ["colour", "colour VARCHAR(40) DEFAULT NULL"],
  ["mot_expiry", "mot_expiry DATE DEFAULT NULL"],
  ["insurance_expiry", "insurance_expiry DATE DEFAULT NULL"],
  ["road_tax_expiry", "road_tax_expiry DATE DEFAULT NULL"],
  ["permit_expiry", "permit_expiry DATE DEFAULT NULL"],
  ["pollution_expiry", "pollution_expiry DATE DEFAULT NULL"],
  ["fitness_expiry", "fitness_expiry DATE DEFAULT NULL"],
  ["odometer_reading", "odometer_reading DECIMAL(12,1) DEFAULT NULL"]
];

let schemaSyncPromise;

// Older databases have vehicle_documents with a fixed document_type list (mot_certificate, ...) and a
// "status" column. The vehicle page saves labels such as "MOT Certificate" into verification_status,
// so bring the table to that shape once, keeping any rows already there.
const LEGACY_DOCUMENT_TYPES = {
  mot_certificate: "MOT Certificate",
  insurance_certificate: "Insurance Certificate",
  road_tax: "Road Tax (VED)",
  operator_licence: "Operator Licence",
  other: "Other"
};

async function upgradeLegacyVehicleDocuments() {
  const [columns] = await db.query(
    `SELECT COLUMN_NAME, DATA_TYPE FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'vehicle_documents'`
  );
  const types = new Map(columns.map(col => [col.COLUMN_NAME, String(col.DATA_TYPE).toLowerCase()]));
  if (types.get("document_type") === "enum") {
    await db.query("ALTER TABLE vehicle_documents MODIFY document_type VARCHAR(80) NOT NULL");
    for (const [legacy, label] of Object.entries(LEGACY_DOCUMENT_TYPES)) {
      await db.query("UPDATE vehicle_documents SET document_type = ? WHERE document_type = ?", [label, legacy]);
    }
  }
  if (!types.has("verification_status")) {
    await db.query(
      "ALTER TABLE vehicle_documents ADD COLUMN verification_status ENUM('valid','expiring','expired','pending') NOT NULL DEFAULT 'pending'"
    );
    if (types.has("status")) {
      await db.query("UPDATE vehicle_documents SET verification_status = status WHERE status IN ('valid','expiring','expired','pending')");
    }
  }
}

async function syncVehicleSchema() {
  const [columns] = await db.query(
    `SELECT COLUMN_NAME
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'vehicles'`
  );
  const existingColumns = new Set(columns.map(col => col.COLUMN_NAME));

  for (const [name, definition] of vehicleColumns) {
    if (!existingColumns.has(name)) {
      await db.query(`ALTER TABLE vehicles ADD COLUMN ${definition}`);
    }
  }

  await db.query(`
    CREATE TABLE IF NOT EXISTS trailers (
      id INT AUTO_INCREMENT PRIMARY KEY,
      trailer_code VARCHAR(40) NOT NULL UNIQUE,
      registration_number VARCHAR(40) NOT NULL UNIQUE,
      trailer_type VARCHAR(80) NOT NULL,
      capacity_tonnes DECIMAL(6,2) DEFAULT NULL,
      status ENUM('available','planned','in_use','maintenance') NOT NULL DEFAULT 'available',
      current_location VARCHAR(160) DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS vehicle_documents (
      id                  INT AUTO_INCREMENT PRIMARY KEY,
      vehicle_id          INT NOT NULL,
      document_type       VARCHAR(80) NOT NULL,
      document_number     VARCHAR(80) DEFAULT NULL,
      expiry_date         DATE NOT NULL,
      verification_status ENUM('valid', 'expiring', 'expired', 'pending') NOT NULL DEFAULT 'pending',
      created_at          TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT fk_vehicle_documents_vehicle FOREIGN KEY (vehicle_id) REFERENCES vehicles (id) ON DELETE CASCADE
    ) ENGINE=InnoDB
  `);
  await upgradeLegacyVehicleDocuments();
  await ensureJobGoodsSchema(); // trailers.pallet_spaces

  await db.query(`
    CREATE TABLE IF NOT EXISTS maintenance_records (
      id             INT AUTO_INCREMENT PRIMARY KEY,
      vehicle_id     INT NOT NULL,
      service_date   DATE NOT NULL,
      service_type   VARCHAR(100) NOT NULL,
      description    TEXT DEFAULT NULL,
      cost_gbp       DECIMAL(10,2) NOT NULL DEFAULT 0,
      mileage        INT DEFAULT NULL,
      next_due_date  DATE DEFAULT NULL,
      garage_name    VARCHAR(120) DEFAULT NULL,
      created_at     TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT fk_maintenance_records_vehicle FOREIGN KEY (vehicle_id) REFERENCES vehicles (id) ON DELETE CASCADE
    ) ENGINE=InnoDB
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS vehicle_inspections (
      id              INT AUTO_INCREMENT PRIMARY KEY,
      vehicle_id      INT NOT NULL,
      inspection_date DATE NOT NULL,
      inspection_type VARCHAR(80) NOT NULL DEFAULT 'Routine',
      inspector_name  VARCHAR(120) DEFAULT NULL,
      result          ENUM('pass', 'advisory', 'fail') NOT NULL DEFAULT 'pass',
      notes           TEXT DEFAULT NULL,
      next_due        DATE DEFAULT NULL,
      created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT fk_vehicle_inspections_vehicle FOREIGN KEY (vehicle_id) REFERENCES vehicles (id) ON DELETE CASCADE
    ) ENGINE=InnoDB
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS defect_reports (
      id          INT AUTO_INCREMENT PRIMARY KEY,
      vehicle_id  INT NOT NULL,
      defect_type VARCHAR(80) NOT NULL,
      description TEXT DEFAULT NULL,
      severity    ENUM('low', 'medium', 'high', 'critical') NOT NULL DEFAULT 'medium',
      reported_by VARCHAR(120) DEFAULT NULL,
      status      ENUM('open', 'in_progress', 'resolved') NOT NULL DEFAULT 'open',
      reported_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      resolved_at DATETIME DEFAULT NULL,
      CONSTRAINT fk_defect_reports_vehicle FOREIGN KEY (vehicle_id) REFERENCES vehicles (id) ON DELETE CASCADE
    ) ENGINE=InnoDB
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS driver_expenses (
      id INT AUTO_INCREMENT PRIMARY KEY,
      driver_id INT NOT NULL,
      trip_id INT DEFAULT NULL,
      expense_type VARCHAR(40) NOT NULL DEFAULT 'fuel',
      amount_gbp DECIMAL(10,2) NOT NULL DEFAULT 0,
      notes VARCHAR(255) DEFAULT NULL,
      receipt_data LONGTEXT DEFAULT NULL,
      expense_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB
  `);
}

exports.ensureVehicleSchema = async (_req, res, next) => {
  try {
    if (!schemaSyncPromise) schemaSyncPromise = syncVehicleSchema();
    await schemaSyncPromise;
    next();
  } catch (err) {
    schemaSyncPromise = null;
    res.status(500).json({ message: "Vehicle schema sync error", error: err.message });
  }
};

function fmtDate(d) {
  if (!d) return "—";
  return new Date(d).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
}
function rawDate(d) {
  if (!d) return "";
  // Stored values are UK wall-clock strings; take the calendar date as written instead of via UTC.
  const match = String(d).match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : new Date(d).toISOString().slice(0, 10);
}
function fmtDateTime(d) {
  if (!d) return "—";
  return new Date(d).toLocaleString("en-GB", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
}
// UK calendar days, so a document expiring tomorrow always shows 1 whatever the time of day.
function daysUntil(dateStr) {
  return ukDaysUntil(dateStr);
}
// Same colours as Maintenance: red once passed, amber within the "Due soon" days of Settings.
function expiryTone(dateStr) {
  const days = daysUntil(dateStr);
  if (days === null) return "neutral";
  if (days < 0) return "danger";
  if (days <= settingNumber("due_soon_days")) return "warning";
  return "success";
}

// The new-vehicle form used to store the MOT date a second time as "additional certificate". After a renewal that
// copy showed as an expired certificate, so a date that is (or was) the truck's MOT date is not a certificate.
const FITNESS_IS_MOT_SQL = `(v.fitness_expiry = v.mot_expiry OR EXISTS (SELECT 1 FROM maintenance_records fm
  WHERE fm.vehicle_id=v.id AND LOWER(fm.service_type)='mot' AND fm.next_due_date=v.fitness_expiry))`;

// Safety inspections are due in a week, not on a day: late only once that week has ended.
function inspectionDue(monday) {
  if (!monday) return { inspectionDue: "—", inspectionDueRaw: "", inspectionDaysLeft: null };
  const end = new Date(`${monday}T12:00:00Z`);
  end.setUTCDate(end.getUTCDate() + 6);
  return { inspectionDue: `Week of ${fmtDate(monday)}`, inspectionDueRaw: monday, inspectionDaysLeft: daysUntil(end.toISOString().slice(0, 10)) };
}

function vehicleComplianceAssessment(vehicle) {
  const datedChecks = [
    ["MOT", vehicle.mot_effective_due, true],
    ["Insurance", vehicle.insurance_effective_due, true],
    ["Road tax", vehicle.road_tax_effective_due, true],
    ["International permit", vehicle.permit_expiry, false],
    ["Reduced pollution certificate", vehicle.pollution_expiry, false],
    ["Additional fitness certificate", vehicle.fitness_expiry, false]
  ];
  const reasons = [];
  let tone = "success";

  for (const [label, date, required] of datedChecks) {
    if (!date) {
      if (required) {
        tone = "danger";
        reasons.push(`${label} record missing`);
      }
      continue;
    }
    const days = daysUntil(date);
    if (days < 0) {
      tone = "danger";
      reasons.push(`${label} expired`);
    } else if (days <= settingNumber("due_soon_days")) {
      if (tone !== "danger") tone = "warning";
      reasons.push(`${label} due within ${settingNumber("due_soon_days")} days`);
    }
  }

  const criticalDefects = Number(vehicle.critical_defects || 0);
  const openDefects = Number(vehicle.open_defects || 0);
  if (criticalDefects > 0) {
    tone = "danger";
    reasons.push(`${criticalDefects} high/critical defect${criticalDefects === 1 ? "" : "s"}`);
  } else if (openDefects > 0) {
    if (tone === "success") tone = "warning";
    reasons.push(`${openDefects} open defect${openDefects === 1 ? "" : "s"}`);
  }

  const hasExpired = reasons.some((reason) => reason.endsWith("expired"));
  const hasMissing = reasons.some((reason) => reason.endsWith("missing"));
  const status = tone === "danger"
    ? hasExpired || criticalDefects > 0 ? "Not road-legal" : hasMissing ? "Record missing" : "Action now"
    : tone === "warning" ? "Review due" : "Clear";
  return { tone, status, reasons };
}

function splitVehicleModelName(modelName = "") {
  const [make = "", ...modelParts] = String(modelName || "").trim().split(/\s+/);
  return { make, model: modelParts.join(" ") };
}

// A truck saved without make and model has its type as the name ("Tipper"): that is not a make.
function namedParts(row) {
  return row.model_name === row.truck_type ? {} : splitVehicleModelName(row.model_name);
}

function vehicleMake(row) {
  return row.make || namedParts(row).make || "—";
}

function vehicleModel(row) {
  return row.model || namedParts(row).model || "—";
}

// "MERCEDES" + "MERCEDES ACTROS" stays "MERCEDES ACTROS": the make is not repeated when the model already starts with it.
function combinedModelName(make, model, modelName) {
  if (modelName) return String(modelName).trim();
  const makeText = String(make || "").trim();
  const modelText = String(model || "").trim();
  if (makeText && modelText.toUpperCase().startsWith(makeText.toUpperCase())) return modelText;
  return [makeText, modelText].filter(Boolean).join(" ");
}

// Inspecting less often needs the operator licence evidence, which only Compliance controls records.
function inspectionWeeksBlock(existing, weeks) {
  if (weeks === undefined || weeks === null || weeks === "") return null;
  if (Number(weeks) <= Number(existing.inspection_frequency_weeks || 6)) return null;
  return {
    field: "inspection_frequency_weeks",
    message: "To inspect less often, change the frequency in Maintenance → DVSA Compliance → Controls, with the operator licence reference and the reason."
  };
}

// Dates and weeks typed on the truck are carried to its maintenance records, so the planner agrees at once and a
// later Refresh or restart does not put the old values back.
async function keepMaintenanceInStep(existing, typed) {
  const maintenance = require("./maintenanceController");
  const changed = (column) => typed[column] && String(typed[column]).slice(0, 10) !== rawDate(existing[column]);
  if (changed("road_tax_expiry")) await maintenance.applyRoadTaxCorrection(existing.id, typed.road_tax_expiry);
  if (changed("mot_expiry")) await maintenance.applyCertificateCorrection(existing.id, "MOT", typed.mot_expiry);
  if (changed("insurance_expiry")) await maintenance.applyCertificateCorrection(existing.id, "Insurance", typed.insurance_expiry);
  if (typed.inspection_frequency_weeks && Number(typed.inspection_frequency_weeks) !== Number(existing.inspection_frequency_weeks || 6)) {
    await maintenance.refreshAssetCompliance("vehicle", existing.id);
  }
}

// UK plates are stored without spaces in upper case, so "mx22 kht" and "MX22KHT" are the same vehicle.
// Number fields a person types: reject impossible values with a clear message instead of letting the
// database refuse them (which used to come back as a bare "Vehicle create error" 500).
const NUMBER_LIMITS = {
  capacity_tonnes: { label: "Capacity", unit: "tonnes", min: 0, max: 100 },
  pallet_spaces: { label: "Pallet spaces", unit: "pallets", min: 1, max: 60, integer: true },
  year_of_manufacture: { label: "Year of manufacture", min: 1950, get max() { return new Date().getFullYear() + 1; }, integer: true },
  odometer_reading: { label: "Odometer", unit: "km", min: 0, max: 5000000 },
  inspection_frequency_weeks: { label: "Inspection frequency", unit: "weeks", min: 1, max: 52, integer: true },
  fuel_mpg: { label: "Fuel economy", unit: "mpg", min: 0.1, max: 60 }
};

// { field, message } for the first number outside its limits, so the form can point at that box.
function numberFieldIssue(values) {
  for (const [column, rule] of Object.entries(NUMBER_LIMITS)) {
    const raw = values[column];
    if (raw === undefined || raw === null || raw === "") continue;
    const value = Number(raw);
    const range = `from ${rule.min} to ${rule.max}${rule.unit ? ` ${rule.unit}` : ""}`;
    if (!Number.isFinite(value) || value < rule.min || value > rule.max || (rule.integer && !Number.isInteger(value))) {
      return { field: column, message: `${rule.label} must be ${rule.integer ? "a whole number " : ""}${range}. You entered "${raw}".` };
    }
  }
  return null;
}

// Dates that no other rule checks. A year like 0002 or 9999 is a slip of the keyboard.
const PLAIN_DATES = {
  permit_expiry: "Permit expiry", pollution_expiry: "Pollution certificate expiry",
  fitness_expiry: "Additional certificate expiry", next_service_due: "Service due date"
};
const farDay = years => { const today = ukDateKey(); return `${Number(today.slice(0, 4)) + years}${today.slice(4)}`; };
function dateYearIssue(field, label, value, options) {
  if (!value) return null;
  const invalid = dateFieldError(value, label, options);
  if (invalid) return { field, message: invalid };
  if (value < "2000-01-01" || value > farDay(20)) return { field, message: `${label} ${value} does not look right. Check the year.` };
  return null;
}
function plainDateIssue(values, existing = {}) {
  for (const [column, label] of Object.entries(PLAIN_DATES)) {
    if (!values[column] || values[column] === rawDate(existing[column])) continue;
    const issue = dateYearIssue(column, label, values[column]);
    if (issue) return issue;
  }
  return null;
}

function numberFieldError(values) {
  return numberFieldIssue(values)?.message || null;
}

// Which unique column a duplicate-entry error hit, e.g. "registration_number".
function duplicateColumn(err) {
  const match = /for key '(?:\w+\.)?(\w+)'/.exec(String(err?.sqlMessage || err?.message || ""));
  return match ? match[1] : "";
}

function trailerDuplicate(err, body = {}) {
  if (duplicateColumn(err) === "trailer_code") {
    const code = body.trailer_code || body.trailerCode;
    return { field: "trailer_code", message: `${code ? `Trailer code ${code}` : "That trailer code"} is already used by another trailer. Choose a different code, or leave it blank to make one automatically.` };
  }
  const reg = normalizeRegistration(body.registration_number ?? body.registrationNumber);
  return { field: "registration_number", message: `${reg ? `A trailer with registration ${reg}` : "A trailer with that registration"} is already in AstraFleet.` };
}

function vehicleDuplicate(err, registration, fleetCode) {
  if (duplicateColumn(err) === "fleet_code") {
    const code = fleetCode ? `Fleet code ${fleetCode}` : "That fleet code";
    return { field: "fleet_code", message: `${code} is already used by another vehicle. Choose a different code, or leave it blank to make one automatically.` };
  }
  const reg = registration ? `A vehicle with registration ${registration}` : "A vehicle with that registration";
  return { field: "registration_number", message: `${reg} is already in AstraFleet. Search the vehicles list instead of adding it again.` };
}

// A value the database cannot store is the user's input, not a server fault.
function inputErrorStatus(err) {
  return ["ER_WARN_DATA_OUT_OF_RANGE", "ER_DATA_TOO_LONG", "ER_TRUNCATED_WRONG_VALUE", "ER_TRUNCATED_WRONG_VALUE_FOR_FIELD", "WARN_DATA_TRUNCATED"].includes(err?.code);
}

// A plate is letters and numbers only (UK "AB12 CDE", or an EU truck's plate). Symbols such as "<" or "-"
// came from test entries ("QA-TEST<X>") and break searching and DVLA checks. Returns a message or null.
function registrationError(raw, label = "Registration") {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  const compact = text.toUpperCase().replace(/\s+/g, "");
  if (!/^[A-Z0-9]+$/.test(compact)) return `${label} can only contain letters and numbers, e.g. AB12 CDE. "${text}" has other characters.`;
  if (compact.length < 2 || compact.length > 10) return `${label} must be 2 to 10 letters and numbers, e.g. AB12 CDE. "${text}" has ${compact.length}.`;
  if (!/\d/.test(compact)) return `${label} must contain at least one number, e.g. AB12 CDE.`;
  return null;
}

function normalizeRegistration(value) {
  return String(value || "").toUpperCase().replace(/\s+/g, "").trim();
}

// Records that would be lost or left without a registration if the asset were deleted. Inspection and
// maintenance records must be kept (DVSA: at least 15 months), so any of these blocks the delete.
// Each check is [table, column, optional extra condition].
async function assetHistoryCounts(checks, id) {
  const counts = {};
  for (const [table, column, extra] of checks) {
    try {
      const [[row]] = await db.query(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?${extra ? ` AND ${extra}` : ""}`, [id]);
      if (Number(row.n) > 0) counts[table] = Number(row.n);
    } catch (error) {
      if (!["ER_NO_SUCH_TABLE", "ER_BAD_FIELD_ERROR"].includes(error.code)) throw error;
    }
  }
  return counts;
}

const COMPLIANCE_HISTORY = (assetType) => [
  ["compliance_inspections", "asset_id", `asset_type='${assetType}'`],
  ["compliance_mot_tests", "asset_id", `asset_type='${assetType}'`],
  ["compliance_daily_checks", "asset_id", `asset_type='${assetType}'`]
];
const VEHICLE_HISTORY = [
  ["maintenance_records", "vehicle_id"], ["maintenance_jobs", "vehicle_id"], ["vehicle_inspections", "vehicle_id"],
  ["defect_reports", "vehicle_id"], ["vehicle_documents", "vehicle_id"],
  // The system used to add six placeholder tyres ("Fleet standard") to every truck; only real tyre records count.
  ["vehicle_tyres", "vehicle_id", "COALESCE(tyre_brand,'') <> 'Fleet standard'"],
  ...COMPLIANCE_HISTORY("vehicle")
];
const TRAILER_HISTORY = [
  ["trailer_inspections", "trailer_id"], ["trailer_maintenance_records", "trailer_id"],
  ["maintenance_jobs", "trailer_id"], ["defect_reports", "trailer_id"],
  ...COMPLIANCE_HISTORY("trailer")
];
const TRAILER_STATUSES = ["available", "planned", "in_use", "maintenance"];

function nextFleetCode(registrationNumber) {
  const suffix = String(registrationNumber || Date.now()).replace(/[^A-Z0-9]/gi, "").slice(-6).toUpperCase();
  return `TRK-${suffix || Date.now().toString().slice(-5)}`;
}

// Two plates can share their last six characters: the second truck gets "-2".
async function freeFleetCode(registration) {
  const code = nextFleetCode(registration);
  for (let n = 1; ; n += 1) {
    const next = n === 1 ? code : `${code}-${n}`;
    if (!(await fleetCodeTaken(next))) return next;
  }
}

async function fleetCodeTaken(code, ownId = 0) {
  const [[row]] = await db.query("SELECT id FROM vehicles WHERE fleet_code=? AND id<>? LIMIT 1", [code, ownId]);
  return Boolean(row);
}

function nextTrolleyCode(registrationNumber) {
  const suffix = String(registrationNumber || Date.now()).replace(/[^A-Z0-9]/gi, "").slice(-6).toUpperCase();
  return `TLY-${suffix || Date.now().toString().slice(-5)}`;
}

// GET /api/vehicles
exports.listVehicles = async (req, res) => {
  try {
    const [[counts]] = await db.query(
      `SELECT COUNT(*) as total,
        COALESCE(SUM(status='available'), 0)   as available,
        COALESCE(SUM(status='in_transit'), 0)  as in_transit,
        COALESCE(SUM(status='maintenance'), 0) as maintenance,
        COALESCE(SUM(status='planned'), 0)     as planned,
        COALESCE(SUM(status='stopped'), 0)     as stopped,
        COALESCE(SUM(
          mot_expiry < CURDATE()
          OR insurance_expiry < CURDATE()
          OR road_tax_expiry < CURDATE()
          OR permit_expiry < CURDATE()
          OR pollution_expiry < CURDATE()
          OR fitness_expiry < CURDATE()
          OR next_service_due < CURDATE()
        ), 0) as expired_items,
        COALESCE(SUM(
          mot_expiry BETWEEN CURDATE() AND DATE_ADD(CURDATE(), INTERVAL ? DAY)
          OR insurance_expiry BETWEEN CURDATE() AND DATE_ADD(CURDATE(), INTERVAL ? DAY)
          OR road_tax_expiry BETWEEN CURDATE() AND DATE_ADD(CURDATE(), INTERVAL ? DAY)
          OR permit_expiry BETWEEN CURDATE() AND DATE_ADD(CURDATE(), INTERVAL ? DAY)
          OR pollution_expiry BETWEEN CURDATE() AND DATE_ADD(CURDATE(), INTERVAL ? DAY)
          OR fitness_expiry BETWEEN CURDATE() AND DATE_ADD(CURDATE(), INTERVAL ? DAY)
          OR next_service_due BETWEEN CURDATE() AND DATE_ADD(CURDATE(), INTERVAL ? DAY)
        ), 0) as expiring_items
       FROM vehicles`,
      Array(7).fill(settingNumber("due_soon_days"))
    );

    const [rows] = await db.query(
      `SELECT v.*, IF(${FITNESS_IS_MOT_SQL}, NULL, v.fitness_expiry) AS fitness_expiry,
              COALESCE(trip.total_trips, 0) AS total_trips,
              COALESCE(trip.open_trips, 0) AS open_trips,
              EXISTS (SELECT 1 FROM trips t WHERE t.vehicle_id = v.id AND t.deleted_at IS NULL AND ${HOLDS_TODAY_SQL}) AS on_job_today,
              EXISTS (SELECT 1 FROM trips t WHERE t.vehicle_id = v.id AND t.deleted_at IS NULL AND t.dispatch_status IN ('loading','active')) AS on_road_now,
              COALESCE(def.open_defects, 0) AS open_defects,
              COALESCE(def.critical_defects, 0) AS critical_defects,
              maint.mot_last_done,
              maint.insurance_last_done,
              maint.road_tax_last_done,
              maint.service_last_done,
              COALESCE(maint.mot_next_due, v.mot_expiry) AS mot_effective_due,
              COALESCE(maint.insurance_next_due, v.insurance_expiry) AS insurance_effective_due,
              COALESCE(maint.road_tax_next_due, v.road_tax_expiry) AS road_tax_effective_due,
              COALESCE(
                (SELECT MIN(fs.due_date) FROM maintenance_jobs fs WHERE fs.vehicle_id=v.id AND fs.service_type='Full Service'
                  AND fs.status IN ('planned','booked','in_progress')),
                maint.service_next_due, v.next_service_due) AS service_effective_due,
              trip.last_trip_at
       FROM vehicles v
       LEFT JOIN (
          SELECT vehicle_id,
                 COUNT(*) AS total_trips,
                 SUM(dispatch_status IN ('planned','loading','active')) AS open_trips,
                 MAX(created_at) AS last_trip_at
          FROM trips
          WHERE vehicle_id IS NOT NULL AND deleted_at IS NULL
          GROUP BY vehicle_id
       ) trip ON trip.vehicle_id = v.id
       LEFT JOIN (
          SELECT vehicle_id,
                 COUNT(*) AS open_defects,
                 SUM(severity IN ('critical','high')) AS critical_defects
          FROM defect_reports
          WHERE status != 'resolved'
          GROUP BY vehicle_id
       ) def ON def.vehicle_id = v.id
       LEFT JOIN (
          SELECT vehicle_id,
                 MAX(CASE WHEN LOWER(service_type)='mot' THEN service_date END) AS mot_last_done,
                 MAX(CASE WHEN LOWER(service_type)='mot' THEN next_due_date END) AS mot_next_due,
                 MAX(CASE WHEN LOWER(service_type)='insurance' THEN service_date END) AS insurance_last_done,
                 MAX(CASE WHEN LOWER(service_type)='insurance' THEN next_due_date END) AS insurance_next_due,
                 MAX(CASE WHEN LOWER(service_type) IN ('road tax','road_tax') THEN service_date END) AS road_tax_last_done,
                 MAX(CASE WHEN LOWER(service_type) IN ('road tax','road_tax') THEN next_due_date END) AS road_tax_next_due,
                 MAX(CASE WHEN LOWER(service_type) IN ('full service','service','routine service') THEN service_date END) AS service_last_done,
                 MAX(CASE WHEN LOWER(service_type) IN ('full service','service','routine service') THEN next_due_date END) AS service_next_due
          FROM maintenance_records
          GROUP BY vehicle_id
       ) maint ON maint.vehicle_id = v.id
       ORDER BY v.created_at DESC`
    );

    const statusTone = {
      available: "success", planned: "neutral",
      in_transit: "warning", maintenance: "danger", stopped: "danger"
    };

    const [trailerRows] = await db.query(
      `SELECT tr.*,
              (SELECT COUNT(*) FROM trips t WHERE t.trailer_id = tr.id AND t.deleted_at IS NULL) AS total_trips,
              (SELECT t.trip_code FROM trips t WHERE t.trailer_id = tr.id AND t.deleted_at IS NULL
                 AND t.dispatch_status IN ('planned','loading','active')
                 ORDER BY t.dispatch_status IN ('loading','active') DESC, t.planned_departure ASC LIMIT 1) AS current_job
       FROM trailers tr ORDER BY tr.created_at DESC`
    );
    // "Can it go out?" comes from the shared dispatch rules (utils/dispatchCompliance.js), so this page,
    // Dispatch, Maintenance and Overview always agree. The local assessment only adds "due soon" warnings.
    const blockersById = await assetBlockers(db, "vehicle", rows.map(v => v.id));
    const dueById = await assetDueDates(db, "vehicle", rows.map(v => v.id));
    const trailerBlockers = await assetBlockers(db, "trailer", trailerRows.map(t => t.id));
    const trailerDue = await assetDueDates(db, "trailer", trailerRows.map(t => t.id));
    const complianceOf = (v) => {
      const local = vehicleComplianceAssessment(v);
      const blockers = blockersById.get(Number(v.id))?.all || [];
      if (!blockers.length) {
        // Not blocked by the dispatch rules: never show red here.
        return local.tone === "danger" ? { tone: "warning", status: "Review due", reasons: local.reasons } : local;
      }
      const extra = local.reasons.filter(reason => !reason.endsWith("expired") && !reason.endsWith("missing"));
      return { tone: "danger", status: "Not road-legal", reasons: [...blockers, ...extra], blockers };
    };
    const complianceAssessments = rows.map(complianceOf);
    const blockedVehicles = complianceAssessments.filter((assessment) => assessment.tone === "danger").length;
    const reviewVehicles = complianceAssessments.filter((assessment) => assessment.tone === "warning").length;
    // Same numbers as Overview and Live tracking (utils/fleetCounts.js).
    const fleet = await fleetCounts(db);
    const readyVehicles = fleet.free;

    res.json({
      // The page colours dates with the same "Due soon" days as the server.
      dueSoonDays: settingNumber("due_soon_days"),
      stats: [
        { label: "Total vehicles", value: counts.total, description: "All fleet assets.", change: "Live from database", tone: "neutral" },
        { label: "Available", value: readyVehicles, description: "Free today and road-legal. Available + On a job + Not road-legal + Off road = Total.", change: "Fleet ready", tone: "success" },
        { label: "On a job", value: fleet.onJob, description: "Booked today, loading or on the road.", change: "Live fleet", tone: "warning" },
        { label: "Not road-legal", value: fleet.notLegal, description: "Not on a job, but fails a legal check (MOT, insurance, road tax, PMI, serious defect).", change: "Fix records", tone: fleet.notLegal ? "danger" : "success" },
        { label: "Off road (VOR)", value: fleet.offRoad, description: "In the workshop or stopped.", change: "Workshop queue", tone: "danger" }
      ],
      fleetHealth: [
        { label: "Blocked compliance", value: blockedVehicles, description: "Expired, missing core records, or critical defects.", change: "Not road-legal", tone: blockedVehicles ? "danger" : "success" },
        { label: "Compliance review", value: reviewVehicles, description: `Due within ${settingNumber("due_soon_days")} days or open defects.`, change: "Renewal queue", tone: reviewVehicles ? "warning" : "success" },
        { label: "Open defects", value: rows.reduce((sum, v) => sum + Number(v.open_defects || 0), 0), description: "Unresolved defect reports.", change: "Workshop", tone: rows.some(v => Number(v.open_defects || 0) > 0) ? "danger" : "success" },
        { label: "Open trips", value: rows.reduce((sum, v) => sum + Number(v.open_trips || 0), 0), description: "Planned, loading, or active trips.", change: "Dispatch", tone: "neutral" }
      ],
      trailers: trailerRows.map(t => ({
        id: t.id,
        trailerCode: t.trailer_code,
        registrationNumber: t.registration_number,
        trailerType: t.trailer_type,
        capacityTonnes: t.capacity_tonnes || "—",
        palletSpaces: t.pallet_spaces || "—",
        status: t.status,
        currentLocation: t.current_location || "—",
        totalTrips: Number(t.total_trips || 0),
        currentJob: t.current_job || null,
        dispatchBlockers: trailerBlockers.get(Number(t.id))?.all || [],
        motExpiry: fmtDate(trailerDue.get(Number(t.id))?.mot),
        motDaysLeft: daysUntil(trailerDue.get(Number(t.id))?.mot),
        ...inspectionDue(trailerDue.get(Number(t.id))?.inspection),
        since: fmtDate(t.created_at)
      })),
      vehicles: rows.map((v, index) => {
        const compliance = complianceAssessments[index];
        return {
        id: v.id,
        registrationNumber: v.registration_number,
        fleetCode: v.fleet_code,
        make: vehicleMake(v),
        model: vehicleModel(v),
        modelName: v.model_name,
        truckType: v.truck_type,
        status: v.status,
        statusTone: statusTone[v.status] || "neutral",
        // Status says "available" but the truck may not legally go out: the page shows this instead.
        roadLegal: compliance.tone !== "danger" && !["maintenance", "stopped"].includes(v.status),
        dispatchBlockers: compliance.blockers || [],
        fuelType: v.fuel_type || "—",
        fuelMpg: v.fuel_mpg != null ? Number(v.fuel_mpg) : null,
        capacityTonnes: v.capacity_tonnes || "—",
        yearOfManufacture: v.year_of_manufacture || "—",
        colour: v.colour || "—",
        currentLocation: v.current_location || "—",
        motExpiry: fmtDate(v.mot_effective_due),
        motExpiryRaw: rawDate(v.mot_effective_due),
        motDaysLeft: daysUntil(v.mot_effective_due),
        motExpiryTone: expiryTone(v.mot_effective_due),
        motLastDone: fmtDate(v.mot_last_done),
        motLastDoneRaw: rawDate(v.mot_last_done),
        insuranceExpiry: fmtDate(v.insurance_effective_due),
        insuranceExpiryRaw: rawDate(v.insurance_effective_due),
        insuranceDaysLeft: daysUntil(v.insurance_effective_due),
        insuranceExpiryTone: expiryTone(v.insurance_effective_due),
        insuranceLastDone: fmtDate(v.insurance_last_done),
        insuranceLastDoneRaw: rawDate(v.insurance_last_done),
        roadTaxExpiry: fmtDate(v.road_tax_effective_due),
        roadTaxExpiryRaw: rawDate(v.road_tax_effective_due),
        roadTaxDaysLeft: daysUntil(v.road_tax_effective_due),
        roadTaxExpiryTone: expiryTone(v.road_tax_effective_due),
        roadTaxLastDone: fmtDate(v.road_tax_last_done),
        roadTaxLastDoneRaw: rawDate(v.road_tax_last_done),
        permitExpiry: fmtDate(v.permit_expiry),
        permitExpiryRaw: rawDate(v.permit_expiry),
        permitExpiryTone: expiryTone(v.permit_expiry),
        pollutionExpiry: fmtDate(v.pollution_expiry),
        pollutionExpiryRaw: rawDate(v.pollution_expiry),
        pollutionDaysLeft: daysUntil(v.pollution_expiry),
        pollutionExpiryTone: expiryTone(v.pollution_expiry),
        fitnessExpiry: fmtDate(v.fitness_expiry),
        fitnessExpiryRaw: rawDate(v.fitness_expiry),
        fitnessDaysLeft: daysUntil(v.fitness_expiry),
        fitnessExpiryTone: expiryTone(v.fitness_expiry),
        permitDaysLeft: daysUntil(v.permit_expiry),
        odometerReading: v.odometer_reading ? `${Math.round(Number(v.odometer_reading) / 1.609344).toLocaleString("en-GB")} miles` : "—",
        odometerReadingRaw: v.odometer_reading ?? "",
        nextServiceDue: fmtDate(v.service_effective_due),
        nextServiceDueRaw: rawDate(v.service_effective_due),
        nextServiceDaysLeft: daysUntil(v.service_effective_due),
        nextServiceTone: expiryTone(v.service_effective_due),
        lastServiceDone: fmtDate(v.service_last_done),
        ...inspectionDue(dueById.get(Number(v.id))?.inspection),
        totalTrips: Number(v.total_trips || 0),
        openTrips: Number(v.open_trips || 0),
        // Same rule as the Overview fleet counts (utils/fleetCounts.js): a job today, not an old stuck one.
        onJobToday: Boolean(Number(v.on_job_today)),
        onRoadNow: Boolean(Number(v.on_road_now)),
        openDefects: Number(v.open_defects || 0),
        criticalDefects: Number(v.critical_defects || 0),
        lastActivity: fmtDate(v.last_trip_at || v.created_at),
        complianceRisk: compliance.tone !== "success",
        complianceTone: compliance.tone,
        complianceStatus: compliance.status,
        complianceReasons: compliance.reasons,
        since: fmtDate(v.created_at)
      }})
    });
  } catch (err) {
    res.status(500).json({ message: "Vehicle list error", error: err.message });
  }
};

// GET /api/vehicles/:id
exports.getVehicleById = async (req, res) => {
  try {
    const { id } = req.params;
    const [[v]] = await db.query(`SELECT v.*, IF(${FITNESS_IS_MOT_SQL}, NULL, v.fitness_expiry) AS fitness_expiry FROM vehicles v WHERE v.id = ?`, [id]);
    if (!v) return res.status(404).json({ message: "Vehicle not found." });

    const [docs] = await db.query(
      `SELECT * FROM vehicle_documents WHERE vehicle_id = ? ORDER BY expiry_date ASC`, [id]
    );
    const [maintenance] = await db.query(
      `SELECT * FROM maintenance_records WHERE vehicle_id = ? ORDER BY service_date DESC LIMIT 20`, [id]
    );
    const [inspections] = await db.query(
      `SELECT * FROM vehicle_inspections WHERE vehicle_id = ? ORDER BY inspection_date DESC LIMIT 20`, [id]
    );
    const [defects] = await db.query(
      `SELECT * FROM defect_reports WHERE vehicle_id = ? ORDER BY reported_at DESC LIMIT 20`, [id]
    );
    const [trips] = await db.query(
      `SELECT t.id, t.trip_code, t.dispatch_status, t.planned_departure, t.freight_amount_gbp,
              r.origin_hub, r.destination_hub, d.full_name AS driver_name
       FROM trips t
       LEFT JOIN routes  r ON t.route_id  = r.id
       LEFT JOIN drivers d ON t.driver_id = d.id
       WHERE t.vehicle_id = ? AND t.deleted_at IS NULL
       ORDER BY t.created_at DESC LIMIT 20`, [id]
    );
    const [fuelHistory] = await db.query(
      `SELECT e.id, e.amount_gbp, e.notes, e.expense_at, d.full_name, t.trip_code
       FROM driver_expenses e
       LEFT JOIN trips t ON t.id = e.trip_id
       LEFT JOIN drivers d ON d.id = e.driver_id
       WHERE t.vehicle_id = ? AND t.deleted_at IS NULL AND e.expense_type = 'fuel'
       ORDER BY e.expense_at DESC LIMIT 20`,
      [id]
    );

    const statusTone       = { available: "success", planned: "neutral", in_transit: "warning", maintenance: "danger", stopped: "danger" };
    const verifyTone       = { valid: "success", expiring: "warning", expired: "danger", pending: "neutral" };
    const dispatchTone     = { active: "success", loading: "warning", blocked: "danger", planned: "neutral", completed: "neutral" };
    const severityTone     = { low: "neutral", medium: "warning", high: "danger", critical: "danger" };
    const defectStatusTone = { open: "danger", in_progress: "warning", resolved: "success" };
    const resultTone       = { pass: "success", advisory: "warning", fail: "danger" };

    // Same rules as the Vehicles list and dispatch: missing or expired MOT / insurance / road tax, overdue
    // inspection, serious defect or VOR = red. Amber only for a real date that is coming up; a date
    // that was never entered is not "expiring soon".
    const dispatchBlockers = (await assetBlockers(db, "vehicle", [v.id])).get(Number(v.id))?.all || [];
    const due = (await assetDueDates(db, "vehicle", [v.id])).get(Number(v.id)) || {};
    const money = canSeeMoney(req.sessionUser);
    // Repair costs are also needed by the people who run Maintenance, which shows them.
    const repairMoney = money || (req.sessionUser?.accessModules || []).includes("maintenance");
    const datedTones = [due.mot, due.insurance, due.roadTax, v.permit_expiry, v.pollution_expiry, v.fitness_expiry]
      .filter(Boolean)
      .map(expiryTone);
    const complianceTone = dispatchBlockers.length
      ? "danger"
      : datedTones.includes("danger") || datedTones.includes("warning") ? "warning" : "success";
    const [lastDone] = await db.query(
      `SELECT LOWER(service_type) AS type, MAX(service_date) AS service_date FROM maintenance_records
       WHERE vehicle_id=? AND LOWER(service_type) IN ('mot','insurance','road tax','road_tax') GROUP BY LOWER(service_type)`, [id]
    );
    // The same dates as the Vehicles list and the dispatch check.
    const complianceRecord = (types, nextDue) => {
      const record = lastDone.find(item => types.includes(item.type));
      return {
        expiry: fmtDate(nextDue),
        raw: rawDate(nextDue),
        tone: expiryTone(nextDue),
        daysLeft: daysUntil(nextDue),
        lastDone: fmtDate(record?.service_date),
        lastDoneRaw: rawDate(record?.service_date),
        source: record ? "Maintenance history" : "Vehicle record"
      };
    };

    res.json({
      dispatchBlockers,
      id: v.id,
      registrationNumber: v.registration_number,
      fleetCode: v.fleet_code,
      make: vehicleMake(v),
      model: vehicleModel(v),
      modelName: v.model_name,
      truckType: v.truck_type,
      companyName: v.company_name || "",
      inspectionFrequencyWeeks: v.inspection_frequency_weeks || 6,
      status: v.status,
      statusTone: statusTone[v.status] || "neutral",
      fuelType: v.fuel_type,
      capacityTonnes: v.capacity_tonnes,
      yearOfManufacture: v.year_of_manufacture,
      colour: v.colour,
      odometerReading: v.odometer_reading,
      currentLocation: v.current_location,
      nextServiceDue: fmtDate(v.next_service_due),
      nextServiceDueRaw: rawDate(v.next_service_due),
      nextServiceTone: expiryTone(v.next_service_due),
      fuelMpg: v.fuel_mpg != null ? Number(v.fuel_mpg) : null,
      since: fmtDate(v.created_at),
      complianceTone,

      mot: complianceRecord(["mot"], due.mot),
      insurance: complianceRecord(["insurance"], due.insurance),
      roadTax: complianceRecord(["road tax", "road_tax"], due.roadTax),
      safetyInspection: inspectionDue(due.inspection),
      showMoney: money,
      showRepairCost: repairMoney,
      permit:    { expiry: fmtDate(v.permit_expiry),    raw: rawDate(v.permit_expiry),    tone: expiryTone(v.permit_expiry),    daysLeft: daysUntil(v.permit_expiry) },
      pollution: { expiry: fmtDate(v.pollution_expiry), raw: rawDate(v.pollution_expiry), tone: expiryTone(v.pollution_expiry), daysLeft: daysUntil(v.pollution_expiry) },
      fitness:   { expiry: fmtDate(v.fitness_expiry),   raw: rawDate(v.fitness_expiry),   tone: expiryTone(v.fitness_expiry),   daysLeft: daysUntil(v.fitness_expiry) },

      documents: docs.map(doc => ({
        id: doc.id,
        type: doc.document_type,
        number: doc.document_number,
        expiry: fmtDate(doc.expiry_date),
        expiryRaw: rawDate(doc.expiry_date),
        expiryTone: expiryTone(doc.expiry_date),
        daysLeft: daysUntil(doc.expiry_date),
        status: doc.verification_status,
        statusTone: verifyTone[doc.verification_status] || "neutral"
      })),

      maintenance: maintenance.map(m => ({
        id: m.id,
        serviceDate: fmtDate(m.service_date),
        serviceType: m.service_type,
        description: m.description || "—",
        costGbp: repairMoney && Number(m.cost_gbp) ? `£${Number(m.cost_gbp).toLocaleString("en-GB", { minimumFractionDigits: 2 })}` : "—",
        mileage: m.mileage ? `${Math.round(Number(m.mileage) / 1.609344).toLocaleString("en-GB")} miles` : "—",
        nextDue: fmtDate(m.next_due_date),
        garageName: m.garage_name || "—"
      })),

      inspections: inspections.map(i => ({
        id: i.id,
        inspectionDate: fmtDate(i.inspection_date),
        inspectionType: i.inspection_type,
        inspectorName: i.inspector_name || "—",
        result: i.result,
        resultTone: resultTone[i.result] || "neutral",
        notes: i.notes || "—",
        nextDue: fmtDate(i.next_due)
      })),

      defects: defects.map(d => ({
        id: d.id,
        defectType: d.defect_type,
        description: d.description || "—",
        severity: d.severity,
        severityTone: severityTone[d.severity] || "neutral",
        status: d.status,
        statusTone: defectStatusTone[d.status] || "neutral",
        reportedBy: d.reported_by || "—",
        reportedAt: fmtDateTime(d.reported_at),
        resolvedAt: d.resolved_at ? fmtDateTime(d.resolved_at) : null,
        repairNotes: d.repair_notes || null,
        repairedBy: d.repaired_by || null,
        verifiedBy: d.verified_by || null
      })),

      trips: trips.map(t => ({
        id: t.id,
        code: t.trip_code,
        lane: t.origin_hub && t.destination_hub ? `${t.origin_hub} → ${t.destination_hub}` : "Custom route",
        driver: t.driver_name || "—",
        departure: fmtDate(t.planned_departure),
        status: t.dispatch_status,
        statusTone: dispatchTone[t.dispatch_status] || "neutral",
        freight: money && t.freight_amount_gbp ? `£${Number(t.freight_amount_gbp).toLocaleString("en-GB", { minimumFractionDigits: 2 })}` : "—"
      })),

      fuelHistory: fuelHistory.map(f => ({
        id: f.id,
        tripCode: f.trip_code || "—",
        driver: f.full_name || "—",
        amount: money && f.amount_gbp ? `£${Number(f.amount_gbp).toLocaleString("en-GB", { minimumFractionDigits: 2 })}` : "—",
        notes: f.notes || "—",
        at: fmtDateTime(f.expense_at)
      }))
    });
  } catch (err) {
    res.status(500).json({ message: "Vehicle detail error", error: err.message });
  }
};

// POST /api/vehicles
exports.createVehicle = async (req, res) => {
  try {
    const {
      registration_number, fleet_code, make, model, model_name, truck_type, status,
      fuel_type, capacity_tonnes, year_of_manufacture, colour,
      mot_expiry, insurance_expiry, road_tax_expiry, permit_expiry, pollution_expiry, fitness_expiry,
      odometer_reading, next_service_due, company_name, inspection_frequency_weeks, current_location
    } = req.body;
    const finalModelName = combinedModelName(make, model, model_name);
    const registration = normalizeRegistration(registration_number);
    const numberIssue = numberFieldIssue(req.body);
    if (numberIssue) return res.status(400).json(numberIssue);

    if (!registration) return res.status(400).json({ field: "registration_number", message: "Enter the registration number, e.g. AB12 CDE." });
    const regError = registrationError(registration_number);
    if (regError) return res.status(400).json({ field: "registration_number", message: regError });
    if (!truck_type) return res.status(400).json({ field: "truck_type", message: "Choose the vehicle type." });
    for (const [column, value] of Object.entries({ mot_expiry, insurance_expiry, road_tax_expiry })) {
      const dateIssue = legalDateRangeIssue(column, value);
      if (dateIssue) return res.status(400).json(dateIssue);
    }
    const dateIssue = plainDateIssue(req.body);
    if (dateIssue) return res.status(400).json(dateIssue);
    if (["planned", "in_transit"].includes(status)) {
      return res.status(400).json({ field: "status", message: "A new vehicle has no job yet. Choose Available, Maintenance or Stopped; the job sets the rest." });
    }
    const typedCode = String(fleet_code || "").trim();
    if (typedCode && await fleetCodeTaken(typedCode)) return res.status(409).json(vehicleDuplicate({ sqlMessage: "for key 'fleet_code'" }, registration, typedCode));
    const finalFleetCode = typedCode || await freeFleetCode(registration);

    const [result] = await db.query(
      `INSERT INTO vehicles
         (registration_number, fleet_code, make, model, model_name, truck_type, status,
          fuel_type, capacity_tonnes, year_of_manufacture, colour,
          mot_expiry, insurance_expiry, road_tax_expiry, permit_expiry, pollution_expiry, fitness_expiry,
          odometer_reading, next_service_due, company_name, inspection_frequency_weeks, current_location)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        registration, finalFleetCode, make || null, model || null, finalModelName || truck_type, truck_type,
        status || "available",
        String(fuel_type || "diesel").toLowerCase(), capacity_tonnes || null, year_of_manufacture || null, colour || null,
        mot_expiry || null, insurance_expiry || null, road_tax_expiry || null,
        permit_expiry || null, pollution_expiry || null, fitness_expiry || null,
        odometer_reading || null, next_service_due || null,
        company_name || null, inspection_frequency_weeks ? Number(inspection_frequency_weeks) : settingNumber("new_vehicle_inspection_weeks"),
        String(current_location || "").trim() || null
      ]
    );

    await logActivity(req, {
      module: "vehicles",
      action: "create",
      entityType: "vehicle",
      entityId: result.insertId,
      entityLabel: registration,
      details: { registration_number: registration, fleet_code: finalFleetCode, make, model, model_name: finalModelName || truck_type, truck_type, status: status || "available" }
    });
    res.status(201).json({ message: "Vehicle created.", id: result.insertId });
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") {
      return res.status(409).json(vehicleDuplicate(err, normalizeRegistration(req.body?.registration_number ?? req.body?.registrationNumber), req.body?.fleet_code ?? req.body?.fleetCode));
    }
    if (inputErrorStatus(err)) return res.status(400).json(dataErrorBody(err.message) || { message: "One of the values is too large or not valid. Check capacity, year, odometer and the other number fields." });
    res.status(500).json({ message: "Vehicle create error", error: err.message });
  }
};

// POST /api/vehicles/trolleys
exports.createTrolley = async (req, res) => {
  try {
    const {
      trailer_code,
      registration_number,
      trailer_type = "Curtain side",
      capacity_tonnes,
      pallet_spaces,
      status = "available"
    } = req.body;

    const registration = normalizeRegistration(registration_number);
    if (!registration) return res.status(400).json({ field: "registration_number", message: "Enter the trailer registration or ID." });
    const trailerRegError = registrationError(registration_number, "Trailer registration");
    if (trailerRegError) return res.status(400).json({ field: "registration_number", message: trailerRegError });
    if (!trailer_type) return res.status(400).json({ field: "trailer_type", message: "Choose the trailer type." });
    const numberIssue = numberFieldIssue({ capacity_tonnes, pallet_spaces });
    if (numberIssue) return res.status(400).json(numberIssue);
    if (!TRAILER_STATUSES.includes(status)) return res.status(400).json({ field: "status", message: "Choose a trailer status from the list." });

    if (["planned", "in_use"].includes(status)) return res.status(400).json({ field: "status", message: "A new trailer has no job yet. Choose Available or Maintenance; the job sets the rest." });

    const finalCode = String(trailer_code || "").trim() || nextTrolleyCode(registration);
    const [result] = await db.query(
      `INSERT INTO trailers (trailer_code, registration_number, trailer_type, capacity_tonnes, pallet_spaces, status)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [finalCode, registration, trailer_type, capacity_tonnes || null, pallet_spaces || null, status]
    );

    await logActivity(req, {
      module: "vehicles",
      action: "create",
      entityType: "trolley",
      entityId: result.insertId,
      entityLabel: registration,
      details: { trailer_code: finalCode, registration_number: registration, trailer_type, status }
    });
    res.status(201).json({ message: "Trailer created.", id: result.insertId });
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") {
      return res.status(409).json(trailerDuplicate(err, req.body));
    }
    if (inputErrorStatus(err)) return res.status(400).json(dataErrorBody(err.message) || { message: "One of the values is too large or not valid. Check capacity, year, odometer and the other number fields." });
    res.status(500).json({ message: "Trailer create error", error: err.message });
  }
};

// PUT /api/vehicles/:id
exports.updateVehicle = async (req, res) => {
  try {
    const { id } = req.params;
    const [[existing]] = await db.query(`SELECT * FROM vehicles WHERE id = ?`, [id]);
    if (!existing) return res.status(404).json({ message: "Vehicle not found." });

    // A field that is not sent keeps its value: the form sends only what was changed, so a status, place or
    // odometer that moved on while it was open is not put back.
    const {
      registration_number, fleet_code, make = existing.make, model = existing.model, truck_type, status,
      model_name = req.body.make === undefined && req.body.model === undefined ? existing.model_name : undefined,
      fuel_type, capacity_tonnes = existing.capacity_tonnes, year_of_manufacture = existing.year_of_manufacture, colour = existing.colour,
      permit_expiry = existing.permit_expiry, pollution_expiry = existing.pollution_expiry, fitness_expiry = existing.fitness_expiry,
      odometer_reading = existing.odometer_reading, next_service_due = existing.next_service_due,
      current_location = existing.current_location, company_name = existing.company_name, inspection_frequency_weeks
    } = req.body;
    const { mot_expiry, insurance_expiry, road_tax_expiry } = req.body;
    const kept = (value, column) => (value === undefined ? existing[column] : value) || null;
    const numberIssue = numberFieldIssue(req.body) || plainDateIssue(req.body, existing);
    if (numberIssue) return res.status(400).json(numberIssue);
    if (fleet_code && fleet_code !== existing.fleet_code && await fleetCodeTaken(fleet_code, id)) {
      return res.status(409).json(vehicleDuplicate({ sqlMessage: "for key 'fleet_code'" }, "", fleet_code));
    }
    // Same rule as the status buttons: an off-road (VOR) or on-job truck can't be switched here.
    const nextStatus = status || existing.status;
    if (nextStatus !== existing.status) {
      const blocked = await manualVehicleStatusBlock(db, id, nextStatus);
      if (blocked) return res.status(409).json({ field: "status", message: blocked });
    }
    const dateBlock = await legalDateChangeBlock(db, req, existing, { mot_expiry, insurance_expiry, road_tax_expiry });
    if (dateBlock) return res.status(dateBlock.status).json(dateBlock.body);
    const weeksBlock = inspectionWeeksBlock(existing, inspection_frequency_weeks);
    if (weeksBlock) return res.status(403).json(weeksBlock);
    const finalModelName = combinedModelName(make, model, model_name);
    const registration = normalizeRegistration(registration_number) || existing.registration_number;
    if (registration !== existing.registration_number) {
      const regError = registrationError(registration_number);
      if (regError) return res.status(400).json({ field: "registration_number", message: regError });
    }

    await db.query(
      `UPDATE vehicles SET
         registration_number=?, fleet_code=?, make=?, model=?, model_name=?, truck_type=?, status=?,
         fuel_type=?, capacity_tonnes=?, year_of_manufacture=?, colour=?,
         mot_expiry=?, insurance_expiry=?, road_tax_expiry=?,
         permit_expiry=?, pollution_expiry=?, fitness_expiry=?, odometer_reading=?,
         next_service_due=?, current_location=?, company_name=?, inspection_frequency_weeks=?
       WHERE id=?`,
      [
        registration, fleet_code || existing.fleet_code, make || null, model || null, finalModelName || truck_type || existing.truck_type, truck_type || existing.truck_type,
        nextStatus,
        String(fuel_type || existing.fuel_type || "diesel").toLowerCase(), capacity_tonnes || null, year_of_manufacture || null, colour || null,
        kept(mot_expiry, "mot_expiry"), kept(insurance_expiry, "insurance_expiry"), kept(road_tax_expiry, "road_tax_expiry"),
        permit_expiry || null, pollution_expiry || null, fitness_expiry || null, odometer_reading || null,
        next_service_due || null, current_location || null,
        company_name || null, inspection_frequency_weeks ? Number(inspection_frequency_weeks) : (existing.inspection_frequency_weeks || 6),
        id
      ]
    );

    // The truck's own mpg (blank = the Settings average). The edit page is now the one place to change it.
    if (req.body.fuel_mpg !== undefined && "fuel_mpg" in existing) {
      const mpg = req.body.fuel_mpg === "" || req.body.fuel_mpg == null ? null : Number(req.body.fuel_mpg);
      await db.query("UPDATE vehicles SET fuel_mpg=? WHERE id=?", [mpg, id]);
    }

    // Corrected dates must survive the maintenance recount on restart.
    await keepMaintenanceInStep(existing, { mot_expiry, insurance_expiry, road_tax_expiry, inspection_frequency_weeks });
    const [[updated]] = await db.query(`SELECT * FROM vehicles WHERE id = ?`, [id]);
    await logActivity(req, {
      module: "vehicles",
      action: "update",
      entityType: "vehicle",
      entityId: id,
      entityLabel: updated.registration_number,
      details: { changes: buildChangeSet(existing, updated, ["registration_number", "fleet_code", "make", "model", "model_name", "truck_type", "status", "fuel_type", "capacity_tonnes", "mot_expiry", "insurance_expiry", "road_tax_expiry", "permit_expiry", "pollution_expiry", "fitness_expiry", "odometer_reading", "next_service_due", "current_location", "company_name", "inspection_frequency_weeks", "fuel_mpg"]) }
    });
    res.json({ message: "Vehicle updated." });
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") {
      return res.status(409).json(vehicleDuplicate(err, normalizeRegistration(req.body?.registration_number ?? req.body?.registrationNumber), req.body?.fleet_code ?? req.body?.fleetCode));
    }
    if (inputErrorStatus(err)) return res.status(400).json(dataErrorBody(err.message) || { message: "One of the values is too large or not valid. Check capacity, year, odometer and the other number fields." });
    res.status(500).json({ message: "Vehicle update error", error: err.message });
  }
};

// PATCH /api/vehicles/:id/inline
exports.updateVehicleInline = async (req, res) => {
  try {
    const { id } = req.params;
    const [[existing]] = await db.query(`SELECT * FROM vehicles WHERE id = ?`, [id]);
    if (!existing) return res.status(404).json({ message: "Vehicle not found." });

    const fieldMap = {
      registrationNumber: "registration_number",
      fleetCode: "fleet_code",
      make: "make",
      model: "model",
      modelName: "model_name",
      truckType: "truck_type",
      status: "status",
      fuelType: "fuel_type",
      capacityTonnes: "capacity_tonnes",
      yearOfManufacture: "year_of_manufacture",
      colour: "colour",
      currentLocation: "current_location",
      motExpiry: "mot_expiry",
      insuranceExpiry: "insurance_expiry",
      roadTaxExpiry: "road_tax_expiry",
      permitExpiry: "permit_expiry",
      pollutionExpiry: "pollution_expiry",
      fitnessExpiry: "fitness_expiry",
      odometerReading: "odometer_reading",
      nextServiceDue: "next_service_due",
      companyName: "company_name",
      inspectionFrequencyWeeks: "inspection_frequency_weeks",
      fuelMpg: "fuel_mpg"
    };
    const validStatus = ["available", "planned", "in_transit", "maintenance", "stopped"];
    const updates = [];
    const values = [];
    const dateBlock = await legalDateChangeBlock(db, req, existing, {
      mot_expiry: req.body?.motExpiry, insurance_expiry: req.body?.insuranceExpiry, road_tax_expiry: req.body?.roadTaxExpiry
    });
    if (dateBlock) return res.status(dateBlock.status).json(dateBlock.body);
    const weeksBlock = inspectionWeeksBlock(existing, req.body?.inspectionFrequencyWeeks);
    if (weeksBlock) return res.status(403).json(weeksBlock);

    for (const [field, rawValue] of Object.entries(req.body || {})) {
      const column = fieldMap[field];
      if (!column) continue;
      let value = rawValue;
      if (field === "status" && !validStatus.includes(value)) continue;
      if (field === "status" && value !== existing.status) {
        const blocked = await manualVehicleStatusBlock(db, id, value);
        if (blocked) return res.status(409).json({ field: "status", message: blocked });
      }
      if (field === "registrationNumber") {
        value = normalizeRegistration(value);
        if (!value) return res.status(400).json({ field: "registrationNumber", message: "Enter the registration number, e.g. AB12 CDE." });
        const regError = value !== existing.registration_number ? registrationError(rawValue) : null;
        if (regError) return res.status(400).json({ field: "registrationNumber", message: regError });
      }
      if (["fleetCode", "truckType"].includes(field) && !String(value || "").trim()) {
        return res.status(400).json({ message: field === "fleetCode" ? "Fleet code cannot be empty." : "Vehicle type cannot be empty." });
      }
      if (["capacityTonnes", "odometerReading", "yearOfManufacture", "inspectionFrequencyWeeks", "fuelMpg"].includes(field) && value !== "" && value != null && !Number.isFinite(Number(value))) {
        return res.status(400).json({ message: "Enter a number." });
      }
      const inlineError = numberFieldError({ [column]: value }) || plainDateIssue({ [column]: value }, existing)?.message;
      if (inlineError) return res.status(400).json({ field, message: inlineError });
      if (field === "fleetCode" && await fleetCodeTaken(String(value).trim(), id)) {
        return res.status(409).json({ ...vehicleDuplicate({ sqlMessage: "for key 'fleet_code'" }, "", String(value).trim()), field });
      }
      updates.push(`${column} = ?`);
      values.push(value === "" ? null : value);
    }

    if (!updates.length) {
      return res.status(400).json({ message: "No valid vehicle fields supplied." });
    }

    await db.query(`UPDATE vehicles SET ${updates.join(", ")} WHERE id = ?`, [...values, id]);
    if (Object.prototype.hasOwnProperty.call(req.body || {}, "make") || Object.prototype.hasOwnProperty.call(req.body || {}, "model")) {
      await db.query(
        `UPDATE vehicles
         SET model_name=COALESCE(NULLIF(TRIM(CONCAT(COALESCE(make,''), ' ', COALESCE(model,''))),''), truck_type)
         WHERE id=?`,
        [id]
      );
    }
    await keepMaintenanceInStep(existing, {
      mot_expiry: req.body.motExpiry, insurance_expiry: req.body.insuranceExpiry, road_tax_expiry: req.body.roadTaxExpiry,
      inspection_frequency_weeks: req.body.inspectionFrequencyWeeks
    });
    const [[updated]] = await db.query(`SELECT * FROM vehicles WHERE id = ?`, [id]);

    await logActivity(req, {
      module: "vehicles",
      action: "inline_update",
      entityType: "vehicle",
      entityId: id,
      entityLabel: updated.registration_number,
      details: {
        changes: buildChangeSet(existing, updated, Object.values(fieldMap))
      }
    });

    res.json({ message: "Vehicle updated." });
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") {
      return res.status(409).json(vehicleDuplicate(err, normalizeRegistration(req.body?.registration_number ?? req.body?.registrationNumber), req.body?.fleet_code ?? req.body?.fleetCode));
    }
    if (inputErrorStatus(err)) return res.status(400).json(dataErrorBody(err.message) || { message: "One of the values is too large or not valid. Check capacity, year, odometer and the other number fields." });
    res.status(500).json({ message: "Vehicle inline update error", error: err.message });
  }
};

// PATCH /api/vehicles/:id/status
exports.updateVehicleStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;
    const valid = ["available", "planned", "in_transit", "maintenance", "stopped"];
    if (!valid.includes(status)) {
      return res.status(400).json({ message: "Invalid status." });
    }
    const [[before]] = await db.query(`SELECT id, registration_number, status FROM vehicles WHERE id=?`, [id]);
    if (!before) return res.status(404).json({ message: "Vehicle not found." });
    const blocked = await manualVehicleStatusBlock(db, id, status);
    if (blocked) return res.status(409).json({ message: blocked });
    await db.query(`UPDATE vehicles SET status=? WHERE id=?`, [status, id]);
    await logActivity(req, {
      module: "vehicles",
      action: "status_update",
      entityType: "vehicle",
      entityId: id,
      entityLabel: before?.registration_number,
      details: { changes: buildChangeSet(before || {}, { ...(before || {}), status }, ["status"]) }
    });
    res.json({ message: "Status updated." });
  } catch (err) {
    res.status(500).json({ message: "Status update error", error: err.message });
  }
};

// POST /api/vehicles/:id/documents
exports.addDocument = async (req, res) => {
  try {
    const { id } = req.params;
    const { document_type, document_number, expiry_date } = req.body;
    const missingDoc = firstMissing(req.body, [["document_type", "Choose the document type."], ["expiry_date", "Enter the expiry date."]]);
    if (missingDoc) return res.status(400).json(missingDoc);
    const docDate = dateYearIssue("expiry_date", "Expiry date", expiry_date);
    if (docDate) return res.status(400).json(docDate);
    if (!(await vehicleExists(id))) return res.status(404).json({ message: "Vehicle not found." });
    const days = daysUntil(expiry_date);
    const autoStatus = days < 0 ? "expired" : days < 30 ? "expiring" : "pending";
    const [result] = await db.query(
      `INSERT INTO vehicle_documents (vehicle_id, document_type, document_number, expiry_date, verification_status)
       VALUES (?,?,?,?,?)`,
      [id, document_type, document_number || "", expiry_date, autoStatus]
    );
    await logActivity(req, { module: "vehicles", action: "create", entityType: "vehicle_document", entityId: result.insertId, entityLabel: document_type, details: { vehicle_id: id, expiry_date } });
    res.status(201).json({ message: "Document added.", id: result.insertId });
  } catch (err) {
    res.status(500).json({ message: "Document add error", error: err.message });
  }
};

// PUT /api/vehicles/:id/documents/:docId
exports.updateDocument = async (req, res) => {
  try {
    const { id, docId } = req.params;
    const { document_type, document_number, expiry_date } = req.body;
    const missingDoc = firstMissing(req.body, [["document_type", "Choose the document type."], ["expiry_date", "Enter the expiry date."]]);
    if (missingDoc) return res.status(400).json(missingDoc);
    const docDate = dateYearIssue("expiry_date", "Expiry date", expiry_date);
    if (docDate) return res.status(400).json(docDate);
    const days = daysUntil(expiry_date);
    const autoStatus = days !== null && days < 0 ? "expired" : days !== null && days < 30 ? "expiring" : "pending";
    const [result] = await db.query(
      `UPDATE vehicle_documents SET document_type=?, document_number=?, expiry_date=?, verification_status=?
       WHERE id=? AND vehicle_id=?`,
      [document_type, document_number || "", expiry_date, autoStatus, docId, id]
    );
    if (!result.affectedRows) return res.status(404).json({ message: "Document not found." });
    await logActivity(req, { module: "vehicles", action: "update", entityType: "vehicle_document", entityId: docId, entityLabel: document_type, details: { vehicle_id: id, expiry_date } });
    res.json({ message: "Document updated." });
  } catch (err) {
    res.status(500).json({ message: "Document update error", error: err.message });
  }
};

// DELETE /api/vehicles/:id/documents/:docId
exports.deleteDocument = async (req, res) => {
  try {
    const { id, docId } = req.params;
    const [result] = await db.query(`DELETE FROM vehicle_documents WHERE id=? AND vehicle_id=?`, [docId, id]);
    if (!result.affectedRows) return res.status(404).json({ message: "Document not found." });
    await logActivity(req, { module: "vehicles", action: "delete", entityType: "vehicle_document", entityId: docId, details: { vehicle_id: id } });
    res.json({ message: "Document removed." });
  } catch (err) {
    res.status(500).json({ message: "Document delete error", error: err.message });
  }
};

const DUE_COLUMN_TYPES = {
  mot_expiry: ["mot"], insurance_expiry: ["insurance"], road_tax_expiry: ["road tax", "road_tax"],
  next_service_due: ["full service", "service", "routine service"]
};
const dueColumnFor = typeKey => Object.keys(DUE_COLUMN_TYPES).find(column => DUE_COLUMN_TYPES[column].includes(typeKey)) || null;
const typesOf = (column, typeKey) => DUE_COLUMN_TYPES[column] || [typeKey];
const LEGAL_RECORDS = ["mot", "insurance", "road tax", "road_tax", "safety inspection", "6-week safety inspection", "10-week safety inspection", "brake test"];

async function vehicleExists(id) {
  const [[row]] = await db.query("SELECT id FROM vehicles WHERE id=?", [id]);
  return Boolean(row);
}

// POST /api/vehicles/:id/maintenance
exports.addMaintenance = async (req, res) => {
  try {
    const { id } = req.params;
    const { service_date, service_type, description, cost_gbp, mileage, next_due_date, garage_name } = req.body;
    const missingService = firstMissing(req.body, [["service_date", "Enter the service date."], ["service_type", "Enter the service type, e.g. Full service."]]);
    if (missingService) return res.status(400).json(missingService);
    const typeKey = String(service_type).trim().toLowerCase();
    if (["safety inspection", "6-week safety inspection", "10-week safety inspection", "brake test"].includes(typeKey)) {
      return res.status(409).json({ field: "service_type", message: "Record this in Maintenance → Compliance, with its inspection sheet. Only that one counts for dispatch." });
    }
    const dateIssue = dateYearIssue("service_date", "Service date", service_date, { future: false }) || dateYearIssue("next_due_date", "Next due date", next_due_date);
    if (dateIssue) return res.status(400).json(dateIssue);
    if (next_due_date && next_due_date <= service_date) return res.status(400).json({ field: "next_due_date", message: "The next due date must be after the service date." });
    for (const [field, label, value] of [["cost_gbp", "Cost", cost_gbp], ["mileage", "Mileage", mileage]]) {
      if (value !== undefined && value !== null && value !== "" && !(Number(value) >= 0 && Number(value) < 10000000)) return res.status(400).json({ field, message: `${label} must be 0 or more.` });
    }
    const [[vehicle]] = await db.query(`SELECT * FROM vehicles WHERE id=?`, [id]);
    if (!vehicle) return res.status(404).json({ message: "Vehicle not found." });
    // Only a service moves "Next service due"; tyres, tacho or a repair keep their own date on the record.
    const dueColumn = dueColumnFor(typeKey);
    if (next_due_date && LEGAL_DATES[dueColumn]) {
      const dateBlock = await legalDateChangeBlock(db, req, vehicle, { [dueColumn]: next_due_date });
      if (dateBlock) return res.status(dateBlock.status).json({ ...dateBlock.body, field: "next_due_date" });
    }
    const [[newer]] = await db.query(
      `SELECT id FROM maintenance_records WHERE vehicle_id=? AND LOWER(service_type) IN (?) AND service_date>? LIMIT 1`,
      [id, typesOf(dueColumn, typeKey), service_date]
    );
    // One record per type and day (Maintenance relies on it). A second repair on the same day is numbered.
    let recordType = String(service_type).trim();
    const [[sameDay]] = await db.query("SELECT COUNT(*) AS n FROM maintenance_records WHERE vehicle_id=? AND service_date=? AND (service_type=? OR service_type LIKE ?)", [id, service_date, recordType, `${recordType} (%)`]);
    if (Number(sameDay.n) && dueColumn) return res.status(409).json({ field: "service_date", message: `${recordType} is already recorded for this date.` });
    if (Number(sameDay.n)) recordType = `${recordType} (${Number(sameDay.n) + 1})`;
    const [result] = await db.query(
      `INSERT INTO maintenance_records (vehicle_id, service_date, service_type, description, cost_gbp, mileage, next_due_date, garage_name)
       VALUES (?,?,?,?,?,?,?,?)`,
      [id, service_date, recordType, description || null, cost_gbp || 0, mileage || null, next_due_date || null, garage_name || null]
    );
    // An older record typed in later is history; it never takes the truck back to an older date.
    const moves = dueColumn && next_due_date && (LEGAL_DATES[dueColumn] ? next_due_date > rawDate(vehicle[dueColumn]) : !newer);
    if (moves) {
      await db.query(`UPDATE vehicles SET ${dueColumn}=? WHERE id=?`, [next_due_date, id]);
      if (dueColumn === "road_tax_expiry") await require("./maintenanceController").applyRoadTaxCorrection(id, next_due_date);
    }
    await logActivity(req, { module: "vehicles", action: "create", entityType: "maintenance_record", entityId: result.insertId, entityLabel: service_type, details: { vehicle_id: id, service_date, cost_gbp } });
    res.status(201).json({ message: "Maintenance record added.", id: result.insertId });
  } catch (err) {
    res.status(500).json({ message: "Maintenance add error", error: err.message });
  }
};

// DELETE /api/vehicles/:id/maintenance/:recId
exports.deleteMaintenance = async (req, res) => {
  try {
    const { id, recId } = req.params;
    const [[record]] = await db.query(`SELECT * FROM maintenance_records WHERE id=? AND vehicle_id=?`, [recId, id]);
    if (!record) return res.status(404).json({ message: "Maintenance record not found." });
    // MOT, insurance, tax and inspection records are legal evidence: an admin removes them, always with a reason.
    const typeKey = String(record.service_type || "").trim().toLowerCase();
    if (LEGAL_RECORDS.includes(typeKey) && req.sessionUser?.role !== "admin") {
      return res.status(403).json({ message: `Only an admin can remove a ${record.service_type} record.` });
    }
    const reason = String(req.body?.reason || "").trim();
    if (reason.length < 5) return res.status(400).json({ field: "reason", message: "Give a reason for removing this record (at least 5 characters)." });
    await db.query(`DELETE FROM maintenance_records WHERE id=? AND vehicle_id=?`, [recId, id]);
    const dueColumn = dueColumnFor(typeKey);
    // The date goes back to the one before only when this record had set it.
    if (dueColumn && record.next_due_date) {
      const [[latest]] = await db.query(
        `SELECT MAX(next_due_date) AS next_due_date FROM maintenance_records WHERE vehicle_id=? AND LOWER(service_type) IN (?)`,
        [id, DUE_COLUMN_TYPES[dueColumn]]
      );
      await db.query(`UPDATE vehicles SET ${dueColumn}=? WHERE id=? AND ${dueColumn}=?`, [latest?.next_due_date || null, id, rawDate(record.next_due_date)]);
    }
    await logActivity(req, { module: "vehicles", action: "delete", entityType: "maintenance_record", entityId: recId, entityLabel: record.service_type, details: { vehicle_id: id, reason, deleted_record: record } });
    res.json({ message: "Record removed." });
  } catch (err) {
    res.status(500).json({ message: "Maintenance delete error", error: err.message });
  }
};

// POST /api/vehicles/:id/inspections
exports.addInspection = async (req, res) => {
  try {
    const { id } = req.params;
    const { inspection_date, inspection_type, inspector_name, result, notes, next_due } = req.body;
    const missingInspection = firstMissing(req.body, [["inspection_date", "Enter the inspection date."], ["result", "Choose the inspection result."], ["inspector_name", "Enter the inspector's name."]]);
    if (missingInspection) return res.status(400).json(missingInspection);
    const dateError = dateFieldError(inspection_date, "Inspection date", { required: true, future: false });
    if (dateError) return res.status(400).json({ field: "inspection_date", message: dateError });
    if (!["pass", "advisory", "fail"].includes(result)) return res.status(400).json({ field: "result", message: "Choose the inspection result." });
    const failNotes = String(notes || "").trim();
    if (result === "fail" && failNotes.length < 3) return res.status(400).json({ field: "notes", message: "Write what failed in the notes." });
    const nextDueError = dateYearIssue("next_due", "Next inspection", next_due);
    if (nextDueError) return res.status(400).json(nextDueError);
    if (next_due && next_due <= inspection_date) return res.status(400).json({ field: "next_due", message: "The next inspection must be after this one." });
    if (!(await vehicleExists(id))) return res.status(404).json({ message: "Vehicle not found." });
    const type = inspection_type || "Routine";
    let ins;
    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();
      // One log per type and day. A second one that day is added to it: a fail always counts, and is not passed over.
      const [[earlier]] = await connection.query(
        "SELECT * FROM vehicle_inspections WHERE vehicle_id=? AND inspection_type=? AND inspection_date=? FOR UPDATE", [id, type, inspection_date]
      );
      if (earlier?.result === "fail" && result !== "fail") {
        await connection.rollback();
        return res.status(409).json({ field: "result", message: `A failed ${type} inspection is already logged for this date. Record the repair on its defect instead.` });
      }
      if (earlier) {
        const before = `Earlier that day: ${earlier.result}${earlier.inspector_name ? ` by ${earlier.inspector_name}` : ""}${earlier.notes ? `. ${earlier.notes}` : ""}`;
        await connection.query(
          "UPDATE vehicle_inspections SET inspector_name=?, result=?, notes=?, next_due=? WHERE id=?",
          [inspector_name, result, [notes, before].filter(Boolean).join(" | "), next_due || null, earlier.id]
        );
        ins = { insertId: earlier.id };
      } else {
        [ins] = await connection.query(
          `INSERT INTO vehicle_inspections (vehicle_id, inspection_date, inspection_type, inspector_name, result, notes, next_due)
           VALUES (?,?,?,?,?,?,?)`,
          [id, inspection_date, type, inspector_name || null, result, notes || null, next_due || null]
        );
      }
      // A failed inspection takes the truck off the road until the repair is recorded on its defect.
      if (result === "fail") {
        await connection.query(
          `INSERT INTO defect_reports (vehicle_id, defect_type, description, severity, reported_by, status)
           VALUES (?,'Failed inspection',?,'high',?,'open')`,
          [id, `${type} inspection ${inspection_date}: ${failNotes}`, inspector_name]
        );
        await connection.query(`UPDATE vehicles SET status='maintenance' WHERE id=?`, [id]);
      }
      await connection.commit();
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
    await logActivity(req, { module: "vehicles", action: "create", entityType: "vehicle_inspection", entityId: ins.insertId, details: { vehicle_id: id, result } });
    res.status(201).json({
      message: result === "fail" ? "Failed inspection recorded. The vehicle is off the road until the defect is repaired." : "Inspection added.",
      id: ins.insertId
    });
  } catch (err) {
    res.status(500).json({ message: "Inspection add error", error: err.message });
  }
};

// POST /api/vehicles/:id/defects
exports.addDefect = async (req, res) => {
  try {
    const { id } = req.params;
    const { defect_type, description, severity, reported_by } = req.body;
    if (!defect_type) {
      return res.status(400).json({ field: "defect_type", message: "Choose or enter the defect type, e.g. Lights or Tyres." });
    }
    if (!(await vehicleExists(id))) return res.status(404).json({ message: "Vehicle not found." });
    const [result] = await db.query(
      `INSERT INTO defect_reports (vehicle_id, defect_type, description, severity, reported_by, status)
       VALUES (?,?,?,?,?,'open')`,
      [id, defect_type, description || null, severity || "medium", reported_by || null]
    );
    await logActivity(req, { module: "vehicles", action: "create", entityType: "defect_report", entityId: result.insertId, entityLabel: defect_type, details: { vehicle_id: id, severity: severity || "medium" } });
    res.status(201).json({ message: "Defect reported.", id: result.insertId });
  } catch (err) {
    res.status(500).json({ message: "Defect add error", error: err.message });
  }
};

// PATCH /api/vehicles/:id/defects/:defId
exports.updateDefectStatus = async (req, res) => {
  try {
    const { id, defId } = req.params;
    const { status } = req.body;
    if (!["open", "in_progress", "resolved"].includes(status)) return res.status(400).json({ message: "Choose a valid defect status." });
    const [[defect]] = await db.query(`SELECT id FROM defect_reports WHERE id=? AND vehicle_id=?`, [defId, id]);
    if (!defect) return res.status(404).json({ message: "Defect not found." });
    if (status === "resolved") {
      const repair = readRepairDetails({ notes: req.body.repair_notes, repairedBy: req.body.repaired_by });
      if (!repair.ok) return res.status(400).json(repair.error);
      const inspectionBlock = await inspectionDefectBlock(db, defId);
      if (inspectionBlock) return res.status(409).json({ message: inspectionBlock });
      await ensureComplianceSchema();
      await closeDefect(db, req, defId, repair);
      await require("./maintenanceController").completeDefectRepairJobs(req, defId, repair);
    } else {
      await db.query(`UPDATE defect_reports SET status=?, resolved_at=NULL WHERE id=?`, [status, defId]);
    }
    await logActivity(req, { module: "vehicles", action: "status_update", entityType: "defect_report", entityId: defId, details: { vehicle_id: id, status } });
    res.json({ message: "Defect status updated." });
  } catch (err) {
    res.status(500).json({ message: "Defect update error", error: err.message });
  }
};

// DELETE /api/vehicles/:id
exports.deleteVehicle = async (req, res) => {
  try {
    const { id } = req.params;
    // A reason is required, and the full record goes into the activity log so it can be re-created.
    const reason = String(req.body?.reason || "").trim();
    if (reason.length < 5) return res.status(400).json({ field: "reason", message: "Give a reason for deleting this truck (at least 5 characters)." });
    const [[existing]] = await db.query(`SELECT * FROM vehicles WHERE id = ?`, [id]);
    if (!existing) return res.status(404).json({ message: "Vehicle not found." });
    const [[usage]] = await db.query(
      `SELECT COUNT(*) AS trip_count,
              COALESCE(SUM(dispatch_status IN ('planned','loading','active')), 0) AS open_trip_count
       FROM trips WHERE vehicle_id=?`,
      [id]
    );
    if (Number(usage.open_trip_count || 0) > 0) {
      return res.status(409).json({ message: "Vehicle has an open trip. Reassign or close the trip before deleting it." });
    }
    const history = await assetHistoryCounts(VEHICLE_HISTORY, id);
    if (Number(usage.trip_count || 0) > 0) history.trips = Number(usage.trip_count);
    if (Object.keys(history).length) {
      return res.status(409).json({
        code: "VEHICLE_HAS_HISTORY",
        message: `${existing.registration_number} has job, maintenance or inspection records, so it cannot be deleted. Set its status to Stopped instead.`,
        history
      });
    }
    await db.query(`DELETE FROM vehicles WHERE id = ?`, [id]);
    await logActivity(req, { module: "vehicles", action: "delete", entityType: "vehicle", entityId: id, entityLabel: existing.registration_number, details: { reason, deleted_record: existing } });
    res.json({ message: "Vehicle deleted." });
  } catch (err) {
    res.status(500).json({ message: "Vehicle delete error", error: err.message });
  }
};

// PATCH /api/vehicles/trolleys/:id — trailers could not be edited at all before.
exports.updateTrolleyInline = async (req, res) => {
  try {
    const { id } = req.params;
    const [[existing]] = await db.query(`SELECT * FROM trailers WHERE id = ?`, [id]);
    if (!existing) return res.status(404).json({ message: "Trailer not found." });

    const fieldMap = {
      registrationNumber: "registration_number",
      trailerCode: "trailer_code",
      trailerType: "trailer_type",
      capacityTonnes: "capacity_tonnes",
      palletSpaces: "pallet_spaces",
      status: "status",
      currentLocation: "current_location"
    };
    const updates = [];
    const values = [];
    for (const [field, rawValue] of Object.entries(req.body || {})) {
      const column = fieldMap[field];
      if (!column) continue;
      let value = typeof rawValue === "string" ? rawValue.trim() : rawValue;
      if (field === "registrationNumber") {
        value = normalizeRegistration(value);
        const trailerRegError = value ? registrationError(rawValue, "Trailer registration") : null;
        if (trailerRegError) return res.status(400).json({ field: "registrationNumber", message: trailerRegError });
      }
      if (["registrationNumber", "trailerCode", "trailerType"].includes(field) && !value) {
        return res.status(400).json({ message: "Registration, code and type cannot be empty." });
      }
      if (field === "status" && !TRAILER_STATUSES.includes(value)) return res.status(400).json({ message: "Invalid trailer status." });
      if (field === "status") {
        const blocked = await manualTrailerStatusBlock(db, existing, value);
        if (blocked) return res.status(409).json({ field: "status", message: blocked });
      }
      if (field === "capacityTonnes" && numberFieldError({ capacity_tonnes: value })) {
        return res.status(400).json({ message: numberFieldError({ capacity_tonnes: value }) });
      }
      if (field === "palletSpaces" && numberFieldError({ pallet_spaces: value })) {
        return res.status(400).json({ message: numberFieldError({ pallet_spaces: value }) });
      }
      if (field === "capacityTonnes" && value !== "" && value != null && !Number.isFinite(Number(value))) {
        return res.status(400).json({ message: "Enter capacity in tonnes." });
      }
      updates.push(`${column} = ?`);
      values.push(value === "" ? null : value);
    }
    if (!updates.length) return res.status(400).json({ message: "No valid trailer fields supplied." });

    await db.query(`UPDATE trailers SET ${updates.join(", ")} WHERE id = ?`, [...values, id]);
    const [[updated]] = await db.query(`SELECT * FROM trailers WHERE id = ?`, [id]);
    await logActivity(req, {
      module: "vehicles",
      action: "inline_update",
      entityType: "trolley",
      entityId: id,
      entityLabel: updated.registration_number,
      details: { changes: buildChangeSet(existing, updated, Object.values(fieldMap)) }
    });
    res.json({ message: "Trailer updated." });
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") return res.status(409).json(trailerDuplicate(err, req.body));
    if (inputErrorStatus(err)) return res.status(400).json(dataErrorBody(err.message) || { message: "One of the values is too large or not valid. Check capacity, year, odometer and the other number fields." });
    res.status(500).json({ message: "Trailer update error", error: err.message });
  }
};

// DELETE /api/vehicles/trolleys/:id
exports.deleteTrolley = async (req, res) => {
  try {
    const { id } = req.params;
    const reason = String(req.body?.reason || "").trim();
    if (reason.length < 5) return res.status(400).json({ field: "reason", message: "Give a reason for deleting this trailer (at least 5 characters)." });
    const [[existing]] = await db.query(`SELECT * FROM trailers WHERE id = ?`, [id]);
    if (!existing) return res.status(404).json({ message: "Trailer not found." });
    // trips.trailer_id has no foreign key, so a deleted trailer used to leave jobs pointing at nothing.
    const [[usage]] = await db.query(
      `SELECT COUNT(*) AS trip_count,
              COALESCE(SUM(dispatch_status IN ('planned','loading','active')), 0) AS open_trip_count
       FROM trips WHERE trailer_id = ? AND deleted_at IS NULL`,
      [id]
    );
    if (Number(usage.open_trip_count || 0) > 0) {
      return res.status(409).json({ message: "Trailer is on an open job. Reassign or close the job before deleting it." });
    }
    const history = await assetHistoryCounts(TRAILER_HISTORY, id);
    if (Number(usage.trip_count || 0) > 0) history.trips = Number(usage.trip_count);
    if (Object.keys(history).length) {
      return res.status(409).json({
        code: "TRAILER_HAS_HISTORY",
        message: `${existing.registration_number} has job, inspection or maintenance records, so it cannot be deleted. Set it to Maintenance to take it out of use.`,
        history
      });
    }
    await db.query(`DELETE FROM trailers WHERE id = ?`, [id]);
    await logActivity(req, { module: "vehicles", action: "delete", entityType: "trolley", entityId: id, entityLabel: existing.registration_number, details: { reason, deleted_record: existing } });
    res.json({ message: "Trailer deleted." });
  } catch (err) {
    res.status(500).json({ message: "Trailer delete error", error: err.message });
  }
};
