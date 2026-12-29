const { podEvidenceIssue } = require("../utils/podEvidence");
const { firstMissing } = require("../utils/fieldErrors");
const db = require("../db/connection");
const { addHistory, ensureHistorySchema, latePoint, lateReasons, lateToExplain, takeSnapshot } = require("../utils/jobHistory");
const { releaseTrailer, releaseVehicle, setTrailerStatus, setVehicleStatus } = require("../utils/assetStatus");
const { ukDaysUntil } = require("../utils/maintenanceDates");
const { verifySessionToken } = require("./authController");
const { emitDriverChatMessage, emitDriverLocationUpdate, emitJobUpdate } = require("../realtime");
const bcrypt = require("bcrypt");
const { receiptIssue } = require("../utils/uploadCheck");
const { canSeeBankDetails } = require("../utils/workspaceRoles");
const { buildChangeSet, logActivity, revokeUserSessions } = require("../utils/auditLogger");
const { attachJobCoordinates } = require("../utils/postcodeGeo");
const { snapshotCostSettings } = require("../utils/jobCostSettings");
const { driverBlockers, checkJobStartable } = require("../utils/dispatchCompliance");
const { ensureComplianceSchema } = require("../utils/complianceSchema");
const { jobEventTime, tapTimeKey } = require("../utils/driverEventTime");
const { normalizePhone, normalizePersonName } = require("../utils/ukContact");
const { buildJobPoints } = require("../utils/jobPunctuality");
const { describeRoute, isReturnStop } = require("../utils/jobRoute");
const { ensureJobGoodsSchema, goodsByTrip, goodsForDriver, handoversByTrip } = require("../utils/jobGoods");
const { settleJob } = require("../utils/jobSettle");
const { settingNumber } = require("./settingsController");
const { checkScheduleClashes } = require("../utils/scheduleConflicts");

// Valid phone numbers only (saved as "07911 123456"); "amrik singh" / "TADEUSZ NOWAK" are tidied.
function tidyDriverContact(body, keys) {
  if (!body) return null;
  for (const [key, label] of [[keys.phone, "Phone"], [keys.emergency, "Emergency contact phone"]]) {
    if (!key || !Object.hasOwn(body, key)) continue;
    const result = normalizePhone(body[key], label);
    if (result.error) return { field: key, message: result.error };
    body[key] = result.value;
  }
  if (keys.name && String(body[keys.name] || "").includes("@")) {
    // Same rule as employee and admin names: the name greets the driver and goes on PODs and checks.
    return { field: keys.name, message: "Enter the driver's name, not an email address. The login email goes in its own box." };
  }
  if (keys.name && body[keys.name]) body[keys.name] = normalizePersonName(body[keys.name]);
  return null;
}
const { dateTimeKey, fmtUkDateTime, fmtUkTime, isDateTimeKey, ukNowDateTimeKey, wallMinutesBetween, addWallMinutes } = require("../utils/jobDateTimes");

function fmtDate(d) {
  if (!d) return "—";
  return new Date(d).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
}
function rawDate(d) {
  if (!d) return "";
  const date = new Date(d);
  const offsetMs = date.getTimezoneOffset() * 60000;
  return new Date(date.getTime() - offsetMs).toISOString().slice(0, 10);
}
function fmtDateTime(d) {
  return fmtUkDateTime(d);
}
function isoDateTime(d) {
  return dateTimeKey(d) || null;
}
function fmtAmount(n) {
  if (n == null) return "—";
  return `£${Number(n).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

// UK calendar days, so a document expiring tomorrow always shows 1 whatever the time of day.
function daysUntil(dateStr) {
  return ukDaysUntil(dateStr);
}

function expiryTone(dateStr) {
  const days = daysUntil(dateStr);
  if (days === null) return "neutral";
  if (days < 0)   return "danger";
  if (days < 30)  return "danger";
  if (days < 90)  return "warning";
  return "success";
}

// Next code after the highest DRV-### in use (ids and codes drift apart once codes are imported or edited).
async function nextDriverCode(conn) {
  const [[row]] = await conn.query(
    `SELECT COALESCE(MAX(CAST(SUBSTRING(employee_code, 5) AS UNSIGNED)), 0) + 1 AS next_no
     FROM drivers WHERE employee_code REGEXP '^DRV-[0-9]+$'`
  );
  return `DRV-${String(row.next_no).padStart(3, "0")}`;
}

// Only one new driver at a time picks a code, so two saved together get different codes. The lock belongs
// to the connection: hold it until the insert is committed, then release it before the connection goes back.
const DRIVER_CODE_LOCK = "CONCAT(DATABASE(), ':driver_code')";
async function lockDriverCodes(conn) {
  const [[row]] = await conn.query(`SELECT GET_LOCK(${DRIVER_CODE_LOCK}, 10) AS locked`);
  if (Number(row.locked) !== 1) throw new Error("Could not get the driver code lock.");
}
async function unlockDriverCodes(conn) {
  await conn.query(`SELECT RELEASE_LOCK(${DRIVER_CODE_LOCK})`);
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_DRIVER_PASSWORD = 8;

// Records that cascade-delete with the driver. Any of these means the driver must be archived, not deleted.
const driverHistoryTables = [
  "trips", "proof_of_delivery", "driver_walkarounds", "vehicle_inspections", "driver_shifts",
  "driver_expenses", "defect_reports", "driver_odometer_logs", "driver_messages"
];

async function driverHistoryCounts(conn, driverId) {
  const counts = {};
  for (const table of driverHistoryTables) {
    try {
      const [[row]] = await conn.query(`SELECT COUNT(*) AS n FROM ${table} WHERE driver_id = ?`, [driverId]);
      if (Number(row.n) > 0) counts[table] = Number(row.n);
    } catch (error) {
      if (error.code !== "ER_NO_SUCH_TABLE") throw error;
    }
  }
  return counts;
}

const driverStatusFlow = [
  "offered",
  "accepted",
  "arrived_pickup",
  "loaded",
  "in_transit",
  "arrived_drop",
  "delivered",
  "failed_delivery",
  "declined"
];

// Drivers cannot accept or decline: an assigned job is ready to start. "offered" only survives on jobs assigned before this change.
const driverStatusLabel = {
  offered: "Assigned",
  accepted: "Assigned",
  arrived_pickup: "Arrived at pickup",
  loaded: "Loaded",
  in_transit: "In transit",
  arrived_drop: "Arrived at drop",
  delivered: "Delivered",
  failed_delivery: "Failed delivery",
  declined: "Declined"
};

const driverStatusTone = {
  offered: "warning",
  accepted: "neutral",
  arrived_pickup: "warning",
  loaded: "warning",
  in_transit: "success",
  arrived_drop: "warning",
  delivered: "success",
  failed_delivery: "danger",
  declined: "danger"
};

const tripColumnDefinitions = {
  driver_job_status: "VARCHAR(40) DEFAULT NULL",
  delivery_notes: "TEXT DEFAULT NULL",
  pod_signature_data: "LONGTEXT DEFAULT NULL",
  pod_photo_data: "LONGTEXT DEFAULT NULL",
  failed_delivery_reason: "TEXT DEFAULT NULL",
  trailer_id: "INT DEFAULT NULL",
  customer_id: "INT DEFAULT NULL",
  pickup_address: "TEXT DEFAULT NULL",
  drop_address: "TEXT DEFAULT NULL",
  load_type: "VARCHAR(80) DEFAULT 'general'",
  load_weight_kg: "DECIMAL(10,2) DEFAULT NULL",
  load_description: "TEXT DEFAULT NULL",
  special_instructions: "TEXT DEFAULT NULL",
  actual_departure: "DATETIME DEFAULT NULL",
  actual_arrival: "DATETIME DEFAULT NULL",
  eta_updated_at: "DATETIME DEFAULT NULL",
  primary_drop_status: "VARCHAR(40) DEFAULT 'pending'",
  primary_drop_arrived_at: "DATETIME DEFAULT NULL",
  primary_drop_completed_at: "DATETIME DEFAULT NULL",
  cost_settings_json: "TEXT DEFAULT NULL"
};

const statusTransitions = {
  offered: new Set(["accepted", "arrived_pickup", "failed_delivery"]),
  accepted: new Set(["arrived_pickup", "failed_delivery"]),
  arrived_pickup: new Set(["loaded", "failed_delivery"]),
  loaded: new Set(["in_transit", "failed_delivery"]),
  in_transit: new Set(["arrived_drop", "failed_delivery"]),
  arrived_drop: new Set(["failed_delivery"]),
  delivered: new Set([]),
  failed_delivery: new Set([]),
  declined: new Set([])
};

let driverOpsSchemaReady = false;

async function addColumnIfMissing(table, column, definition) {
  const [rows] = await db.query(`SHOW COLUMNS FROM ${table} LIKE ?`, [column]);
  if (rows.length === 0) {
    try {
      await db.query(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    } catch (error) {
      if (error.code !== "ER_DUP_FIELDNAME") throw error;
    }
  }
}

async function ensureDriverOpsSchema() {
  if (driverOpsSchemaReady) return;
  await ensureComplianceSchema();
  await addColumnIfMissing("trips", "deleted_at", "DATETIME DEFAULT NULL");
  await addColumnIfMissing("drivers", "assigned_vehicle_id", "INT DEFAULT NULL");
  await addColumnIfMissing("drivers", "address", "TEXT DEFAULT NULL");
  await addColumnIfMissing("drivers", "postcode", "VARCHAR(20) DEFAULT NULL");
  await addColumnIfMissing("drivers", "date_of_birth", "DATE DEFAULT NULL");
  await addColumnIfMissing("drivers", "national_insurance", "VARCHAR(40) DEFAULT NULL");
  await addColumnIfMissing("drivers", "cpc_number", "VARCHAR(80) DEFAULT NULL");
  await addColumnIfMissing("drivers", "cpc_expiry", "DATE DEFAULT NULL");
  await addColumnIfMissing("drivers", "tacho_card_number", "VARCHAR(80) DEFAULT NULL");
  await addColumnIfMissing("drivers", "tacho_card_expiry", "DATE DEFAULT NULL");
  await addColumnIfMissing("drivers", "emergency_contact_name", "VARCHAR(120) DEFAULT NULL");
  await addColumnIfMissing("drivers", "emergency_contact_phone", "VARCHAR(30) DEFAULT NULL");
  await addColumnIfMissing("drivers", "bank_sort_code", "VARCHAR(20) DEFAULT NULL");
  await addColumnIfMissing("drivers", "bank_account_number", "VARCHAR(30) DEFAULT NULL");
  await addColumnIfMissing("drivers", "salary_gbp", "DECIMAL(10,2) DEFAULT NULL");
  await addColumnIfMissing("drivers", "commission_rate", "DECIMAL(5,2) DEFAULT NULL");
  await addColumnIfMissing("drivers", "internal_score", "INT DEFAULT NULL");
  await addColumnIfMissing("drivers", "accident_incident_record", "TEXT DEFAULT NULL");
  await addColumnIfMissing("drivers", "penalty_deduction_record", "TEXT DEFAULT NULL");
  await addColumnIfMissing("drivers", "archived_at", "DATETIME DEFAULT NULL");

  for (const [column, definition] of Object.entries(tripColumnDefinitions)) {
    await addColumnIfMissing("trips", column, definition);
  }
  await addColumnIfMissing("vehicles", "current_location", "VARCHAR(160) DEFAULT NULL");
  await addColumnIfMissing("vehicles", "speed_kph", "DECIMAL(5,1) DEFAULT 0");
  await addColumnIfMissing("vehicles", "last_ping_at", "DATETIME DEFAULT NULL");
  await addColumnIfMissing("vehicles", "gps_latitude", "DECIMAL(10,7) DEFAULT NULL");
  await addColumnIfMissing("vehicles", "gps_longitude", "DECIMAL(10,7) DEFAULT NULL");
  await addColumnIfMissing("vehicles", "gps_accuracy_m", "DECIMAL(8,2) DEFAULT NULL");
  await db.query(
    `CREATE TABLE IF NOT EXISTS trailers (
      id INT AUTO_INCREMENT PRIMARY KEY,
      trailer_code VARCHAR(40) NOT NULL UNIQUE,
      registration_number VARCHAR(40) NOT NULL UNIQUE,
      trailer_type VARCHAR(80) NOT NULL,
      capacity_tonnes DECIMAL(6,2) DEFAULT NULL,
      status ENUM('available','planned','in_use','maintenance') NOT NULL DEFAULT 'available',
      current_location VARCHAR(160) DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB`
  );

  await db.query(
    `CREATE TABLE IF NOT EXISTS driver_shifts (
      id INT AUTO_INCREMENT PRIMARY KEY,
      driver_id INT NOT NULL,
      shift_start DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      shift_end DATETIME DEFAULT NULL,
      total_hours DECIMAL(6,2) DEFAULT NULL,
      status ENUM('active','completed') NOT NULL DEFAULT 'active',
      start_note VARCHAR(255) DEFAULT NULL,
      end_note VARCHAR(255) DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT fk_driver_shifts_driver FOREIGN KEY (driver_id) REFERENCES drivers (id) ON DELETE CASCADE
    ) ENGINE=InnoDB`
  );
  await addColumnIfMissing("driver_shifts", "start_note", "VARCHAR(255) DEFAULT NULL");
  await addColumnIfMissing("driver_shifts", "end_note", "VARCHAR(255) DEFAULT NULL");

  await db.query(
    `CREATE TABLE IF NOT EXISTS driver_expenses (
      id INT AUTO_INCREMENT PRIMARY KEY,
      driver_id INT NOT NULL,
      trip_id INT DEFAULT NULL,
      expense_type ENUM('fuel','toll','parking','repair','meal','other') NOT NULL DEFAULT 'fuel',
      amount_gbp DECIMAL(10,2) NOT NULL DEFAULT 0,
      notes VARCHAR(255) DEFAULT NULL,
      receipt_data LONGTEXT DEFAULT NULL,
      expense_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT fk_driver_expenses_driver FOREIGN KEY (driver_id) REFERENCES drivers (id) ON DELETE CASCADE,
      CONSTRAINT fk_driver_expenses_trip FOREIGN KEY (trip_id) REFERENCES trips (id) ON DELETE SET NULL
    ) ENGINE=InnoDB`
  );

  await db.query(
    `CREATE TABLE IF NOT EXISTS defect_reports (
      id INT AUTO_INCREMENT PRIMARY KEY,
      vehicle_id INT NOT NULL,
      defect_type VARCHAR(80) NOT NULL DEFAULT 'Driver report',
      description TEXT DEFAULT NULL,
      severity ENUM('low','medium','high','critical') NOT NULL DEFAULT 'medium',
      reported_by VARCHAR(120) DEFAULT NULL,
      status VARCHAR(40) NOT NULL DEFAULT 'open',
      reported_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      resolved_at DATETIME DEFAULT NULL
    ) ENGINE=InnoDB`
  );
  await addColumnIfMissing("defect_reports", "defect_type", "VARCHAR(80) NOT NULL DEFAULT 'Driver report'");
  await addColumnIfMissing("defect_reports", "reported_by", "VARCHAR(120) DEFAULT NULL");
  await addColumnIfMissing("defect_reports", "driver_id", "INT DEFAULT NULL");
  await addColumnIfMissing("defect_reports", "trip_id", "INT DEFAULT NULL");

  await addColumnIfMissing("driver_expenses", "expense_type", "VARCHAR(40) NOT NULL DEFAULT 'fuel'");
  await addColumnIfMissing("driver_expenses", "amount_gbp", "DECIMAL(10,2) NOT NULL DEFAULT 0");
  await addColumnIfMissing("driver_expenses", "notes", "VARCHAR(255) DEFAULT NULL");
  await addColumnIfMissing("driver_expenses", "receipt_data", "LONGTEXT DEFAULT NULL");
  await addColumnIfMissing("driver_expenses", "expense_at", "DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP");

  await db.query(
    `CREATE TABLE IF NOT EXISTS driver_walkarounds (
      id INT AUTO_INCREMENT PRIMARY KEY,
      driver_id INT NOT NULL,
      trip_id INT DEFAULT NULL,
      checks JSON NOT NULL,
      all_clear TINYINT(1) NOT NULL DEFAULT 0,
      issues TEXT DEFAULT NULL,
      checked_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT fk_walkaround_driver FOREIGN KEY (driver_id) REFERENCES drivers (id) ON DELETE CASCADE
    ) ENGINE=InnoDB`
  );

  await db.query(
    `CREATE TABLE IF NOT EXISTS driver_odometer_logs (
      id INT AUTO_INCREMENT PRIMARY KEY,
      driver_id INT NOT NULL,
      trip_id INT DEFAULT NULL,
      vehicle_id INT DEFAULT NULL,
      reading_km DECIMAL(10,1) NOT NULL,
      log_type ENUM('start','end') NOT NULL DEFAULT 'start',
      logged_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT fk_odometer_driver FOREIGN KEY (driver_id) REFERENCES drivers (id) ON DELETE CASCADE
    ) ENGINE=InnoDB`
  );

  await db.query(
    `CREATE TABLE IF NOT EXISTS driver_messages (
      id INT AUTO_INCREMENT PRIMARY KEY,
      driver_id INT NOT NULL,
      sender_role ENUM('driver','admin','dispatch') NOT NULL DEFAULT 'driver',
      sender_name VARCHAR(120) DEFAULT NULL,
      body TEXT NOT NULL,
      trip_id INT DEFAULT NULL,
      is_read TINYINT(1) NOT NULL DEFAULT 0,
      sent_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT fk_msg_driver FOREIGN KEY (driver_id) REFERENCES drivers (id) ON DELETE CASCADE
    ) ENGINE=InnoDB`
  );

  await db.query(
    `CREATE TABLE IF NOT EXISTS driver_job_status_events (
      id INT AUTO_INCREMENT PRIMARY KEY,
      trip_id INT NOT NULL,
      driver_id INT DEFAULT NULL,
      status VARCHAR(40) NOT NULL,
      reason TEXT DEFAULT NULL,
      source ENUM('driver','dispatch','admin','system') NOT NULL DEFAULT 'driver',
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_driver_job_status_trip (trip_id, created_at),
      CONSTRAINT fk_driver_job_status_trip FOREIGN KEY (trip_id) REFERENCES trips (id) ON DELETE CASCADE,
      CONSTRAINT fk_driver_job_status_driver FOREIGN KEY (driver_id) REFERENCES drivers (id) ON DELETE SET NULL
    ) ENGINE=InnoDB`
  );

  await db.query(
    `CREATE TABLE IF NOT EXISTS job_stops (
      id INT AUTO_INCREMENT PRIMARY KEY,
      trip_id INT NOT NULL,
      stop_order INT NOT NULL DEFAULT 1,
      stop_type ENUM('pickup','delivery','waypoint') NOT NULL DEFAULT 'delivery',
      address TEXT NOT NULL,
      contact_name VARCHAR(120) DEFAULT NULL,
      contact_phone VARCHAR(30) DEFAULT NULL,
      planned_arrival DATETIME DEFAULT NULL,
      planned_departure DATETIME DEFAULT NULL,
      actual_arrival DATETIME DEFAULT NULL,
      actual_departure DATETIME DEFAULT NULL,
      status ENUM('pending','arrived','completed','skipped') NOT NULL DEFAULT 'pending',
      notes TEXT DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_job_stops_trip (trip_id),
      CONSTRAINT fk_driver_job_stops_trip FOREIGN KEY (trip_id) REFERENCES trips (id) ON DELETE CASCADE
    ) ENGINE=InnoDB`
  );
  await addColumnIfMissing("job_stops", "planned_departure", "DATETIME DEFAULT NULL");
  await addColumnIfMissing("job_stops", "actual_departure", "DATETIME DEFAULT NULL");

  await ensureJobGoodsSchema();
  driverOpsSchemaReady = true;
}

// `conn` must be the open transaction when called from a job action that has locked the trip row: an
// insert from another connection would wait on that lock (the alert links to the trip) and time out.
async function createControlRoomAlert({ title, description, severity = "medium", driverId = null, tripId = null, vehicleId = null }, conn = db) {
  const code = `DRV-${Date.now().toString().slice(-8)}-${Math.floor(Math.random() * 90 + 10)}`;
  await conn.query(
    `INSERT INTO control_room_alerts
       (alert_code, module_name, severity, title, description, trip_id, driver_id, vehicle_id, alert_status, owner_name)
     VALUES (?, 'alerts', ?, ?, ?, ?, ?, ?, 'open', 'Control room')`,
    [
      code,
      severity,
      title.slice(0, 160),
      description.slice(0, 255),
      tripId,
      driverId,
      vehicleId
    ]
  );
}

function getSessionUserId(req) {
  const token = req.headers["x-session-token"];
  const userId = req.headers["x-session-user-id"] || req.query.userId || req.body?.userId;
  const role = req.headers["x-session-role"];
  const verified = verifySessionToken(token);
  if (verified?.id && verified.role === "driver") return verified.id;
  if (process.env.ALLOW_LEGACY_DRIVER_USER_ID === "true" && role === "driver") return userId;
  return null;
}

async function hasActiveShift(driverId) {
  const [[active]] = await db.query(
    `SELECT id FROM driver_shifts WHERE driver_id=? AND status='active' LIMIT 1`,
    [driverId]
  );
  return Boolean(active);
}

async function hasClearWalkaround(driverId, tripId) {
  const [[walkaround]] = await db.query(
    `SELECT id FROM driver_walkarounds
     WHERE driver_id=? AND all_clear=1 AND (trip_id=? OR trip_id IS NULL)
     ORDER BY checked_at DESC LIMIT 1`,
    [driverId, tripId || null]
  );
  return Boolean(walkaround);
}

async function getDriverFromSession(req) {
  const userId = getSessionUserId(req);
  if (!userId) return null;

  const [[driver]] = await db.query(
    `SELECT d.*, u.name as user_name, u.email
     FROM drivers d
     LEFT JOIN users u ON d.user_id = u.id
     WHERE d.user_id = ?`,
    [userId]
  );
  // Archived drivers keep their history but lose the driver app.
  if (!driver || driver.archived_at) return null;
  return driver;
}

function mapDriverJob(row, stops = [], goods = [], handover = null) {
  const status = !row.driver_job_status || row.driver_job_status === "offered" ? "accepted" : row.driver_job_status;
  const primaryDropStatus = row.primary_drop_status || (status === "delivered" ? "completed" : "pending");
  const pickup = row.pickup_address || row.origin_hub || "Pickup TBD";
  const drop = row.drop_address || row.destination_hub || "Drop TBD";
  const navStops = [pickup, drop, ...stops.map(stop => stop.address).filter(Boolean)];
  const navQuery = encodeURIComponent(navStops.filter(Boolean).join(" to "));
  const customerName = row.customer_name || row.client_name || "Customer TBD";
  const customerPhone = row.cust_phone || row.client_phone || "—";
  const pickupPostcode = extractPostcode(pickup);
  const lastStopId = stops.length ? stops[stops.length - 1].id : null;
  const jobIsPastPickup = ["loaded", "in_transit", "arrived_drop", "delivered"].includes(status);
  const jobIsAtDrop = ["arrived_drop", "delivered"].includes(status);
  const primaryDropSkipped = primaryDropStatus === "skipped";
  const primaryDropDone = primaryDropSkipped || primaryDropStatus === "completed" || status === "delivered";
  const route = describeRoute(row, stops);
  const nextOpen = route.find(point => point.stop && point.kind !== "return" && !["completed", "skipped"].includes(point.stop.status));
  const displayStatusLabel = status === "arrived_drop" && primaryDropDone && nextOpen
    ? `Going to ${nextOpen.label}`
    : status === "arrived_drop" && !primaryDropDone && route[1].kind === "load" ? `At ${route[1].label}` : driverStatusLabel[status] || status;
  // What the driver does at a point: goods to unload and load there, and whether a proof of delivery is needed.
  // Apps from before goods lines ignore these fields and ask for a proof everywhere, which is still accepted.
  const work = (key, kind) => ({ kind, needsPod: kind === "drop", goods: goodsForDriver(goods, key) });
  // "arrival" / "departure" show the actual time, or the planned one when there is none yet; older apps read them.
  // The planned* / actual* fields keep the two apart (null when not known), so the app can show both.
  const pointTimes = buildJobPoints(row, stops).map(point => ({
    plannedArrival: point.plannedArrival ? fmtDateTime(point.plannedArrival) : null,
    plannedDeparture: point.plannedDeparture ? fmtDateTime(point.plannedDeparture) : null,
    actualArrival: point.actualArrival ? fmtDateTime(point.actualArrival) : null,
    actualDeparture: point.actualDeparture ? fmtDateTime(point.actualDeparture) : null
  }));
  const routePoints = [
    {
      id: "pickup",
      type: "pickup",
      ...work("pickup", "pickup"),
      label: "Pickup",
      address: pickup,
      arrival: fmtDateTime(row.pickup_arrived_at || row.planned_departure),
      departure: fmtDateTime(row.actual_departure || row.loading_done_time || row.planned_departure),
      status: jobIsPastPickup ? "completed" : ["arrived_pickup", "loaded"].includes(status) ? "arrived" : "pending",
      statusLabel: jobIsPastPickup ? "Completed" : ["arrived_pickup", "loaded"].includes(status) ? "At pickup" : "Pending",
      contactName: row.cust_contact || "—",
      contactPhone: customerPhone,
      notes: row.special_instructions || "—"
    },
    {
      id: "drop-1",
      type: "drop",
      ...work("drop-1", route[1].kind),
      label: route[1].label,
      address: drop,
      arrival: fmtDateTime(row.primary_drop_arrived_at || row.calculated_arrival || row.eta),
      departure: fmtDateTime(row.primary_drop_departed_at || (primaryDropDone ? row.primary_drop_completed_at || row.calculated_unload_end : row.calculated_unload_end)),
      status: primaryDropSkipped ? "skipped" : primaryDropDone ? "completed" : jobIsAtDrop ? "arrived" : "pending",
      statusLabel: primaryDropSkipped ? (route[1].kind === "load" ? "Not collected" : "Not delivered") : primaryDropDone ? "Completed" : jobIsAtDrop ? "At drop" : "Pending",
      isPrimaryDrop: true,
      contactName: row.cust_contact || "—",
      contactPhone: customerPhone,
      notes: row.dispatcher_notes || row.special_instructions || "—"
    },
    ...route.slice(2).map(({ stop, kind, key, label }) => ({
      id: stop.id,
      stopId: stop.id,
      type: kind === "return" ? "return" : "drop",
      ...work(key, kind),
      label,
      address: stop.address || "—",
      arrival: fmtDateTime(stop.actual_arrival || stop.planned_arrival),
      departure: fmtDateTime(stop.actual_departure || stop.planned_departure),
      status: stop.status || "pending",
      statusLabel: stop.status === "skipped" && kind === "drop" ? "Not delivered" : stop.status === "skipped" && kind === "load" ? "Not collected" : stopStatusLabel[stop.status] || "Pending",
      isReturnPoint: isReturnStop(stop, pickupPostcode, lastStopId),
      contactName: stop.contact_name || "—",
      contactPhone: stop.contact_phone || "—",
      notes: stop.notes || "—"
    }))
  ].map((point, index) => ({ ...point, ...pointTimes[index] }));

  return {
    id: row.id,
    code: row.trip_code,
    reference: row.reference || "—",
    loadId: row.load_id || "—",
    status,
    statusLabel: displayStatusLabel,
    statusTone: driverStatusTone[status] || "neutral",
    dispatchStatus: row.dispatch_status,
    priority: row.priority_level,
    customer: {
      name: customerName,
      contact: row.cust_contact || "—",
      phone: customerPhone,
      email: row.cust_email || "—"
    },
    route: {
      from: row.origin_hub || pickup,
      to: row.destination_hub || drop,
      pickupAddress: pickup,
      dropAddress: drop,
      navigationUrl: `https://www.google.com/maps/dir/?api=1&travelmode=driving&query=${navQuery}`
    },
    schedule: {
      plannedDate: dateTimeKey(row.planned_departure).slice(0, 10) || null,
      plannedDeparture: fmtDateTime(row.planned_departure),
      eta: fmtDateTime(row.eta),
      dockWindow: row.dock_window || "—",
      actualDeparture: fmtDateTime(row.actual_departure),
      actualArrival: fmtDateTime(row.actual_arrival)
    },
    vehicle: row.registration_number ? `${row.registration_number} · ${row.model_name || row.truck_type || "Vehicle"}` : "Unassigned",
    trailer: row.trailer_code ? `${row.trailer_code} · ${row.trailer_type || "Trailer"}` : "No trailer assigned",
    load: {
      type: row.load_type || "general",
      weight: row.load_weight_kg ? `${row.load_weight_kg} kg` : "—",
      description: row.load_description || "—"
    },
    podStatus: row.pod_status,
    // Tells the driver app it can send a POD, or a failure, for each drop separately.
    perDropPod: true,
    // The trip was handed to this driver after it started: where to meet and what they take over.
    handover: handover ? { id: handover.id, meetingPlace: handover.meeting_place || "", at: fmtDateTime(handover.created_at) } : null,
    deliveryNotes: row.delivery_notes || "",
    routePoints,
    stops: stops.map((stop, index) => ({
      id: stop.id,
      order: stop.stop_order || index + 1,
      type: stop.stop_type || "stop",
      label: `${(stop.stop_type || "Stop").replace("_", " ")} ${stop.stop_order || index + 1}`,
      address: stop.address || "—",
      contactName: stop.contact_name || "—",
      contactPhone: stop.contact_phone || "—",
      plannedArrival: fmtDateTime(stop.planned_arrival),
      plannedDeparture: fmtDateTime(stop.planned_departure),
      actualArrival: fmtDateTime(stop.actual_arrival),
      actualDeparture: fmtDateTime(stop.actual_departure),
      notes: stop.notes || "—",
      status: stop.status || "pending",
      statusLabel: stopStatusLabel[stop.status] || "Pending",
      isReturnPoint: isReturnStop(stop, pickupPostcode, lastStopId)
    }))
  };
}

const stopStatusLabel = {
  pending: "Pending",
  arrived: "Arrived",
  completed: "Completed",
  skipped: "Skipped"
};

function extractPostcode(value) {
  const text = String(value || "").toUpperCase().replace(/\s+/g, " ");
  const match = text.match(/\b([A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2})\b/);
  return match ? match[1].replace(/\s+/g, "") : "";
}

// Every point after the collection that the driver has to deal with, numbered like the office screens.
// The way back to the yard is not one of them.
async function loadDrops(conn, job) {
  const [stops] = await conn.query(`SELECT id, stop_type, address, status, actual_arrival FROM job_stops WHERE trip_id=? ORDER BY stop_order ASC`, [job.id]);
  return describeRoute(job, stops).slice(1).filter(point => point.kind !== "return").map(({ key, kind, label, stop }) => stop
    ? { key, kind, label, stopId: stop.id, status: stop.status, arrivedAt: stop.actual_arrival }
    : { key, kind, label, status: job.primary_drop_status || "pending", arrivedAt: job.primary_drop_arrived_at });
}

function combineEtaDateAndTime(value, job) {
  const raw = String(value || "").trim();
  const timeOnlyMatch = raw.match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  if (!timeOnlyMatch) return isDateTimeKey(raw) ? dateTimeKey(raw) : "";

  // A time without a date is ambiguous for overnight jobs. Require full UK input.
  return "";
}

async function getDriverJobs(driverId) {
  const [rows] = await db.query(
    `SELECT t.*,
            c.company_name as customer_name, c.contact_name as cust_contact, c.phone as cust_phone, c.email as cust_email,
            r.origin_hub, r.destination_hub,
            v.registration_number, v.model_name, v.truck_type,
            tr.trailer_code, tr.registration_number AS trailer_registration, tr.trailer_type
     FROM trips t
     LEFT JOIN customers c ON t.customer_id = c.id
     LEFT JOIN routes r ON t.route_id = r.id
     LEFT JOIN vehicles v ON t.vehicle_id = v.id
     LEFT JOIN trailers tr ON t.trailer_id = tr.id
     WHERE t.driver_id = ? AND t.deleted_at IS NULL
     ORDER BY COALESCE(t.planned_departure, t.created_at) ASC`,
    [driverId]
  );
  if (!rows.length) return [];

  const tripIds = rows.map((row) => row.id);
  const [stops] = await db.query(
    `SELECT * FROM job_stops WHERE trip_id IN (?) ORDER BY trip_id ASC, stop_order ASC`,
    [tripIds]
  );
  const stopsByTrip = new Map();
  for (const stop of stops) {
    const list = stopsByTrip.get(stop.trip_id) || [];
    list.push(stop);
    stopsByTrip.set(stop.trip_id, list);
  }

  const goods = await goodsByTrip(db, tripIds);
  const handovers = await handoversByTrip(db, tripIds);
  const waiting = row => (handovers.get(Number(row.id)) || []).filter(item => !item.accepted_at && Number(item.to_driver_id) === Number(driverId)).pop();
  await ensureHistorySchema();
  const reasons = await lateReasons(db, tripIds);
  return rows.map((row) => {
    const mine = stopsByTrip.get(row.id) || [];
    const late = lateToExplain({ trip: row, points: buildJobPoints(row, mine) }, reasons.get(Number(row.id)));
    // `late.ask`: the app asks why. Only where and how much; what the office wrote is not sent.
    return { ...mapDriverJob(row, mine, goods.get(Number(row.id)) || [], waiting(row)), late: late && { pointId: late.key, label: late.key === "pickup" ? "Pickup" : late.label, mins: late.mins, ask: late.ask } };
  });
}

// GET /api/drivers/me/panel?userId=:userId
exports.getMyDriverPanel = async (req, res) => {
  try {
    await ensureDriverOpsSchema();

    const driver = await getDriverFromSession(req);
    if (!driver) {
      return res.status(404).json({ message: "Driver profile not linked to this login." });
    }

    const jobs = await attachJobCoordinates(await getDriverJobs(driver.id));
    const todayKey = ukNowDateTimeKey().slice(0, 10);
    const todayJobs = jobs.filter((job) => job.schedule.plannedDate === todayKey);
    const upcomingJobs = jobs.filter((job) => {
      if (!job.schedule.plannedDate) return false;
      return job.schedule.plannedDate > todayKey;
    });
    // Forward planning: a driver can hold several jobs, so the one already in progress comes first,
    // then the earliest one not finished yet.
    const inProgress = ["arrived_pickup", "loaded", "in_transit", "arrived_drop"];
    const activeJob = jobs.find((job) => inProgress.includes(job.status))
      || jobs.find((job) => !["delivered", "failed_delivery", "declined"].includes(job.status)) || jobs[0] || null;

    const [[activeShift]] = await db.query(
      `SELECT * FROM driver_shifts WHERE driver_id = ? AND status='active' ORDER BY shift_start DESC LIMIT 1`,
      [driver.id]
    );

    const [expenses] = await db.query(
      `SELECT e.*, t.trip_code
       FROM driver_expenses e
       LEFT JOIN trips t ON e.trip_id = t.id
       WHERE e.driver_id = ?
       ORDER BY e.expense_at DESC LIMIT 8`,
      [driver.id]
    );

    const [defectHistory] = await db.query(
      `SELECT dr.id, dr.defect_type, dr.severity, dr.status, dr.reported_at, v.registration_number
       FROM defect_reports dr
       LEFT JOIN vehicles v ON dr.vehicle_id = v.id
       WHERE dr.driver_id = ?
       ORDER BY dr.reported_at DESC LIMIT 5`,
      [driver.id]
    );

    const [shiftHistory] = await db.query(
      `SELECT id, shift_start, shift_end, total_hours, status
       FROM driver_shifts WHERE driver_id=? ORDER BY shift_start DESC LIMIT 6`,
      [driver.id]
    );

    const [[latestWalkaround]] = await db.query(
      `SELECT id, all_clear, issues, checked_at FROM driver_walkarounds WHERE driver_id=? ORDER BY checked_at DESC LIMIT 1`,
      [driver.id]
    );

    const docWarnings = [];
    function pushWarn(label, dateStr) {
      const days = daysUntil(dateStr);
      if (days !== null && days < 90) {
        docWarnings.push({ label, days, tone: days < 30 ? "danger" : "warning", expiry: fmtDate(dateStr) });
      }
    }
    pushWarn("Driving Licence", driver.license_expiry);
    pushWarn("Medical Certificate", driver.medical_expiry);
    pushWarn("CPC Card", driver.cpc_expiry);
    pushWarn("Tacho Card", driver.tacho_card_expiry);

    const [driverDocRows] = await db.query(
      `SELECT document_type, expiry_date FROM driver_documents WHERE driver_id=?`,
      [driver.id]
    );
    for (const doc of driverDocRows) pushWarn(doc.document_type, doc.expiry_date);

    const podHistory = jobs
      .filter(j => j.status === "delivered")
      .slice(0, 5)
      .map(j => ({ id: j.id, code: j.code, to: j.route.to, podStatus: j.podStatus, notes: j.deliveryNotes }));

    res.json({
      header: {
        badge: "Driver panel",
        title: `Welcome, ${driver.full_name || driver.user_name || "Driver"}`,
        description: "Today duties, assigned jobs, route details, status updates, POD, shifts, expenses, and defect reports."
      },
      highlights: [
        "Drivers see only their assigned jobs and contact details.",
        "Job status updates sync back to dispatch and tracking.",
        "POD, shift, fuel expense, and defect reports are ready from the browser."
      ],
      stats: [
        { label: "Today's duties", value: todayJobs.length, description: "Jobs planned for the current date.", change: activeShift ? "Shift active" : "Shift not started", tone: activeShift ? "success" : "warning" },
        { label: "Upcoming jobs", value: upcomingJobs.length, description: "Future assigned work in the queue.", change: "Driver assignment view", tone: "neutral" },
        { label: "Active job", value: activeJob ? activeJob.code : "—", description: activeJob ? `${activeJob.route.from} to ${activeJob.route.to}` : "No active job assigned.", change: activeJob ? activeJob.statusLabel : "Waiting dispatch", tone: activeJob?.statusTone || "neutral" },
        { label: "Pending POD", value: jobs.filter(j => j.podStatus !== "verified" && j.status === "delivered").length, description: "Delivered jobs awaiting proof verification.", change: "Signature/photo supported", tone: "warning" }
      ],
      driver: {
        id: driver.id,
        name: driver.full_name,
        phone: driver.phone,
        email: driver.email,
        employeeCode: driver.employee_code,
        homeDepot: driver.home_depot,
        shiftStatus: driver.shift_status,
        complianceStatus: driver.compliance_status
      },
      shift: activeShift ? {
        id: activeShift.id,
        status: activeShift.status,
        startedAt: fmtDateTime(activeShift.shift_start)
      } : null,
      activeJob,
      jobs,
      todayJobs,
      upcomingJobs,
      statusFlow: driverStatusFlow.map((value) => ({ value, label: driverStatusLabel[value] })),
      expenses: expenses.map((e) => ({
        id: e.id,
        type: e.expense_type,
        amount: fmtAmount(e.amount_gbp),
        note: e.notes || "—",
        jobCode: e.trip_code || "No job linked",
        at: fmtDateTime(e.expense_at)
      })),
      docWarnings,
      defectHistory: defectHistory.map(d => ({
        id: d.id,
        type: d.defect_type,
        severity: d.severity,
        status: d.status,
        vehicle: d.registration_number || "—",
        at: fmtDateTime(d.reported_at)
      })),
      shiftHistory: shiftHistory.slice(1, 6).map(s => ({
        id: s.id,
        start: fmtDateTime(s.shift_start),
        end: fmtDateTime(s.shift_end),
        hours: s.total_hours ? `${parseFloat(s.total_hours).toFixed(1)}h` : "—",
        status: s.status
      })),
      latestWalkaround: latestWalkaround ? {
        allClear: Boolean(latestWalkaround.all_clear),
        issues: latestWalkaround.issues,
        at: fmtDateTime(latestWalkaround.checked_at)
      } : null,
      podHistory
    });
  } catch (err) {
    res.status(500).json({ message: "Driver panel error", error: err.message });
  }
};

// PATCH /api/drivers/me/jobs/:jobId/status
exports.updateMyJobStatus = async (req, res) => {
  const db = req.jobConnection;
  const emitJobUpdate = payload => req.jobEvents.push(payload);
  try {
    await ensureDriverOpsSchema();
    const driver = await getDriverFromSession(req);
    if (!driver) return res.status(404).json({ message: "Driver profile not linked to this login." });

    const { jobId } = req.params;
    const { status, reason } = req.body;
    if (!driverStatusFlow.includes(status)) {
      return res.status(400).json({ message: "Invalid driver job status." });
    }
    if (status === "declined") {
      return res.status(409).json({ message: "Assigned jobs cannot be declined. Message dispatch if you cannot do this job." });
    }

    const [[job]] = await db.query(
      `SELECT t.id, t.vehicle_id, t.trailer_id, t.dispatch_status, t.driver_job_status, t.primary_drop_status, t.pickup_address, r.origin_hub
       FROM trips t
       LEFT JOIN routes r ON r.id = t.route_id
       WHERE t.id = ? AND t.driver_id = ? AND t.deleted_at IS NULL`,
      [jobId, driver.id]
    );
    if (!job) return res.status(404).json({ message: "Assigned job not found." });

    const currentStatus = job.driver_job_status || "accepted";
    if (['completed','blocked','cancelled','failed'].includes(job.dispatch_status)) return res.status(409).json({ message: 'This job is closed or blocked. Dispatch must reopen it.' });
    if (status === "delivered") {
      return res.status(400).json({ message: "Submit POD with signature/photo to mark the job delivered." });
    }
    if (["loaded", "in_transit"].includes(status) && !job.vehicle_id) {
      return res.status(409).json({ message: "No truck is assigned to this job. Ask dispatch to assign a truck before loading." });
    }
    if (!statusTransitions[currentStatus]?.has(status) && status !== currentStatus) {
      return res.status(409).json({ message: `Cannot move job from ${driverStatusLabel[currentStatus] || currentStatus} to ${driverStatusLabel[status] || status}.` });
    }
    if (!["accepted", "declined", currentStatus].includes(status) && !(await hasActiveShift(driver.id))) {
      return res.status(400).json({ message: "Start your shift before updating job progress." });
    }
    const at = await jobEventTime(db, req, job.id);
    const changedStatus = status !== currentStatus;
    const updates = ["driver_job_status=?"];
    const values = [status];
    let dispatchStatus = null;

    if (status === "offered") dispatchStatus = "planned";
    if (["accepted", "arrived_pickup"].includes(status)) dispatchStatus = "planned";
    if (status === "loaded") dispatchStatus = "loading";
    if (["in_transit", "arrived_drop"].includes(status)) dispatchStatus = "active";
    if (status === "delivered") dispatchStatus = "completed";
    if (status === "failed_delivery") dispatchStatus = "blocked";
    if (status === "declined") dispatchStatus = "blocked";

    // Truck, trailer and driver must still be legal when the job starts. Drivers cannot override;
    // the office can approve an override, which is then remembered on the job.
    if (["loading", "active"].includes(dispatchStatus) && !["loading", "active"].includes(job.dispatch_status)) {
      const startBlock = await checkJobStartable(db, req, job.id, { allowOverride: false });
      if (startBlock) return res.status(startBlock.status).json(startBlock.body);
      const busyNow = await require("../utils/scheduleConflicts").checkNotBusyNow(db, { ...job, driver_id: driver.id }, job.id);
      if (busyNow) return res.status(busyNow.status).json(busyNow.body);
    }
    if (dispatchStatus) {
      updates.push("dispatch_status=?");
      values.push(dispatchStatus);
    }
    if (status === "in_transit") {
      updates.push("actual_departure=COALESCE(actual_departure, ?)");
      values.push(at);
    }
    if (status === "arrived_drop") {
      updates.push("primary_drop_arrived_at=COALESCE(primary_drop_arrived_at, ?)", "primary_drop_status=IF(primary_drop_status IN ('completed','skipped'),primary_drop_status,'arrived')");
      values.push(at);
    }
    if (status === "delivered") {
      updates.push("actual_arrival=COALESCE(actual_arrival, ?)", "pod_status='uploaded'");
      values.push(at);
    }
    if (status === "failed_delivery") {
      updates.push("failed_delivery_reason=?");
      values.push(reason || null);
    }
    if (status === "declined") {
      updates.push("failed_delivery_reason=?");
      values.push(reason || "Driver declined the job.");
    }

    values.push(jobId, driver.id);
    await db.query(`UPDATE trips SET ${updates.join(", ")} WHERE id=? AND driver_id=?`, values);

    if (changedStatus) {
      await db.query(
        `INSERT INTO driver_job_status_events (trip_id, driver_id, status, reason, source, created_at)
         VALUES (?, ?, ?, ?, 'driver', ?)`,
        [jobId, driver.id, status, reason || null, at]
      );
    }

    if (job.vehicle_id && dispatchStatus) {
      const vehicleStatus = dispatchStatus === "active" ? "in_transit" : dispatchStatus === "completed" || dispatchStatus === "blocked" ? "available" : "planned";
      await setVehicleStatus(db, job.vehicle_id, vehicleStatus, jobId);
    }
    if (job.trailer_id && dispatchStatus) await setTrailerStatus(db, job.trailer_id, ['active','loading'].includes(dispatchStatus) ? 'in_use' : ['blocked','completed'].includes(dispatchStatus) ? 'available' : 'planned', jobId);

    if (status === "failed_delivery" || status === "declined") {
      await createControlRoomAlert({
        title: status === "declined" ? "Job declined by driver" : "Failed delivery reported",
        description: reason || (status === "declined" ? "Driver declined an assigned job from the driver panel." : "Driver marked a delivery as failed from the driver panel."),
        severity: "high",
        driverId: driver.id,
        tripId: jobId,
        vehicleId: job.vehicle_id || null
      }, db);
    }

    emitJobUpdate({ jobId: Number(jobId), source: "driver-status", status, dispatchStatus });

    res.json({ message: "Driver job status updated.", status });
  } catch (err) {
    res.status(500).json({ message: "Driver status update error", error: err.message });
  }
};

// POST /api/drivers/me/jobs/:jobId/pod
exports.submitMyProofOfDelivery = async (req, res) => {
  const db = req.jobConnection;
  const emitJobUpdate = payload => req.jobEvents.push(payload);
  try {
    await ensureDriverOpsSchema();
    const driver = await getDriverFromSession(req);
    if (!driver) return res.status(404).json({ message: "Driver profile not linked to this login." });

    const { jobId } = req.params;
    const { signatureData, photoData, deliveryNotes } = req.body;
    if (!signatureData && !photoData) {
      return res.status(400).json({ message: "POD signature or delivery photo is required." });
    }
    const evidenceIssue = podEvidenceIssue({ signatureData, photoData });
    if (evidenceIssue) return res.status(400).json(evidenceIssue);
    const [[job]] = await db.query(
      `SELECT t.id, t.vehicle_id, t.trailer_id, t.dispatch_status, t.driver_job_status, t.primary_drop_status, t.primary_drop_arrived_at, t.pickup_address, r.origin_hub
       FROM trips t
       LEFT JOIN routes r ON r.id = t.route_id
       WHERE t.id = ? AND t.driver_id = ? AND t.deleted_at IS NULL`,
      [jobId, driver.id]
    );
    if (!job) return res.status(404).json({ message: "Assigned job not found." });
    if (["failed_delivery", "declined"].includes(job.driver_job_status) || ['blocked','cancelled','failed','completed'].includes(job.dispatch_status)) {
      return res.status(409).json({ message: "POD cannot be submitted for a failed or declined job." });
    }
    const pickupPostcode = extractPostcode(job.pickup_address || job.origin_hub);
    const [[lastStop]] = await db.query(
      `SELECT id, address, stop_type FROM job_stops WHERE trip_id=? ORDER BY stop_order DESC LIMIT 1`,
      [jobId]
    );
    const [openStops] = await db.query(
      `SELECT id, address, stop_type FROM job_stops
       WHERE trip_id=? AND status NOT IN ('completed','skipped')
       ORDER BY stop_order ASC`,
      [jobId]
    );
    const incompleteDeliveryStops = openStops.filter(stop => !isReturnStop(stop, pickupPostcode, lastStop?.id || null));
    if (incompleteDeliveryStops.length > 0) {
      return res.status(400).json({ message: `Complete ${incompleteDeliveryStops.length} delivery stop(s) before submitting POD.` });
    }
    if (!['arrived','completed','skipped'].includes(job.primary_drop_status)) return res.status(409).json({ message: 'Record arrival at Drop 1 before submitting POD.' });
    if (!(await hasActiveShift(driver.id))) return res.status(409).json({ message: 'Start your shift before submitting POD.' });
    const at = await jobEventTime(db, req, job.id);
    if (!["completed", "skipped"].includes(job.primary_drop_status)) {
      await db.query(
        `UPDATE trips
         SET primary_drop_status='completed',
             primary_drop_completed_at=COALESCE(primary_drop_completed_at, ?)
         WHERE id=? AND driver_id=?`,
        [at, jobId, driver.id]
      );
    }
    // Older app versions could reach Drop 1 without stamping its arrival; recover it from the status event.
    if (!job.primary_drop_arrived_at) {
      const [[arrivedEvent]] = await db.query(
        `SELECT created_at FROM driver_job_status_events WHERE trip_id=? AND status='arrived_drop' ORDER BY created_at ASC, id ASC LIMIT 1`,
        [jobId]
      );
      if (arrivedEvent) await db.query(`UPDATE trips SET primary_drop_arrived_at=COALESCE(primary_drop_arrived_at, ?) WHERE id=?`, [dateTimeKey(arrivedEvent.created_at), jobId]);
    }
    const [[lastArrival]] = await db.query(`SELECT actual_arrival FROM job_stops WHERE trip_id=? AND stop_type='delivery' AND status='completed' ORDER BY stop_order DESC LIMIT 1`, [jobId]);
    await db.query(
      `UPDATE trips
       SET pod_signature_data=?, pod_photo_data=?, delivery_notes=?, pod_status='uploaded', driver_job_status='delivered', dispatch_status='completed', actual_arrival=COALESCE(actual_arrival, ?)
       WHERE id=? AND driver_id=?`,
      [signatureData || null, photoData || null, deliveryNotes || null, lastArrival?.actual_arrival || job.primary_drop_arrived_at || null, jobId, driver.id]
    );
    if (job.driver_job_status !== "delivered") {
      await db.query(
        `INSERT INTO driver_job_status_events (trip_id, driver_id, status, reason, source, created_at)
         VALUES (?, ?, 'delivered', ?, 'driver', ?)`,
        [jobId, driver.id, deliveryNotes || null, at]
      );
    }
    if (job.vehicle_id) {
      await releaseVehicle(db, job.vehicle_id, jobId);
    }
    if (job.trailer_id) await releaseTrailer(db, job.trailer_id, jobId);

    await snapshotCostSettings(db, jobId);

    emitJobUpdate({ jobId: Number(jobId), source: "driver-pod", status: "delivered", dispatchStatus: "completed" });

    res.json({ message: "Proof of delivery submitted." });
  } catch (err) {
    res.status(500).json({ message: "POD submit error", error: err.message });
  }
};

// POST /api/drivers/me/shift/start
exports.startMyShift = async (req, res) => {
  try {
    await ensureDriverOpsSchema();
    const driver = await getDriverFromSession(req);
    if (!driver) return res.status(404).json({ message: "Driver profile not linked to this login." });

    const [[active]] = await db.query(`SELECT id FROM driver_shifts WHERE driver_id=? AND status='active' LIMIT 1`, [driver.id]);
    if (active) return res.json({ message: "Shift already active.", id: active.id });

    // A start tapped without signal keeps its own time, but never overlaps the previous shift.
    const [[previous]] = await db.query(`SELECT MAX(shift_end) AS last_end FROM driver_shifts WHERE driver_id=?`, [driver.id]);
    const tappedAt = tapTimeKey(req.body.occurredAt) || ukNowDateTimeKey();
    const lastEnd = dateTimeKey(previous?.last_end);
    const startedAt = lastEnd > tappedAt && lastEnd <= ukNowDateTimeKey() ? lastEnd : tappedAt;

    const [result] = await db.query(
      `INSERT INTO driver_shifts (driver_id, shift_start, status, start_note) VALUES (?, ?, 'active', ?)`,
      [driver.id, startedAt, req.body.note || null]
    );
    await db.query(`UPDATE drivers SET shift_status='ready' WHERE id=?`, [driver.id]);
    res.status(201).json({ message: "Shift started.", id: result.insertId });
  } catch (err) {
    res.status(500).json({ message: "Shift start error", error: err.message });
  }
};

// POST /api/drivers/me/shift/end
exports.endMyShift = async (req, res) => {
  try {
    await ensureDriverOpsSchema();
    const driver = await getDriverFromSession(req);
    if (!driver) return res.status(404).json({ message: "Driver profile not linked to this login." });

    const [[active]] = await db.query(`SELECT id, shift_start FROM driver_shifts WHERE driver_id=? AND status='active' ORDER BY shift_start DESC LIMIT 1`, [driver.id]);
    if (!active) return res.status(400).json({ message: "No active shift found." });

    // Shift times are UK wall-clock values, like every other operational timestamp.
    const tappedAt = tapTimeKey(req.body.occurredAt);
    const shiftEnd = tappedAt && tappedAt >= dateTimeKey(active.shift_start) ? tappedAt : ukNowDateTimeKey();
    const shiftMins = Math.max(0, wallMinutesBetween(active.shift_start, shiftEnd) ?? 0);
    await db.query(
      `UPDATE driver_shifts
       SET shift_end=?, total_hours=?, status='completed', end_note=?
       WHERE id=? AND driver_id=?`,
      [shiftEnd, Math.round(shiftMins / 60 * 100) / 100, req.body.note || null, active.id, driver.id]
    );
    await db.query(`UPDATE drivers SET shift_status='rest' WHERE id=?`, [driver.id]);
    res.json({ message: "Shift ended." });
  } catch (err) {
    res.status(500).json({ message: "Shift end error", error: err.message });
  }
};

// POST /api/drivers/me/expenses
exports.createMyExpense = async (req, res) => {
  try {
    await ensureDriverOpsSchema();
    const driver = await getDriverFromSession(req);
    if (!driver) return res.status(404).json({ message: "Driver profile not linked to this login." });

    const { tripId, expenseType, amount, fuelLitres, notes, receiptData } = req.body;
    const allowedCategory = ["fuel", "toll", "parking", "repair", "meal", "other"].includes(expenseType) ? expenseType : "other";
    const fuelLitresValue = Number(fuelLitres);
    // Fuel: what the receipt says when the driver typed it, otherwise litres at the Fuel price from Settings.
    const typedAmount = Number(amount);
    const fuelPriced = allowedCategory === "fuel" && !(Number.isFinite(typedAmount) && typedAmount > 0);
    const amountValue = fuelPriced ? Math.round(fuelLitresValue * settingNumber("fuel_price_per_litre") * 100) / 100 : typedAmount;
    if (allowedCategory === "fuel" && (!Number.isFinite(fuelLitresValue) || fuelLitresValue <= 0)) {
      return res.status(400).json({ message: "Fuel litres are required." });
    }
    if (allowedCategory !== "fuel" && (!Number.isFinite(amountValue) || amountValue <= 0)) {
      return res.status(400).json({ message: "A valid expense amount is required." });
    }
    if (tripId) {
      const [[trip]] = await db.query(`SELECT id FROM trips WHERE id=? AND driver_id=?`, [tripId, driver.id]);
      if (!trip) return res.status(404).json({ message: "Assigned trip not found for this expense." });
    }

    const receiptProblem = receiptIssue(receiptData);
    if (receiptProblem) return res.status(400).json({ field: "receiptData", message: receiptProblem });

    const finalNotes = allowedCategory === "fuel"
      ? [`Fuel litres: ${fuelLitresValue}`, fuelPriced ? `Priced at £${settingNumber("fuel_price_per_litre")} per litre from Settings` : "", notes || ""].filter(Boolean).join(". ")
      : notes || null;

    const [result] = await db.query(
      `INSERT INTO driver_expenses
         (driver_id, trip_id, expense_type, amount_gbp, notes, receipt_data, expense_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [driver.id, tripId || null, allowedCategory, amountValue, finalNotes, receiptData || null, ukNowDateTimeKey()]
    );
    await createControlRoomAlert({
      title: `Driver expense submitted`,
      description: allowedCategory === "fuel"
        ? `${driver.full_name} submitted fuel entry for ${fuelLitresValue} litres (£${amountValue.toFixed(2)}${fuelPriced ? ", at the Settings price" : ""}).`
        : `${driver.full_name} submitted ${allowedCategory} expense for £${amountValue.toFixed(2)}.`,
      severity: "medium",
      driverId: driver.id,
      tripId: tripId || null
    });
    res.status(201).json({ message: "Expense saved and sent to admin.", id: result.insertId });
  } catch (err) {
    res.status(500).json({ message: "Expense create error", error: err.message });
  }
};

// POST /api/drivers/me/defects
exports.createMyDefectReport = async (req, res) => {
  try {
    await ensureDriverOpsSchema();
    const driver = await getDriverFromSession(req);
    if (!driver) return res.status(404).json({ message: "Driver profile not linked to this login." });

    const { vehicleId, tripId, defectType, severity, description } = req.body;
    const allowedSeverity = ["low", "medium", "high", "critical"].includes(severity) ? severity : "medium";
    let targetVehicleId = vehicleId || null;
    let targetTripId = null;
    if (targetVehicleId) {
      // A critical defect takes a truck off the road, so a driver reports only on their own trucks.
      const [[ownTruck]] = await db.query(
        `SELECT v.id FROM vehicles v
         WHERE v.id=? AND (v.id=? OR EXISTS (
           SELECT 1 FROM trips t WHERE t.vehicle_id=v.id AND t.driver_id=? AND t.deleted_at IS NULL))`,
        [targetVehicleId, driver.assigned_vehicle_id || 0, driver.id]
      );
      if (!ownTruck) {
        return res.status(403).json({ field: "vehicleId", message: "This truck is not on any of your jobs. Send a message to the office so they can record the defect." });
      }
      targetVehicleId = ownTruck.id;
    }
    if (!targetVehicleId && tripId) {
      // The mobile app sends the job it is on; only trust it when that job belongs to this driver.
      const [[ownJob]] = await db.query(
        `SELECT id, vehicle_id FROM trips WHERE id=? AND driver_id=? AND vehicle_id IS NOT NULL AND deleted_at IS NULL`,
        [tripId, driver.id]
      );
      targetVehicleId = ownJob?.vehicle_id || null;
      targetTripId = ownJob?.id || null;
    }
    if (!targetVehicleId) {
      const [[activeJob]] = await db.query(
        `SELECT id, vehicle_id FROM trips
         WHERE driver_id=? AND vehicle_id IS NOT NULL AND deleted_at IS NULL AND driver_job_status IN ('offered','accepted','arrived_pickup','loaded','in_transit','arrived_drop')
         ORDER BY COALESCE(planned_departure, created_at) ASC LIMIT 1`,
        [driver.id]
      );
      targetVehicleId = activeJob?.vehicle_id || driver.assigned_vehicle_id || null;
      targetTripId = activeJob?.id || null;
    }
    let defectId = null;
    if (targetVehicleId) {
      const [result] = await db.query(
        `INSERT INTO defect_reports (vehicle_id, driver_id, trip_id, defect_type, description, severity, reported_by, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'open')`,
        [targetVehicleId, driver.id, targetTripId, defectType || "Driver report", description || "Driver submitted a vehicle defect report.", allowedSeverity, driver.full_name]
      );
      defectId = result.insertId;
    }

    await createControlRoomAlert({
      title: `Driver defect report`,
      description: `${driver.full_name}: ${description || defectType || "Vehicle defect reported."}`,
      severity: allowedSeverity,
      driverId: driver.id,
      tripId: targetTripId,
      vehicleId: targetVehicleId
    });

    res.status(201).json({
      message: targetVehicleId ? "Defect report submitted and admin alerted." : "Alert sent to admin. No vehicle is assigned to this driver yet.",
      id: defectId
    });
  } catch (err) {
    res.status(500).json({ message: "Defect report error", error: err.message });
  }
};

// POST /api/drivers/me/walkaround
exports.submitWalkaround = async (req, res) => {
  try {
    await ensureDriverOpsSchema();
    const driver = await getDriverFromSession(req);
    if (!driver) return res.status(404).json({ message: "Driver profile not linked." });

    const { tripId, checks, allClear, issues } = req.body;
    if (!checks) return res.status(400).json({ message: "Checklist data required." });

    // Only trust the job id when the job belongs to this driver.
    let ownTrip = null;
    if (tripId) {
      [[ownTrip]] = await db.query(
        `SELECT id, vehicle_id FROM trips WHERE id=? AND driver_id=? AND deleted_at IS NULL`,
        [tripId, driver.id]
      );
    }
    const safeTripId = ownTrip?.id || null;
    const vehicleId = ownTrip?.vehicle_id || driver.assigned_vehicle_id || null;

    const [result] = await db.query(
      `INSERT INTO driver_walkarounds (driver_id, trip_id, checks, all_clear, issues) VALUES (?, ?, ?, ?, ?)`,
      [driver.id, safeTripId, JSON.stringify(checks), allClear ? 1 : 0, issues || null]
    );

    // A failed walkaround is a vehicle defect: it goes to the Maintenance defect list (which also stops
    // the truck being dispatched until it is fixed or overridden).
    let defectId = null;
    if (!allClear && vehicleId) {
      const [defect] = await db.query(
        `INSERT INTO defect_reports (vehicle_id, driver_id, trip_id, defect_type, description, severity, reported_by, status)
         VALUES (?, ?, ?, 'Daily walkaround defect', ?, 'high', ?, 'open')`,
        [vehicleId, driver.id, safeTripId, issues || "Check failed on walkaround checklist.", driver.full_name]
      );
      defectId = defect.insertId;
    }
    // Also kept in the DVSA daily-check register, so audit packs show the driver's checks.
    if (vehicleId) {
      try {
        await db.query(
          `INSERT INTO compliance_daily_checks (asset_type, asset_id, check_date, driver_name, result, defect_details, declaration, signature, defect_id)
           VALUES ('vehicle', ?, ?, ?, ?, ?, 1, ?, ?)`,
          [vehicleId, ukNowDateTimeKey().slice(0, 10), driver.full_name, allClear ? "nil_defect" : "defect",
            allClear ? null : (issues || "Check failed on walkaround checklist."), `Driver app · ${driver.full_name}`, defectId]
        );
      } catch (error) {
        // The register is created by the compliance module; the walkaround itself is already saved.
        if (error.code !== "ER_NO_SUCH_TABLE") throw error;
      }
    }

    if (!allClear) {
      await createControlRoomAlert({
        title: "Pre-trip walkaround issue reported",
        description: `${driver.full_name}: ${issues || "Check failed on walkaround checklist."}`,
        severity: "high",
        driverId: driver.id,
        tripId: safeTripId,
        vehicleId
      });
    }

    res.status(201).json({ message: allClear ? "Walkaround passed — all clear." : "Walkaround submitted with issues. Admin alerted.", id: result.insertId });
  } catch (err) {
    res.status(500).json({ message: "Walkaround submit error", error: err.message });
  }
};

// POST /api/drivers/me/odometer
exports.logOdometer = async (req, res) => {
  try {
    await ensureDriverOpsSchema();
    const driver = await getDriverFromSession(req);
    if (!driver) return res.status(404).json({ message: "Driver profile not linked." });

    const { tripId, readingKm, logType } = req.body;
    const readingValue = Number(readingKm);
    if (!Number.isFinite(readingValue) || readingValue <= 0) return res.status(400).json({ message: "A valid odometer reading is required." });
    const cleanLogType = ["start", "end"].includes(logType) ? logType : "start";

    let vehicleId = null;
    if (tripId) {
      const [[t]] = await db.query(`SELECT vehicle_id FROM trips WHERE id=? AND driver_id=?`, [tripId, driver.id]);
      vehicleId = t?.vehicle_id || null;
    }

    const [result] = await db.query(
      `INSERT INTO driver_odometer_logs (driver_id, trip_id, vehicle_id, reading_km, log_type) VALUES (?, ?, ?, ?, ?)`,
      [driver.id, tripId || null, vehicleId, readingValue, cleanLogType]
    );

    res.status(201).json({ message: "Odometer reading logged.", id: result.insertId });
  } catch (err) {
    res.status(500).json({ message: "Odometer log error", error: err.message });
  }
};

// PATCH /api/drivers/me/jobs/:jobId/eta
exports.updateJobEta = async (req, res) => {
  const db = req.jobConnection;
  const emitJobUpdate = payload => req.jobEvents.push(payload);
  try {
    await ensureDriverOpsSchema();
    const driver = await getDriverFromSession(req);
    if (!driver) return res.status(404).json({ message: "Driver profile not linked." });

    const { jobId } = req.params;
    const { eta } = req.body;
    if (!eta) return res.status(400).json({ message: "A valid ETA is required." });

    const [[job]] = await db.query(
      `SELECT id, trip_code, vehicle_id, eta, planned_departure, actual_departure, dispatch_status FROM trips WHERE id=? AND driver_id=? AND deleted_at IS NULL`,
      [jobId, driver.id]
    );
    if (!job) return res.status(404).json({ message: "Assigned job not found." });

    const etaDate = combineEtaDateAndTime(eta, job);
    if (!etaDate) return res.status(400).json({ message: "Enter the full ETA date and time in UK time (GMT/BST). Clock-change ambiguous hours are not accepted." });
    if (!['planned','loading','active'].includes(job.dispatch_status)) return res.status(409).json({ message: 'ETA can only be updated on an open job.' });
    if (wallMinutesBetween(ukNowDateTimeKey(), etaDate) < 0 || (job.actual_departure && wallMinutesBetween(job.actual_departure, etaDate) < 0)) return res.status(400).json({ message: 'ETA cannot be in the past or before actual departure.' });

    await db.query(`UPDATE trips SET eta=?, eta_updated_at=? WHERE id=? AND driver_id=?`, [etaDate, ukNowDateTimeKey(), jobId, driver.id]);

    const etaTime = fmtUkTime(etaDate);
    const lateReason = readLateReason(req.body.reason);
    if (lateReason.length >= 3) await saveLateReason(db, req, { driver, job, late: latePoint(await takeSnapshot(db, jobId)), reason: lateReason });
    await createControlRoomAlert({
      title: `Driver ETA updated: ${job.trip_code}`,
      description: `${driver.full_name || "Driver"} set ETA to ${etaTime}.`,
      severity: "medium",
      driverId: driver.id,
      tripId: jobId,
      vehicleId: job.vehicle_id || null
    }, db);
    emitJobUpdate({ jobId: Number(jobId), source: "driver-eta", eta: etaDate, etaTime });

    res.json({ message: `ETA updated successfully for ${etaTime}.`, eta: etaDate, etaTime });
  } catch (err) {
    res.status(500).json({ message: "ETA update error", error: err.message });
  }
};

// PATCH /api/drivers/me/jobs/:jobId/primary-drop/status
exports.updatePrimaryDropStatus = async (req, res) => {
  const db = req.jobConnection;
  const emitJobUpdate = payload => req.jobEvents.push(payload);
  try {
    await ensureDriverOpsSchema();
    const driver = await getDriverFromSession(req);
    if (!driver) return res.status(404).json({ message: "Driver profile not linked." });

    const { jobId } = req.params;
    const { status } = req.body;
    const allowedStatuses = new Set(["arrived", "completed"]);
    if (!allowedStatuses.has(status)) return res.status(400).json({ message: "Invalid Drop 1 status." });

    const [[job]] = await db.query(
      `SELECT t.id, t.driver_job_status, t.dispatch_status, t.primary_drop_status, t.primary_drop_arrived_at, t.primary_drop_type, t.vehicle_id, t.trailer_id, t.pickup_address, r.origin_hub
       FROM trips t
       LEFT JOIN routes r ON r.id = t.route_id
       WHERE t.id=? AND t.driver_id=? AND t.deleted_at IS NULL`,
      [jobId, driver.id]
    );
    if (!job) return res.status(404).json({ message: "Assigned job not found." });

    if (!['in_transit','arrived_drop'].includes(job.driver_job_status) || job.dispatch_status !== 'active') return res.status(409).json({ message: 'Start transit before updating a drop; closed jobs cannot be changed.' });
    if (!(await hasActiveShift(driver.id))) return res.status(409).json({ message: 'Start your shift before updating a drop.' });
    if (job.primary_drop_status === 'skipped') return res.status(409).json({ message: 'Drop 1 is already closed as not delivered.' });
    if (job.primary_drop_status === 'completed' && status !== 'completed') return res.status(409).json({ message: 'A completed drop cannot return to arrived.' });
    if (status === 'completed' && !['arrived','completed'].includes(job.primary_drop_status)) return res.status(409).json({ message: 'Record arrival before completing the drop.' });
    const pickupPostcode = extractPostcode(job.pickup_address || job.origin_hub);
    const [[lastStop]] = await db.query(
      `SELECT id, address, stop_type FROM job_stops WHERE trip_id=? ORDER BY stop_order DESC LIMIT 1`,
      [jobId]
    );
    const [openStops] = await db.query(
      `SELECT id, address, stop_type FROM job_stops
       WHERE trip_id=? AND status NOT IN ('completed','skipped')
       ORDER BY stop_order ASC`,
      [jobId]
    );
    const remainingDeliveryStops = openStops.filter(stop => !isReturnStop(stop, pickupPostcode, lastStop?.id || null));
    const nextDriverStatus = status === "completed" && remainingDeliveryStops.length > 0 ? "in_transit" : "arrived_drop";

    const [point] = await loadDrops(db, job);
    const statusAt = await jobEventTime(db, req, job.id);
    await db.query(
      `UPDATE trips
       SET primary_drop_status=?,
           primary_drop_arrived_at=IF(? IN ('arrived','completed'), COALESCE(primary_drop_arrived_at, ?), primary_drop_arrived_at),
           primary_drop_completed_at=IF(?='completed', COALESCE(primary_drop_completed_at, ?), primary_drop_completed_at),
           driver_job_status=?,
           dispatch_status='active'
       WHERE id=? AND driver_id=?`,
      [status, status, statusAt, status, statusAt, nextDriverStatus, jobId, driver.id]
    );

    if (job.driver_job_status !== nextDriverStatus) {
      await db.query(
        `INSERT INTO driver_job_status_events (trip_id, driver_id, status, reason, source, created_at)
         VALUES (?, ?, ?, ?, 'driver', ?)`,
        [jobId, driver.id, nextDriverStatus, status === "completed" ? `${point.label} completed; moving to next drop.` : `Driver arrived at ${point.label}.`, statusAt]
      );
    }

    emitJobUpdate({ jobId: Number(jobId), source: "driver-primary-drop", primaryDropStatus: status, status: nextDriverStatus });

    res.json({
      message: status === "completed"
        ? remainingDeliveryStops.length > 0
          ? `${point.label} completed. Continue to the next stop.`
          : `${point.label} completed. Submit POD to finish the job.`
        : `${point.label} marked arrived.`,
      status,
      driverJobStatus: nextDriverStatus
    });
  } catch (err) {
    res.status(500).json({ message: "Drop 1 status update error", error: err.message });
  }
};

async function closeAfterLastPoint(conn, job, stopId, driverId, at) {
  const [[trip]] = await conn.query(
    `SELECT t.id, t.primary_drop_type, t.primary_drop_status, t.primary_drop_arrived_at, t.pickup_address, r.origin_hub
     FROM trips t LEFT JOIN routes r ON r.id = t.route_id WHERE t.id=?`, [job.id]);
  const points = await loadDrops(conn, trip);
  const last = points.find(point => point.key === String(stopId));
  if (!last || last.kind === "drop") return;
  let outcomes = [];
  try { [outcomes] = await conn.query(`SELECT drop_key FROM job_drop_outcomes WHERE trip_id=?`, [job.id]); }
  catch (error) { if (error.code !== "ER_NO_SUCH_TABLE") throw error; }
  const keys = new Set(outcomes.map(row => String(row.drop_key)));
  if (!points.filter(point => point.kind === "drop").every(point => keys.has(point.key))) return;
  await settleJob(conn, job, points, { driverId, at });
}

// PATCH /api/drivers/me/jobs/:jobId/stops/:stopId/status
exports.updateJobStopStatus = async (req, res) => {
  const db = req.jobConnection;
  const emitJobUpdate = payload => req.jobEvents.push(payload);
  try {
    await ensureDriverOpsSchema();
    const driver = await getDriverFromSession(req);
    if (!driver) return res.status(404).json({ message: "Driver profile not linked." });

    const { jobId, stopId } = req.params;
    const { status } = req.body;
    const allowedStatuses = new Set(["pending", "arrived", "completed", "skipped"]);
    if (!allowedStatuses.has(status)) return res.status(400).json({ message: "Invalid stop status." });

    const [[stop]] = await db.query(
      `SELECT js.id, js.status, js.address, js.trip_id, js.stop_order, t.trip_code, t.vehicle_id, t.trailer_id, t.dispatch_status, t.primary_drop_status, t.driver_job_status
       FROM job_stops js
       INNER JOIN trips t ON t.id = js.trip_id
       WHERE js.id=? AND js.trip_id=? AND t.driver_id=? AND t.deleted_at IS NULL`,
      [stopId, jobId, driver.id]
    );
    if (!stop) return res.status(404).json({ message: "Assigned stop not found." });
    if (stop.dispatch_status !== 'active') return res.status(409).json({ message: 'Stops can only be updated while the job is in transit.' });
    if (!(await hasActiveShift(driver.id))) return res.status(409).json({ message: 'Start your shift before updating a stop.' });
    if (['completed','skipped'].includes(stop.status) && status !== stop.status) return res.status(409).json({ message: 'Completed or skipped stops cannot be reopened by the driver.' });
    if (status === 'pending' && stop.status !== 'pending') return res.status(409).json({ message: 'Stop progress cannot move backwards.' });
    if (status === 'completed' && !['arrived','completed'].includes(stop.status)) return res.status(409).json({ message: 'Record arrival before completing a stop.' });
    const [[earlier]] = await db.query(`SELECT id FROM job_stops WHERE trip_id=? AND stop_order<? AND status NOT IN ('completed','skipped') LIMIT 1`, [jobId, stop.stop_order]);
    if (!['completed','skipped'].includes(stop.primary_drop_status) || earlier) return res.status(409).json({ message: 'Complete the preceding drop before updating this stop.' });

    const statusAt = await jobEventTime(db, req, stop.trip_id);
    await db.query(
      `UPDATE job_stops
       SET status=?,
           actual_arrival=IF(? IN ('arrived','completed'), COALESCE(actual_arrival, ?), actual_arrival),
           actual_departure=IF(?='completed', COALESCE(actual_departure, ?), actual_departure)
       WHERE id=? AND trip_id=?`,
      [status, status, statusAt, status, statusAt, stopId, jobId]
    );

    if (status === "completed" || status === "skipped") {
      const [[trip]] = await db.query(
        `SELECT t.primary_drop_status, t.pickup_address, r.origin_hub
         FROM trips t
         LEFT JOIN routes r ON r.id = t.route_id
         WHERE t.id=? AND t.driver_id=?`,
        [jobId, driver.id]
      );
      const pickupPostcode = extractPostcode(trip?.pickup_address || trip?.origin_hub);
      const [[lastStop]] = await db.query(
        `SELECT id, address, stop_type FROM job_stops WHERE trip_id=? ORDER BY stop_order DESC LIMIT 1`,
        [jobId]
      );
      const [openStops] = await db.query(
        `SELECT id, address, stop_type FROM job_stops
         WHERE trip_id=? AND status NOT IN ('completed','skipped')
         ORDER BY stop_order ASC`,
        [jobId]
      );
      const remainingDeliveryStops = openStops.filter(row => !isReturnStop(row, pickupPostcode, lastStop?.id || null));
      if (["completed", "skipped"].includes(trip?.primary_drop_status)) {
        await db.query(
          `UPDATE trips SET driver_job_status=? WHERE id=? AND driver_id=?`,
          [remainingDeliveryStops.length > 0 ? "in_transit" : "arrived_drop", jobId, driver.id]
        );
        // The last point needed no proof (goods loaded, or a waypoint) and every delivery before it has its own:
        // nothing is left to submit, so the job closes here.
        if (!remainingDeliveryStops.length) await closeAfterLastPoint(db, { id: stop.trip_id, vehicle_id: stop.vehicle_id, trailer_id: stop.trailer_id, driver_job_status: stop.driver_job_status }, stopId, driver.id, statusAt);
      }
    }

    emitJobUpdate({ jobId: Number(jobId), stopId: Number(stopId), source: "driver-stop", stopStatus: status });

    res.json({ message: `${stop.address || "Stop"} marked ${stopStatusLabel[status] || status}.`, status });
  } catch (err) {
    res.status(500).json({ message: "Stop status update error", error: err.message });
  }
};

// GET /api/drivers/me/messages
exports.getMyMessages = async (req, res) => {
  try {
    await ensureDriverOpsSchema();
    const driver = await getDriverFromSession(req);
    if (!driver) return res.status(404).json({ message: "Driver profile not linked." });

    const [messages] = await db.query(
      `SELECT * FROM driver_messages WHERE driver_id=? ORDER BY sent_at DESC LIMIT 30`,
      [driver.id]
    );
    await db.query(
      `UPDATE driver_messages SET is_read=1 WHERE driver_id=? AND sender_role <> 'driver' AND is_read=0`,
      [driver.id]
    );

    const unreadCount = messages.filter(m => m.sender_role !== "driver" && !m.is_read).length;
    res.json({
      unreadCount,
      messages: messages.reverse().map(m => ({
        id: m.id,
        driverId: driver.id,
        senderRole: m.sender_role,
        senderName: m.sender_name || (m.sender_role === "driver" ? driver.full_name : "Dispatch"),
        body: m.body,
        tripId: m.trip_id,
        isRead: Boolean(m.is_read),
        at: fmtDateTime(m.sent_at),
        sentAt: isoDateTime(m.sent_at)
      }))
    });
  } catch (err) {
    res.status(500).json({ message: "Messages fetch error", error: err.message });
  }
};

// POST /api/drivers/me/messages
exports.sendMyMessage = async (req, res) => {
  try {
    await ensureDriverOpsSchema();
    const driver = await getDriverFromSession(req);
    if (!driver) return res.status(404).json({ message: "Driver profile not linked." });

    const { body } = req.body;
    if (!body?.trim()) return res.status(400).json({ message: "Message body required." });
    // Linked to a job only when it is this driver's job; the message itself is always sent.
    const [[ownTrip]] = req.body.tripId
      ? await db.query(`SELECT id FROM trips WHERE id=? AND driver_id=?`, [req.body.tripId, driver.id])
      : [[]];
    const tripId = ownTrip?.id || null;

    const [result] = await db.query(
      `INSERT INTO driver_messages (driver_id, sender_role, sender_name, body, trip_id) VALUES (?, 'driver', ?, ?, ?)`,
      [driver.id, driver.full_name, body.trim().slice(0, 1000), tripId || null]
    );

    // One open alert per driver for unanswered messages: a new message updates it instead of adding
    // another alert, so a chatty conversation does not fill the alert queue.
    const [[openMessageAlert]] = await db.query(
      `SELECT id FROM control_room_alerts
       WHERE driver_id=? AND alert_status <> 'resolved' AND title LIKE 'Driver message%'
       ORDER BY id DESC LIMIT 1`,
      [driver.id]
    );
    if (openMessageAlert) {
      const [[unread]] = await db.query(
        `SELECT COUNT(*) AS n FROM driver_messages WHERE driver_id=? AND sender_role='driver' AND is_read=0`,
        [driver.id]
      );
      const count = Math.max(1, Number(unread.n || 0));
      await db.query(
        `UPDATE control_room_alerts SET title=?, description=?, trip_id=COALESCE(?, trip_id), updated_at=NOW() WHERE id=?`,
        [`Driver message${count > 1 ? `s (${count} unread)` : ""}: ${driver.full_name}`.slice(0, 160), body.trim().slice(0, 200), tripId || null, openMessageAlert.id]
      );
    } else {
      await createControlRoomAlert({
        title: `Driver message: ${driver.full_name}`,
        description: body.trim().slice(0, 200),
        severity: "medium",
        driverId: driver.id,
        tripId: tripId || null
      });
    }

    const [[created]] = await db.query(`SELECT * FROM driver_messages WHERE id=?`, [result.insertId]);
    const message = {
      id: created.id,
      driverId: driver.id,
      driverName: driver.full_name,
      senderRole: created.sender_role,
      senderName: created.sender_name || driver.full_name,
      body: created.body,
      tripId: created.trip_id,
      isRead: Boolean(created.is_read),
      at: fmtDateTime(created.sent_at),
      sentAt: isoDateTime(created.sent_at)
    };
    emitDriverChatMessage(message);

    res.status(201).json({ message: "Message sent to dispatch.", id: result.insertId, chatMessage: message });
  } catch (err) {
    res.status(500).json({ message: "Message send error", error: err.message });
  }
};

// POST /api/drivers/me/jobs/:jobId/reschedule
exports.rescheduleJob = async (req, res) => {
  const db = req.jobConnection;
  const emitJobUpdate = payload => req.jobEvents.push(payload);
  try {
    await ensureDriverOpsSchema();
    const driver = await getDriverFromSession(req);
    if (!driver) return res.status(404).json({ message: "Driver profile not linked." });

    const { jobId } = req.params;
    const { newDate, reason } = req.body;
    if (!isDateTimeKey(newDate)) return res.status(400).json({ message: 'A full valid UK date and time is required.' });
    const nextDate = dateTimeKey(newDate);
    if (wallMinutesBetween(ukNowDateTimeKey(), nextDate) < 0) return res.status(400).json({ message: 'New delivery date cannot be in the past.' });

    const [[job]] = await db.query(
      `SELECT * FROM trips WHERE id=? AND driver_id=? AND driver_job_status='failed_delivery' AND deleted_at IS NULL`,
      [jobId, driver.id]
    );
    if (!job) return res.status(404).json({ message: "Failed delivery job not found." });
    if (job.actual_departure || job.primary_drop_arrived_at) return res.status(409).json({ message: 'This attempt has recorded actual progress. Ask dispatch to create a follow-up job so the original history is preserved.' });
    const offset = wallMinutesBetween(job.planned_departure, nextDate);
    if (offset == null) return res.status(409).json({ message: 'Original schedule is incomplete. Dispatch must correct the schedule.' });
    const [scheduledStops] = await db.query('SELECT * FROM job_stops WHERE trip_id=?', [jobId]);
    if (scheduledStops.some(stop => stop.actual_arrival || stop.actual_departure)) return res.status(409).json({ message: 'This attempt has stop history. Ask dispatch to create a follow-up job.' });
    const shifted = value => value ? addWallMinutes(value, offset) || null : null;
    const clash = await checkScheduleClashes(db, { driver: driver.id, vehicle: job.vehicle_id, trailer: job.trailer_id }, {
      planned_departure: nextDate, calculated_unload_end: shifted(job.calculated_unload_end), eta: shifted(job.calculated_arrival || job.eta),
      total_job_duration_mins: job.total_job_duration_mins,
      stops: scheduledStops.map(stop => ({ planned_arrival: shifted(stop.planned_arrival), planned_departure: shifted(stop.planned_departure) }))
    }, jobId);
    if (clash) return res.status(clash.status).json({ ...clash.body, message: `${clash.body.message.split(" Choose another")[0]} Choose another time or message dispatch.` });
    for (const stop of scheduledStops) await db.query('UPDATE job_stops SET planned_arrival=?, planned_departure=? WHERE id=?', [shifted(stop.planned_arrival), shifted(stop.planned_departure), stop.id]);
    await db.query('UPDATE trips SET loading_done_time=?, calculated_arrival=?, calculated_unload_end=?, delivery_deadline=?, eta=?, eta_updated_at=NULL WHERE id=?', [shifted(job.loading_done_time), shifted(job.calculated_arrival), shifted(job.calculated_unload_end), shifted(job.delivery_deadline), shifted(job.calculated_arrival), jobId]);

    await db.query(
      `UPDATE trips SET planned_departure=?, driver_job_status='accepted', dispatch_status='planned', pickup_arrived_at=NULL,
       failed_delivery_reason=CONCAT(COALESCE(failed_delivery_reason,''), ' | Rescheduled: ', ?)
       WHERE id=? AND driver_id=?`,
      [nextDate, reason || "Driver rescheduled", jobId, driver.id]
    );

    await createControlRoomAlert({
      title: "Failed delivery rescheduled",
      description: `${driver.full_name} rescheduled delivery. Reason: ${reason || "Not provided"}.`,
      severity: "medium",
      driverId: driver.id,
      tripId: jobId,
      vehicleId: job.vehicle_id || null
    }, db);

    emitJobUpdate({ jobId: Number(jobId), source: 'driver-reschedule' });
    res.json({ message: "Delivery rescheduled successfully." });
  } catch (err) {
    res.status(500).json({ message: "Reschedule error", error: err.message });
  }
};

// POST /api/drivers/me/jobs/:jobId/take-over  { occurredAt }
// The new driver confirms they have the truck. Their next steps carry on from where the last driver stopped.
exports.takeOverJob = async (req, res) => {
  const conn = req.jobConnection;
  try {
    const driver = await getDriverFromSession(req);
    if (!driver) return res.status(404).json({ message: "Driver profile not linked to this login." });
    const [[job]] = await conn.query(`SELECT id, dispatch_status FROM trips WHERE id=? AND driver_id=? AND deleted_at IS NULL`, [req.params.jobId, driver.id]);
    if (!job) return res.status(404).json({ message: "Assigned job not found." });
    if (["completed", "cancelled", "failed"].includes(job.dispatch_status)) return res.status(409).json({ message: "This job is closed." });
    if (!(await hasActiveShift(driver.id))) return res.status(409).json({ message: "Start your shift before taking over the trip." });
    const [[waiting]] = await conn.query(`SELECT id FROM job_handovers WHERE trip_id=? AND to_driver_id=? AND accepted_at IS NULL ORDER BY id DESC LIMIT 1`, [job.id, driver.id]);
    if (!waiting) return res.json({ message: "Trip already taken over." });
    const at = await jobEventTime(conn, req, job.id);
    await conn.query(`UPDATE job_handovers SET accepted_at=? WHERE id=?`, [at, waiting.id]);
    await conn.query(
      `INSERT INTO driver_job_status_events (trip_id, driver_id, status, reason, source, created_at) VALUES (?, ?, 'taken_over', ?, 'driver', ?)`,
      [job.id, driver.id, null, at]
    );
    req.jobEvents.push({ jobId: Number(job.id), source: "driver-take-over" });
    res.json({ message: "You have taken over this trip. Carry on from the next stop." });
  } catch (err) {
    res.status(500).json({ message: "Take over error", error: err.message });
  }
};

// Saves why the truck is late and tells the office. `late` = where and how much, or null when it is not late (yet).
async function saveLateReason(conn, req, { driver, job, late, reason }) {
  await addHistory(conn, job.id, {
    kind: "late_reason", tone: "warning", label: late ? `Late at ${late.label}: reason from the driver` : "Delay: reason from the driver", reason, pointKey: late?.key, lateMins: late?.mins
  }, { source: "driver", actorName: driver.full_name, occurredAt: req.body?.occurredAt });
  await conn.query("UPDATE trips SET delay_reason=? WHERE id=?", [reason, job.id]);
  await createControlRoomAlert({
    title: `Running late: ${job.trip_code}`, description: `${driver.full_name || "Driver"}${late ? `, ${late.label}, ${late.mins} min` : ""}: ${reason}`.slice(0, 250),
    severity: "medium", driverId: driver.id, tripId: job.id, vehicleId: job.vehicle_id || null
  }, conn);
}
const readLateReason = value => String(value || "").replace(/\s+/g, " ").trim().slice(0, 300);

// POST /api/drivers/me/jobs/:jobId/late-reason  { reason, occurredAt }
exports.explainLateness = async (req, res) => {
  const conn = req.jobConnection;
  try {
    const driver = await getDriverFromSession(req);
    if (!driver) return res.status(404).json({ message: "Driver profile not linked to this login." });
    const [[job]] = await conn.query("SELECT id, trip_code, vehicle_id, dispatch_status FROM trips WHERE id=? AND driver_id=? AND deleted_at IS NULL", [req.params.jobId, driver.id]);
    if (!job) return res.status(404).json({ message: "Assigned job not found." });
    const reason = readLateReason(req.body?.reason);
    if (reason.length < 3) return res.status(400).json({ message: "Choose or write why you are late." });
    if (!["planned", "loading", "active"].includes(job.dispatch_status)) return res.status(409).json({ message: "This job is closed." });
    // The phone sends again when it lost the reply to its first attempt.
    const last = (await lateReasons(conn, [job.id])).get(Number(job.id))?.pop();
    const age = last ? wallMinutesBetween(dateTimeKey(last.at), ukNowDateTimeKey()) : null;
    if (last?.source === "driver" && last.reason === reason && age != null && age < 5) return res.json({ message: "Reason sent to dispatch." });
    await saveLateReason(conn, req, { driver, job, late: latePoint(await takeSnapshot(conn, job.id)), reason });
    req.jobEvents.push({ jobId: Number(job.id), source: "driver-late-reason" });
    res.json({ message: "Reason sent to dispatch." });
  } catch (err) {
    res.status(500).json({ message: "Could not save the reason.", error: err.message });
  }
};

const { transactionalJobAction } = require('../utils/jobTransaction');
for (const name of ['updateMyJobStatus', 'submitMyProofOfDelivery', 'updateJobEta', 'updatePrimaryDropStatus', 'updateJobStopStatus', 'rescheduleJob', 'takeOverJob', 'explainLateness']) {
  exports[name] = transactionalJobAction(db, ensureDriverOpsSchema, emitJobUpdate, exports[name]);
}

// POST /api/drivers/me/location
// No HGV does more than this; a higher reading is a GPS glitch (UK HGV limiters are set at 90 km/h).
const MAX_PLAUSIBLE_SPEED_KPH = 200;
// The truck a driver's GPS moves: the job they are on now, else their next job (earliest first),
// never a later job's truck.
exports.updateMyLocation = async (req, res) => {
  try {
    await ensureDriverOpsSchema();
    const driver = await getDriverFromSession(req);
    if (!driver) return res.status(404).json({ message: "Driver profile not linked to this login." });

    // A blank value is "no reading", never 0 (Number("") is 0, which is a point in the sea off Africa).
    const reading = value => (value === null || value === undefined || String(value).trim() === "" ? NaN : Number(value));
    const latitude = reading(req.body.latitude);
    const longitude = reading(req.body.longitude);
    let accuracy = reading(req.body.accuracy);
    let speedKph = reading(req.body.speedKph);

    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
      return res.status(400).json({ message: "Valid GPS latitude (-90 to 90) and longitude (-180 to 180) are required." });
    }
    // A glitchy speed or accuracy is dropped, not stored: the position itself is still worth keeping.
    if (!(speedKph >= 0 && speedKph <= MAX_PLAUSIBLE_SPEED_KPH)) speedKph = null;
    if (!(accuracy >= 0 && accuracy <= 100000)) accuracy = null;

    const [[trackingJob]] = await db.query(
      `SELECT id, vehicle_id FROM trips
       WHERE driver_id=? AND vehicle_id IS NOT NULL AND deleted_at IS NULL
         AND COALESCE(dispatch_status, 'planned') IN ('planned','loading','active')
         AND COALESCE(driver_job_status, 'accepted') IN ('accepted','arrived_pickup','loaded','in_transit','arrived_drop')
       ORDER BY
         -- Today's work first: a job running today (or a multi-day job still inside its timings) beats an
         -- old job a driver never closed, even if that one is stuck "in transit" on another truck.
         CASE
           WHEN DATE(COALESCE(planned_departure, created_at)) = CURDATE() THEN 0
           WHEN COALESCE(planned_departure, created_at) < NOW()
             AND COALESCE(calculated_unload_end, calculated_arrival) >= NOW() - INTERVAL 12 HOUR THEN 0
           ELSE 1
         END,
         CASE COALESCE(driver_job_status, 'accepted')
           WHEN 'in_transit' THEN 1
           WHEN 'loaded' THEN 2
           WHEN 'arrived_pickup' THEN 3
           WHEN 'arrived_drop' THEN 4
           WHEN 'accepted' THEN 5
           ELSE 6
         END,
         ABS(TIMESTAMPDIFF(MINUTE, COALESCE(planned_departure, created_at), NOW())) ASC
       LIMIT 1`,
      [driver.id]
    );

    if (!trackingJob?.vehicle_id) {
      return res.json({ message: "GPS received, but no vehicle is assigned to this driver yet.", tracked: false });
    }

    const locationLabel = `GPS ${latitude.toFixed(5)}, ${longitude.toFixed(5)}${Number.isFinite(accuracy) ? ` · ±${Math.round(accuracy)}m` : ""}`;
    await db.query(
      `UPDATE vehicles
       SET current_location=?,
           speed_kph=?,
           gps_latitude=?,
           gps_longitude=?,
           gps_accuracy_m=?,
           last_ping_at=NOW()
       WHERE id=?`,
      [
        locationLabel,
        Number.isFinite(speedKph) ? Math.round(speedKph) : 0,
        latitude,
        longitude,
        Number.isFinite(accuracy) ? accuracy : null,
        trackingJob.vehicle_id
      ]
    );

    emitDriverLocationUpdate({
      driverId: driver.id,
      driverName: driver.full_name,
      tripId: trackingJob.id,
      vehicleId: trackingJob.vehicle_id,
      latitude,
      longitude,
      accuracy: Number.isFinite(accuracy) ? accuracy : null,
      speedKph: Number.isFinite(speedKph) ? Math.round(speedKph) : 0,
      location: locationLabel
    });

    res.json({ message: "Driver GPS ping updated.", tracked: true, tripId: trackingJob.id, vehicleId: trackingJob.vehicle_id });
  } catch (err) {
    res.status(500).json({ message: "Driver GPS update error", error: err.message });
  }
};

// GET /api/drivers/me/notifications?userId=:userId
exports.getMyNotifications = async (req, res) => {
  try {
    await ensureDriverOpsSchema();
    const driver = await getDriverFromSession(req);
    if (!driver) return res.status(404).json({ message: "Driver profile not linked." });

    const todayKey = ukNowDateTimeKey().slice(0, 10);

    const [newJobs] = await db.query(
      `SELECT t.id, t.trip_code, r.origin_hub, r.destination_hub
       FROM trips t
       LEFT JOIN routes r ON t.route_id = r.id
       WHERE t.driver_id = ? AND t.deleted_at IS NULL AND DATE(t.planned_departure) = ? AND t.driver_job_status IN ('offered', 'accepted')
       ORDER BY t.planned_departure ASC LIMIT 5`,
      [driver.id, todayKey]
    );
    const [podPending] = await db.query(
      `SELECT id, trip_code FROM trips
       WHERE driver_id = ? AND deleted_at IS NULL AND driver_job_status = 'delivered' AND pod_status != 'verified'
       LIMIT 5`,
      [driver.id]
    );
    const [[shiftCheck]] = await db.query(
      `SELECT id FROM driver_shifts WHERE driver_id = ? AND status = 'active' LIMIT 1`,
      [driver.id]
    );
    const [[todayJobCount]] = await db.query(
      `SELECT COUNT(*) AS total FROM trips
       WHERE driver_id = ? AND deleted_at IS NULL AND DATE(planned_departure) = ?`,
      [driver.id, todayKey]
    );

    const notifications = [
      ...newJobs.map(j => ({
        id: `job-${j.id}`,
        type: "info",
        title: `Job today: ${j.trip_code}`,
        body: j.origin_hub && j.destination_hub ? `${j.origin_hub} → ${j.destination_hub}` : "Check job details."
      })),
      ...podPending.map(j => ({
        id: `pod-${j.id}`,
        type: "warning",
        title: `POD pending: ${j.trip_code}`,
        body: "Delivery done but proof of delivery not yet submitted."
      })),
      ...(todayJobCount.total > 0 && !shiftCheck ? [{
        id: "shift-not-started",
        type: "warning",
        title: "Shift not started",
        body: `You have ${todayJobCount.total} job(s) today but your shift hasn't begun.`
      }] : [])
    ];

    res.json({ count: notifications.length, notifications });
  } catch (err) {
    res.status(500).json({ message: "Driver notifications error", error: err.message });
  }
};

// GET /api/drivers
// Soonest licence/medical/CPC/tacho expiry; the 2099 placeholder used for "not recorded" is ignored.
function nextDocumentExpiry(row) {
  const docs = [
    ["Licence", row.license_expiry],
    ["Medical", row.medical_expiry],
    ["CPC", row.cpc_expiry],
    ["Tacho card", row.tacho_card_expiry]
  ]
    .map(([label, date]) => ({ label, date, days: daysUntil(date) }))
    .filter(doc => doc.days !== null && rawDate(doc.date) < "2099-01-01")
    .sort((a, b) => a.days - b.days);
  if (!docs.length) return null;
  const soonest = docs[0];
  return { label: soonest.label, date: fmtDate(soonest.date), days: soonest.days, tone: expiryTone(soonest.date) };
}

exports.listDrivers = async (req, res) => {
  try {
    await ensureDriverOpsSchema();

    const [[counts]] = await db.query(
      `SELECT COUNT(*) as total,
        COALESCE(SUM(shift_status='ready'), 0)           as ready,
        COALESCE(SUM(shift_status='on_trip'), 0)         as on_trip,
        COALESCE(SUM(compliance_status='blocked'), 0)    as blocked,
        COALESCE(SUM(compliance_status='review'), 0)     as review,
        COALESCE(SUM(onboarding_status IN ('new','docs_pending')), 0) as onboarding,
        COALESCE(SUM(
          license_expiry < CURDATE()
          OR medical_expiry < CURDATE()
          OR cpc_expiry < CURDATE()
          OR tacho_card_expiry < CURDATE()
        ), 0) as expired_docs,
        COALESCE(SUM(
          license_expiry IS NULL OR medical_expiry IS NULL OR cpc_expiry IS NULL OR tacho_card_expiry IS NULL
        ), 0) as missing_docs,
        COALESCE(SUM(
          license_expiry BETWEEN CURDATE() AND DATE_ADD(CURDATE(), INTERVAL 90 DAY)
          OR medical_expiry BETWEEN CURDATE() AND DATE_ADD(CURDATE(), INTERVAL 90 DAY)
          OR cpc_expiry BETWEEN CURDATE() AND DATE_ADD(CURDATE(), INTERVAL 90 DAY)
          OR tacho_card_expiry BETWEEN CURDATE() AND DATE_ADD(CURDATE(), INTERVAL 90 DAY)
        ), 0) as expiring_docs
       FROM drivers
       WHERE archived_at IS NULL`
    );

    const [rows] = await db.query(
      `SELECT d.id, d.employee_code, d.full_name, d.phone, d.home_depot,
              d.license_number, d.license_expiry, d.medical_expiry,
              d.cpc_number, d.cpc_expiry, d.tacho_card_number, d.tacho_card_expiry,
              d.dvla_check_date, d.penalty_points,
              d.onboarding_status, d.shift_status, d.compliance_status,
              d.assigned_vehicle_id, d.salary_gbp, d.commission_rate, d.internal_score,
              d.created_at, d.archived_at, d.user_id,
              u.email,
              av.registration_number AS assigned_vehicle,
              COALESCE(t.total_trips, 0) AS total_trips,
              COALESCE(t.open_trips, 0) AS open_trips,
              COALESCE(dd.total_docs, 0) AS total_docs,
              dm.last_message_at,
              COALESCE(dm.unread_messages, 0) AS unread_messages
       FROM drivers d
       LEFT JOIN users         u  ON d.user_id  = u.id
       LEFT JOIN vehicles      av ON av.id = d.assigned_vehicle_id
       LEFT JOIN (
          SELECT driver_id,
                 COUNT(*) AS total_trips,
                 SUM(dispatch_status IN ('planned','loading','active')) AS open_trips
          FROM trips GROUP BY driver_id
       ) t ON t.driver_id = d.id
       LEFT JOIN (
          SELECT driver_id, COUNT(*) AS total_docs
          FROM driver_documents GROUP BY driver_id
       ) dd ON dd.driver_id = d.id
       LEFT JOIN (
          SELECT driver_id,
                 MAX(sent_at) AS last_message_at,
                 SUM(sender_role='driver' AND is_read=0) AS unread_messages
          FROM driver_messages GROUP BY driver_id
       ) dm ON dm.driver_id = d.id
       ORDER BY d.created_at DESC`
    );

    const complianceTone = { clear: "success", review: "warning", blocked: "danger" };
    const shiftTone      = { ready: "success", on_trip: "warning", rest: "neutral", review: "danger" };
    // Same rules the server uses when a driver is put on a job (utils/dispatchCompliance.js).
    const blockersById = await driverBlockers(db, rows.filter(r => !r.archived_at).map(r => r.id));
    const blockersOf = r => blockersById.get(Number(r.id))?.all || [];
    const isReady = r => !r.archived_at && r.shift_status === "ready" && !blockersOf(r).length && !Number(r.open_trips || 0);
    const active = rows.filter(r => !r.archived_at);
    const readyCount = active.filter(isReady).length;
    const blockedCount = active.filter(r => blockersOf(r).length).length;
    const canSeePay = req.sessionUser?.role === "admin";

    res.json({
      stats: [
        { label: "Total drivers", value: Number(counts.total), description: "All registered drivers.", change: "Live from database", tone: "neutral" },
        { label: "Ready for dispatch", value: readyCount, description: "Ready shift, no open job, all documents valid.", change: "Dispatch ready", tone: "success" },
        { label: "On trip", value: Number(counts.on_trip), description: "Currently assigned on road.", change: "Live fleet", tone: "warning" },
        { label: "Blocked / review", value: blockedCount, description: "Cannot be dispatched without fixing records or an override.", change: "Ops review", tone: blockedCount ? "danger" : "success" }
      ],
      driverHealth: [
        { label: "Expired or missing docs", value: Number(counts.expired_docs) + Number(counts.missing_docs), description: "Licence, medical, CPC or tacho expired or not recorded.", change: "Stop dispatch", tone: Number(counts.expired_docs) + Number(counts.missing_docs) ? "danger" : "success" },
        { label: "Expiring docs", value: Number(counts.expiring_docs), description: "Documents expiring within 90 days.", change: "Renewal queue", tone: counts.expiring_docs ? "warning" : "success" },
        { label: "Onboarding queue", value: Number(counts.onboarding), description: "New or docs-pending drivers.", change: "Admin check", tone: counts.onboarding ? "warning" : "success" },
        { label: "Unread messages", value: rows.reduce((sum, r) => sum + Number(r.unread_messages || 0), 0), description: "Driver messages needing reply.", change: "Support desk", tone: rows.some(r => Number(r.unread_messages || 0) > 0) ? "danger" : "success" }
      ],
      drivers: rows.map(r => ({
        id: r.id,
        employeeCode: r.employee_code,
        fullName: r.full_name,
        phone: r.phone || "—",
        email: r.email || "—",
        homeDepot: r.home_depot || "—",
        licenceNumber: r.license_number,
        licenceExpiry: fmtDate(r.license_expiry),
        licenceExpiryRaw: rawDate(r.license_expiry),
        licenceExpiryTone: expiryTone(r.license_expiry),
        medicalExpiry: fmtDate(r.medical_expiry),
        medicalExpiryRaw: rawDate(r.medical_expiry),
        medicalExpiryTone: expiryTone(r.medical_expiry),
        cpcExpiry: fmtDate(r.cpc_expiry),
        cpcExpiryRaw: rawDate(r.cpc_expiry),
        cpcExpiryTone: expiryTone(r.cpc_expiry),
        tachoExpiry: fmtDate(r.tacho_card_expiry),
        tachoExpiryRaw: rawDate(r.tacho_card_expiry),
        tachoExpiryTone: expiryTone(r.tacho_card_expiry),
        onboardingStatus: r.onboarding_status,
        shiftStatus: r.shift_status,
        shiftTone: shiftTone[r.shift_status] || "neutral",
        complianceStatus: r.compliance_status,
        complianceTone: complianceTone[r.compliance_status] || "neutral",
        assignedVehicle: r.assigned_vehicle || "—",
        // Pay is personal data (UK GDPR): only admins receive it.
        salary: canSeePay ? fmtAmount(r.salary_gbp) : null,
        commissionRate: canSeePay ? (r.commission_rate != null ? `${Number(r.commission_rate)}%` : "—") : null,
        dvlaCheck: fmtDate(r.dvla_check_date),
        dvlaCheckRaw: rawDate(r.dvla_check_date),
        penaltyPoints: r.penalty_points ?? null,
        dispatchBlockers: blockersOf(r),
        dispatchReady: isReady(r),
        internalScore: r.internal_score ?? "—",
        totalTrips: Number(r.total_trips),
        openTrips: Number(r.open_trips),
        totalDocs: Number(r.total_docs),
        unreadMessages: Number(r.unread_messages || 0),
        lastMessageAt: fmtDateTime(r.last_message_at),
        // Missing dates count as a risk too: "not recorded" is never "safe".
        docRisk: [r.license_expiry, r.medical_expiry, r.cpc_expiry, r.tacho_card_expiry].some(date => {
          const days = daysUntil(date);
          return days === null || days < 90;
        }),
        nextExpiry: nextDocumentExpiry(r),
        hasLogin: Boolean(r.user_id),
        archived: Boolean(r.archived_at),
        archivedAt: fmtDate(r.archived_at),
        since: fmtDate(r.created_at)
      }))
    });
  } catch (err) {
    res.status(500).json({ message: "Driver list error", error: err.message });
  }
};

// PATCH /api/drivers/:id/inline
exports.updateDriverInline = async (req, res) => {
  try {
    await ensureDriverOpsSchema();
    const contactError = tidyDriverContact(req.body, { phone: "phone", name: "fullName" });
    if (contactError) return res.status(400).json(contactError);
    const { id } = req.params;
    const [[existing]] = await db.query(`SELECT * FROM drivers WHERE id = ?`, [id]);
    if (!existing) return res.status(404).json({ message: "Driver not found." });

    const fieldMap = {
      fullName: "full_name",
      employeeCode: "employee_code",
      phone: "phone",
      homeDepot: "home_depot",
      licenceExpiry: "license_expiry",
      medicalExpiry: "medical_expiry",
      cpcExpiry: "cpc_expiry",
      tachoExpiry: "tacho_card_expiry",
      dvlaCheck: "dvla_check_date",
      penaltyPoints: "penalty_points",
      onboardingStatus: "onboarding_status",
      shiftStatus: "shift_status",
      complianceStatus: "compliance_status",
      internalScore: "internal_score"
    };
    const allowedValues = {
      onboarding_status: new Set(["new", "docs_pending", "approved", "rejected"]),
      shift_status: new Set(["ready", "on_trip", "rest", "review"]),
      compliance_status: new Set(["clear", "review", "blocked"])
    };

    const updates = [];
    const values = [];
    for (const [clientField, column] of Object.entries(fieldMap)) {
      if (!Object.prototype.hasOwnProperty.call(req.body, clientField)) continue;
      let value = req.body[clientField];
      if (allowedValues[column] && !allowedValues[column].has(value)) {
        return res.status(400).json({ message: `Invalid ${clientField} value.` });
      }
      if (column === "internal_score") value = value === "" || value == null ? null : Number(value);
      if (["license_expiry", "medical_expiry", "cpc_expiry", "tacho_card_expiry", "dvla_check_date"].includes(column)) value = value || null;
      if (column === "penalty_points") {
        value = value === "" || value == null ? null : Number(value);
        if (value !== null && (!Number.isInteger(value) || value < 0 || value > 30)) return res.status(400).json({ message: "Penalty points must be a whole number from 0 to 30." });
      }
      if (["phone", "home_depot"].includes(column)) value = value || null;
      if (column === "full_name") {
        value = String(value || "").trim();
        if (!value) return res.status(400).json({ message: "Driver name cannot be empty." });
      }
      updates.push(`${column}=?`);
      values.push(value);
    }

    if (updates.length === 0) {
      return res.status(400).json({ message: "No editable driver fields supplied." });
    }

    await db.query(`UPDATE drivers SET ${updates.join(", ")} WHERE id=?`, [...values, id]);
    const [[updated]] = await db.query(`SELECT * FROM drivers WHERE id = ?`, [id]);
    if (updated.user_id && updated.full_name !== existing.full_name) {
      await db.query(`UPDATE users SET name=? WHERE id=? AND role='driver'`, [updated.full_name, updated.user_id]);
    }
    await logActivity(req, {
      module: "drivers",
      action: "inline_update",
      entityType: "driver",
      entityId: id,
      entityLabel: updated.full_name,
      details: { changes: buildChangeSet(existing, updated, Object.values(fieldMap)) }
    });
    res.json({ message: "Driver table updated." });
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") {
      return res.status(409).json({ message: "Driver name/code conflicts with an existing record." });
    }
    res.status(500).json({ message: "Driver inline update error", error: err.message });
  }
};

// GET /api/drivers/:id
exports.getDriverById = async (req, res) => {
  try {
    const { id } = req.params;

    const [[d]] = await db.query(
      `SELECT d.*, u.email, u.role FROM drivers d LEFT JOIN users u ON d.user_id = u.id WHERE d.id = ?`, [id]
    );
    if (!d) return res.status(404).json({ message: "Driver not found." });

    const [docs] = await db.query(
      `SELECT * FROM driver_documents WHERE driver_id = ? ORDER BY expiry_date ASC`, [id]
    );

    const [trips] = await db.query(
      `SELECT t.id, t.trip_code, t.dispatch_status, t.priority_level,
              t.planned_departure, t.actual_departure, t.actual_arrival, t.freight_amount_gbp,
              r.origin_hub, r.destination_hub,
              v.registration_number
       FROM trips t
       LEFT JOIN routes   r ON t.route_id  = r.id
       LEFT JOIN vehicles v ON t.vehicle_id = v.id
       WHERE t.driver_id = ?
       ORDER BY t.created_at DESC LIMIT 20`, [id]
    );

    const [shifts] = await db.query(
      `SELECT * FROM driver_shifts WHERE driver_id = ? ORDER BY shift_start DESC LIMIT 10`, [id]
    );

    const complianceTone = { clear: "success", review: "warning", blocked: "danger" };
    // Same dispatch check as the Drivers list and job assignment (utils/dispatchCompliance.js).
    const dispatchBlockers = d.archived_at ? [] : ((await driverBlockers(db, [d.id])).get(Number(d.id))?.all || []);
    const dispatchTone   = { active: "success", loading: "warning", blocked: "danger", planned: "neutral", completed: "neutral" };
    const verifyTone     = { valid: "success", expiring: "warning", expired: "danger", pending: "neutral" };

    res.json({
      id: d.id,
      employeeCode: d.employee_code,
      fullName: d.full_name,
      phone: d.phone,
      email: d.email,
      address: d.address,
      postcode: d.postcode,
      dateOfBirth: fmtDate(d.date_of_birth),
      nationalInsurance: canSeeBankDetails(req.sessionUser) ? d.national_insurance : null,
      homeDepot: d.home_depot,
      onboardingStatus: d.onboarding_status,
      shiftStatus: d.shift_status,
      complianceStatus: d.compliance_status,
      complianceTone: complianceTone[d.compliance_status] || "neutral",
      dispatchBlockers,
      archived: Boolean(d.archived_at),
      assignedVehicleId: d.assigned_vehicle_id,
      salaryGbp: req.sessionUser?.role === "admin" ? d.salary_gbp : null,
      commissionRate: req.sessionUser?.role === "admin" ? d.commission_rate : null,
      dvlaCheckDate: d.dvla_check_date ? String(d.dvla_check_date).slice(0, 10) : null,
      penaltyPoints: d.penalty_points ?? null,
      internalScore: d.internal_score,
      accidentIncidentRecord: d.accident_incident_record,
      penaltyDeductionRecord: d.penalty_deduction_record,
      since: fmtDate(d.created_at),

      licence: {
        number: d.license_number,
        expiry: fmtDate(d.license_expiry),
        expiryTone: expiryTone(d.license_expiry),
        daysLeft: daysUntil(d.license_expiry)
      },
      medical: {
        expiry: fmtDate(d.medical_expiry),
        expiryTone: expiryTone(d.medical_expiry),
        daysLeft: daysUntil(d.medical_expiry)
      },
      cpc: {
        number: d.cpc_number,
        expiry: fmtDate(d.cpc_expiry),
        expiryTone: expiryTone(d.cpc_expiry),
        daysLeft: daysUntil(d.cpc_expiry)
      },
      tacho: {
        cardNumber: d.tacho_card_number,
        expiry: fmtDate(d.tacho_card_expiry),
        expiryTone: expiryTone(d.tacho_card_expiry),
        daysLeft: daysUntil(d.tacho_card_expiry)
      },
      emergency: {
        name: d.emergency_contact_name,
        phone: d.emergency_contact_phone
      },
      bank: canSeeBankDetails(req.sessionUser)
        ? { sortCode: d.bank_sort_code, accountNumber: d.bank_account_number }
        : null,

      documents: docs.map(doc => ({
        id: doc.id,
        type: doc.document_type,
        number: doc.document_number,
        expiry: fmtDate(doc.expiry_date),
        expiryTone: expiryTone(doc.expiry_date),
        daysLeft: daysUntil(doc.expiry_date),
        status: doc.verification_status,
        statusTone: verifyTone[doc.verification_status] || "neutral"
      })),

      trips: trips.map(t => ({
        id: t.id,
        code: t.trip_code,
        lane: t.origin_hub && t.destination_hub ? `${t.origin_hub} → ${t.destination_hub}` : "Custom route",
        vehicle: t.registration_number || "—",
        departure: fmtDate(t.planned_departure),
        status: t.dispatch_status,
        statusTone: dispatchTone[t.dispatch_status] || "neutral",
        freight: t.freight_amount_gbp ? `£${Number(t.freight_amount_gbp).toLocaleString("en-GB", { minimumFractionDigits: 2 })}` : "—"
      })),

      shifts: shifts.map(s => ({
        id: s.id,
        start: fmtDateTime(s.shift_start),
        end: fmtDateTime(s.shift_end),
        totalHours: s.total_hours ? `${s.total_hours}h` : "—",
        status: s.status
      }))
    });
  } catch (err) {
    res.status(500).json({ message: "Driver detail error", error: err.message });
  }
};

// POST /api/drivers
exports.createDriver = async (req, res) => {
  const contactError = tidyDriverContact(req.body, { phone: "phone", emergency: "emergency_contact_phone", name: "full_name" });
  if (contactError) return res.status(400).json(contactError);
  const fullName = String(req.body.full_name || "").trim();
  const loginEmail = String(req.body.email || "").trim().toLowerCase();
  const loginPassword = String(req.body.password || "");

  // Validated before a pooled connection opens a transaction (an early return used to leave it open).
  if (!fullName) return res.status(400).json({ field: "full_name", message: "Enter the driver's name." });
  if (loginEmail || loginPassword) {
    if (!loginEmail) return res.status(400).json({ field: "email", message: "Enter a login email too, or clear the password to skip the driver login." });
    if (!loginPassword) return res.status(400).json({ field: "password", message: "Enter a password too, or clear the email to skip the driver login." });
    if (!EMAIL_PATTERN.test(loginEmail)) return res.status(400).json({ field: "email", message: `"${loginEmail}" is not an email address. It should look like name@company.co.uk.` });
    if (loginPassword.length < MIN_DRIVER_PASSWORD) {
      return res.status(400).json({ field: "password", message: `Password must be at least ${MIN_DRIVER_PASSWORD} characters. It has ${loginPassword.length}.` });
    }
  }

  // Anything that uses the shared pool runs before this connection is taken or after it is given back.
  // Waiting for a second connection while holding one freezes the whole server once every connection is
  // held this way (10 drivers saved at the same moment).
  try {
    await ensureDriverOpsSchema();
  } catch (err) {
    return res.status(500).json({ message: "Driver create error", error: err.message });
  }

  let created;
  const bankAllowed = canSeeBankDetails(req.sessionUser);
  const conn = await db.getConnection();
  let codeLocked = false;
  try {
    if (!req.body.employee_code) {
      await lockDriverCodes(conn);
      codeLocked = true;
    }
    if (loginEmail) {
      const [[taken]] = await conn.query(`SELECT id FROM users WHERE email = ?`, [loginEmail]);
      if (taken) return res.status(409).json({ field: "email", message: `${loginEmail} is already used by another login. Use a different email for this driver.` });
    }
    await conn.beginTransaction();

    let {
      full_name, employee_code, phone, home_depot, address, postcode,
      date_of_birth, national_insurance,
      license_number, license_expiry,
      medical_expiry,
      cpc_number, cpc_expiry,
      tacho_card_number, tacho_card_expiry,
      emergency_contact_name, emergency_contact_phone,
      bank_sort_code, bank_account_number,
      assigned_vehicle_id, salary_gbp, commission_rate, internal_score,
      accident_incident_record, penalty_deduction_record,
      onboarding_status, compliance_status
    } = req.body;
    full_name = fullName;

    employee_code = employee_code || await nextDriverCode(conn);
    license_number = license_number || "Pending";
    // A missing date stays empty ("not recorded"), which blocks dispatch until it is filled in.
    license_expiry = license_expiry || null;
    medical_expiry = medical_expiry || null;

    let userId = null;

    if (loginEmail) {
      const hash = await bcrypt.hash(loginPassword, 10);
      const [uRes] = await conn.query(
        `INSERT INTO users (name, email, password, role) VALUES (?, ?, ?, 'driver')`,
        [full_name, loginEmail, hash]
      );
      userId = uRes.insertId;
    }

    const [result] = await conn.query(
      `INSERT INTO drivers
         (user_id, employee_code, full_name, phone, home_depot, address, postcode,
          date_of_birth, national_insurance,
          license_number, license_expiry, medical_expiry,
          cpc_number, cpc_expiry, tacho_card_number, tacho_card_expiry,
          emergency_contact_name, emergency_contact_phone,
          bank_sort_code, bank_account_number,
          assigned_vehicle_id, salary_gbp, commission_rate, internal_score,
          accident_incident_record, penalty_deduction_record,
          onboarding_status, shift_status, compliance_status)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        userId,
        employee_code, full_name, phone || null, home_depot || null,
        address || null, postcode || null,
        date_of_birth || null, bankAllowed ? national_insurance || null : null,
        license_number, license_expiry, medical_expiry,
        cpc_number || null, cpc_expiry || null,
        tacho_card_number || null, tacho_card_expiry || null,
        emergency_contact_name || null, emergency_contact_phone || null,
        bankAllowed ? bank_sort_code || null : null, bankAllowed ? bank_account_number || null : null,
        assigned_vehicle_id || null,
        req.sessionUser?.role === "admin" ? salary_gbp || null : null,
        req.sessionUser?.role === "admin" ? commission_rate || null : null,
        internal_score || null,
        accident_incident_record || null, penalty_deduction_record || null,
        onboarding_status || "new",
        "review",
        compliance_status || "review"
      ]
    );
    const licenceCheck = await saveLicenceCheck(conn, result.insertId, req.body);
    if (licenceCheck) {
      await conn.rollback();
      return res.status(400).json({ message: licenceCheck });
    }

    await conn.commit();
    created = { id: result.insertId, employee_code, compliance_status: compliance_status || "review" };
  } catch (err) {
    await conn.rollback();
    if (err.code === "ER_DUP_ENTRY") {
      const emailTaken = /email/i.test(String(err.sqlMessage).split("for key").pop());
      return res.status(409).json(emailTaken
        ? { field: "email", message: `${loginEmail} is already used by another login. Use a different email for this driver.` }
        : { message: "Employee code already exists." });
    }
    console.error("Driver create error:", err);
    res.status(500).json({ message: "Driver create error", error: err.message });
  } finally {
    if (codeLocked) await unlockDriverCodes(conn).catch(() => conn.destroy());
    conn.release();
  }

  await logActivity(req, {
    module: "drivers",
    action: "create",
    entityType: "driver",
    entityId: created.id,
    entityLabel: fullName,
    details: { employee_code: created.employee_code, compliance_status: created.compliance_status }
  });
  res.status(201).json({ message: "Driver created.", id: created.id });
};

// Optional login changes on edit: create a login for a driver without one, or reset the password.
// Resetting signs the driver out of every device.
async function updateDriverLogin(driver, body) {
  const password = String(body.password || "");
  const email = String(body.email || "").trim().toLowerCase();
  if (!password) return {};
  if (password.length < MIN_DRIVER_PASSWORD) {
    return { status: 400, field: "password", error: `Password must be at least ${MIN_DRIVER_PASSWORD} characters. It has ${password.length}.` };
  }
  const hash = await bcrypt.hash(password, 10);

  if (driver.user_id) {
    await db.query(`UPDATE users SET password=? WHERE id=? AND role='driver'`, [hash, driver.user_id]);
    await revokeUserSessions(driver.user_id);
    return { message: "Password reset; the driver must sign in again." };
  }

  if (!EMAIL_PATTERN.test(email)) {
    return { status: 400, field: "email", error: email ? `"${email}" is not an email address. It should look like name@company.co.uk.` : "Enter a login email to create the driver login." };
  }
  const [[taken]] = await db.query(`SELECT id FROM users WHERE email = ?`, [email]);
  if (taken) return { status: 409, field: "email", error: `${email} is already used by another login. Use a different email for this driver.` };
  const [created] = await db.query(
    `INSERT INTO users (name, email, password, role) VALUES (?, ?, ?, 'driver')`,
    [driver.full_name, email, hash]
  );
  await db.query(`UPDATE drivers SET user_id=? WHERE id=?`, [created.insertId, driver.id]);
  return { message: "Driver login created." };
}

// DVLA licence check date and penalty points (only fields that were sent). Returns an error message or null.
async function saveLicenceCheck(conn, driverId, body) {
  const updates = [];
  const values = [];
  if (Object.hasOwn(body, "dvla_check_date")) {
    const value = body.dvla_check_date || null;
    if (value && !/^\d{4}-\d{2}-\d{2}$/.test(String(value))) return "DVLA check date must be a valid date.";
    updates.push("dvla_check_date=?");
    values.push(value);
  }
  if (Object.hasOwn(body, "penalty_points")) {
    const raw = body.penalty_points;
    const value = raw === "" || raw == null ? null : Number(raw);
    if (value !== null && (!Number.isInteger(value) || value < 0 || value > 30)) return "Penalty points must be a whole number from 0 to 30.";
    updates.push("penalty_points=?");
    values.push(value);
  }
  if (updates.length) await conn.query(`UPDATE drivers SET ${updates.join(", ")} WHERE id=?`, [...values, driverId]);
  return null;
}

// A changed bank account or NI number must show in the activity report (it decides where pay goes), but
// not in full: only the last digits are kept there.
function bankChanges(before, after) {
  const last = value => (value ? `ending ${String(value).slice(-3)}` : "empty");
  const changed = ["bank_sort_code", "bank_account_number", "national_insurance"]
    .filter(key => String(before[key] || "") !== String(after[key] || ""));
  return changed.length
    ? { private_changes: Object.fromEntries(changed.map(key => [key, { before: last(before[key]), after: last(after[key]) }])) }
    : {};
}

// PUT /api/drivers/:id
exports.updateDriver = async (req, res) => {
  try {
    await ensureDriverOpsSchema();
    const contactError = tidyDriverContact(req.body, { phone: "phone", emergency: "emergency_contact_phone", name: "full_name" });
    if (contactError) return res.status(400).json(contactError);
    const { id } = req.params;
    const [[existing]] = await db.query(`SELECT * FROM drivers WHERE id = ?`, [id]);
    if (!existing) return res.status(404).json({ message: "Driver not found." });
    const bankAllowed = canSeeBankDetails(req.sessionUser);

    const {
      full_name, employee_code, phone, home_depot, address, postcode,
      date_of_birth, national_insurance,
      license_number, license_expiry, medical_expiry,
      cpc_number, cpc_expiry, tacho_card_number, tacho_card_expiry,
      emergency_contact_name, emergency_contact_phone,
      bank_sort_code, bank_account_number,
      assigned_vehicle_id, salary_gbp, commission_rate, internal_score,
      accident_incident_record, penalty_deduction_record,
      onboarding_status, shift_status, compliance_status
    } = req.body;

    await db.query(
      `UPDATE drivers SET
         full_name=?, employee_code=?, phone=?, home_depot=?, address=?, postcode=?,
         date_of_birth=?, national_insurance=?,
         license_number=?, license_expiry=?, medical_expiry=?,
         cpc_number=?, cpc_expiry=?, tacho_card_number=?, tacho_card_expiry=?,
         emergency_contact_name=?, emergency_contact_phone=?,
         bank_sort_code=?, bank_account_number=?,
         assigned_vehicle_id=?, salary_gbp=?, commission_rate=?, internal_score=?,
         accident_incident_record=?, penalty_deduction_record=?,
         onboarding_status=?, shift_status=?, compliance_status=?
       WHERE id=?`,
      [
        full_name || existing.full_name,
        employee_code || existing.employee_code,
        phone || null,
        home_depot ?? existing.home_depot ?? null,
        address ?? existing.address ?? null,
        postcode ?? existing.postcode ?? null,
        date_of_birth || existing.date_of_birth || null,
        (bankAllowed ? national_insurance : null) ?? existing.national_insurance ?? null,
        license_number || existing.license_number,
        license_expiry || existing.license_expiry,
        medical_expiry || existing.medical_expiry,
        cpc_number || existing.cpc_number || null,
        cpc_expiry || existing.cpc_expiry || null,
        tacho_card_number || existing.tacho_card_number || null,
        tacho_card_expiry || existing.tacho_card_expiry || null,
        emergency_contact_name ?? existing.emergency_contact_name ?? null,
        emergency_contact_phone ?? existing.emergency_contact_phone ?? null,
        (bankAllowed ? bank_sort_code : null) ?? existing.bank_sort_code ?? null,
        (bankAllowed ? bank_account_number : null) ?? existing.bank_account_number ?? null,
        assigned_vehicle_id ?? existing.assigned_vehicle_id ?? null,
        // Only admins see or change pay (UK GDPR); employees keep the stored value.
        req.sessionUser?.role === "admin" ? salary_gbp ?? existing.salary_gbp ?? null : existing.salary_gbp ?? null,
        req.sessionUser?.role === "admin" ? commission_rate ?? existing.commission_rate ?? null : existing.commission_rate ?? null,
        internal_score ?? existing.internal_score ?? null,
        accident_incident_record ?? existing.accident_incident_record ?? null,
        penalty_deduction_record ?? existing.penalty_deduction_record ?? null,
        onboarding_status || existing.onboarding_status || "new",
        shift_status || existing.shift_status || "review",
        compliance_status || existing.compliance_status || "review",
        id
      ]
    );

    const licenceCheck = await saveLicenceCheck(db, id, req.body);
    if (licenceCheck) return res.status(400).json({ message: licenceCheck });

    const loginResult = await updateDriverLogin(existing, req.body);
    if (loginResult.error) return res.status(loginResult.status).json({ field: loginResult.field, message: loginResult.error });

    const [[updated]] = await db.query(`SELECT * FROM drivers WHERE id = ?`, [id]);
    if (updated.user_id) {
      await db.query(`UPDATE users SET name=? WHERE id=? AND role='driver'`, [updated.full_name, updated.user_id]);
    }
    await logActivity(req, {
      module: "drivers",
      action: "update",
      entityType: "driver",
      entityId: id,
      entityLabel: updated.full_name,
      details: { changes: buildChangeSet(existing, updated, ["full_name", "employee_code", "phone", "home_depot", "license_number", "license_expiry", "medical_expiry", "assigned_vehicle_id", "salary_gbp", "commission_rate", "internal_score", "accident_incident_record", "penalty_deduction_record", "onboarding_status", "shift_status", "compliance_status"]), ...bankChanges(existing, updated) }
    });
    res.json({ message: loginResult.message ? `Driver updated. ${loginResult.message}` : "Driver updated." });
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") return res.status(409).json({ message: "Employee code or email already exists." });
    console.error("Driver update error:", err);
    res.status(500).json({ message: "Driver update error", error: err.message });
  }
};

// DELETE /api/drivers/:id
// Only for drivers with no history (e.g. created by mistake). Deleting cascades PODs, walkaround checks,
// shifts, expenses and messages, so anyone who has worked is archived instead.
exports.deleteDriver = async (req, res) => {
  const conn = await db.getConnection();
  try {
    const { id } = req.params;

    const [[driver]] = await conn.query(`SELECT id, user_id, full_name, employee_code FROM drivers WHERE id = ?`, [id]);
    if (!driver) return res.status(404).json({ message: "Driver not found." });

    const history = await driverHistoryCounts(conn, id);
    if (Object.keys(history).length) {
      return res.status(409).json({
        code: "DRIVER_HAS_HISTORY",
        message: `${driver.full_name} has job or compliance history, so they cannot be deleted. Archive the driver instead.`,
        history
      });
    }

    await conn.beginTransaction();
    try {
      await conn.query(`DELETE FROM driver_push_tokens WHERE driver_id = ?`, [id]);
    } catch (error) {
      if (error.code !== "ER_NO_SUCH_TABLE") throw error;
    }
    await conn.query(`DELETE FROM drivers WHERE id = ?`, [id]);
    // The login goes with the driver; it used to be left behind and could still sign in.
    if (driver.user_id) await conn.query(`DELETE FROM users WHERE id = ? AND role = 'driver'`, [driver.user_id]);
    await conn.commit();
    if (driver.user_id) await revokeUserSessions(driver.user_id);

    await logActivity(req, { module: "drivers", action: "delete", entityType: "driver", entityId: id, entityLabel: driver.full_name, details: { employee_code: driver.employee_code, removedLogin: Boolean(driver.user_id) } });
    res.json({ message: "Driver deleted." });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ message: "Driver delete error", error: err.message });
  } finally {
    conn.release();
  }
};

// PATCH /api/drivers/:id/archive  { archived: true|false }
// Archiving keeps every record, blocks dispatch and the driver app; restoring sends the driver back to compliance review.
exports.setDriverArchived = async (req, res) => {
  try {
    await ensureDriverOpsSchema();
    const { id } = req.params;
    const archived = req.body.archived !== false;
    const [[driver]] = await db.query(`SELECT id, user_id, full_name, archived_at FROM drivers WHERE id = ?`, [id]);
    if (!driver) return res.status(404).json({ message: "Driver not found." });

    if (archived) {
      const [[onRoad]] = await db.query(
        `SELECT trip_code FROM trips WHERE driver_id = ? AND deleted_at IS NULL AND dispatch_status IN ('loading','active') LIMIT 1`,
        [id]
      );
      if (onRoad) return res.status(409).json({ message: `${driver.full_name} is on job ${onRoad.trip_code}. Reassign or finish it before archiving.` });

      const [takenOff] = await db.query(`SELECT id FROM trips WHERE driver_id = ? AND deleted_at IS NULL AND dispatch_status = 'planned'`, [id]);
      for (const trip of takenOff) await addHistory(db, trip.id, { kind: "asset", tone: "danger", label: `Driver taken off: ${driver.full_name}`, reason: "The driver was archived" }, { actorName: req.sessionUser?.name });
      await db.query(
        `UPDATE trips SET driver_id = NULL WHERE driver_id = ? AND deleted_at IS NULL AND dispatch_status = 'planned'`,
        [id]
      );
      await db.query(
        `UPDATE drivers SET archived_at = NOW(), compliance_status = 'blocked', shift_status = 'review' WHERE id = ?`,
        [id]
      );
      if (driver.user_id) await revokeUserSessions(driver.user_id);
    } else {
      await db.query(
        `UPDATE drivers SET archived_at = NULL, compliance_status = 'review', shift_status = 'review' WHERE id = ?`,
        [id]
      );
    }

    await logActivity(req, {
      module: "drivers",
      action: archived ? "archive" : "restore",
      entityType: "driver",
      entityId: id,
      entityLabel: driver.full_name
    });
    res.json({ message: archived ? "Driver archived." : "Driver restored for compliance review." });
  } catch (err) {
    res.status(500).json({ message: "Driver archive error", error: err.message });
  }
};

// POST /api/drivers/:id/documents
exports.addDocument = async (req, res) => {
  try {
    const { id } = req.params;
    const { document_type, document_number, expiry_date, verification_status } = req.body;

    const missingDoc = firstMissing(req.body, [["document_type", "Choose the document type."], ["expiry_date", "Enter the expiry date."]]);
    if (missingDoc) return res.status(400).json(missingDoc);

    const days = daysUntil(expiry_date);
    const autoStatus = days < 0 ? "expired" : days < 30 ? "expiring" : verification_status || "pending";

    const [result] = await db.query(
      `INSERT INTO driver_documents (driver_id, document_type, document_number, expiry_date, verification_status)
       VALUES (?, ?, ?, ?, ?)`,
      [id, document_type, document_number || "", expiry_date, autoStatus]
    );

    await logActivity(req, { module: "drivers", action: "create", entityType: "driver_document", entityId: result.insertId, entityLabel: document_type, details: { driver_id: id, expiry_date } });
    res.status(201).json({ message: "Document added.", id: result.insertId });
  } catch (err) {
    res.status(500).json({ message: "Document add error", error: err.message });
  }
};

// PUT /api/drivers/:id/documents/:docId
exports.updateDocument = async (req, res) => {
  try {
    const { id, docId } = req.params;
    const { document_type, document_number, expiry_date, verification_status } = req.body;

    const days = daysUntil(expiry_date);
    const autoStatus = days !== null && days < 0 ? "expired" : days < 30 ? "expiring" : verification_status || "pending";

    await db.query(
      `UPDATE driver_documents SET document_type=?, document_number=?, expiry_date=?, verification_status=?
       WHERE id=? AND driver_id=?`,
      [document_type, document_number || "", expiry_date, autoStatus, docId, id]
    );

    await logActivity(req, { module: "drivers", action: "update", entityType: "driver_document", entityId: docId, entityLabel: document_type, details: { driver_id: id, expiry_date } });
    res.json({ message: "Document updated." });
  } catch (err) {
    res.status(500).json({ message: "Document update error", error: err.message });
  }
};

// DELETE /api/drivers/:id/documents/:docId
exports.deleteDocument = async (req, res) => {
  try {
    const { id, docId } = req.params;
    await db.query(`DELETE FROM driver_documents WHERE id=? AND driver_id=?`, [docId, id]);
    await logActivity(req, { module: "drivers", action: "delete", entityType: "driver_document", entityId: docId, details: { driver_id: id } });
    res.json({ message: "Document removed." });
  } catch (err) {
    res.status(500).json({ message: "Document delete error", error: err.message });
  }
};

// Shared with driverPushController so push-token routes resolve the driver exactly like every other /me route.
exports.getDriverFromSession = getDriverFromSession;
// Shared with driverDropController so a drop follows the same shift, alert and return-stop rules as the whole job.
exports.dropHelpers = { createControlRoomAlert, ensureDriverOpsSchema, extractPostcode, hasActiveShift, loadDrops };

// GET /api/drivers/me/messages/unread-count — read-only, unlike GET /me/messages which marks everything read.
exports.getMyUnreadMessageCount = async (req, res) => {
  try {
    await ensureDriverOpsSchema();
    const driver = await getDriverFromSession(req);
    if (!driver) return res.status(404).json({ message: "Driver profile not linked." });
    const [[row]] = await db.query(
      `SELECT COUNT(*) AS unread FROM driver_messages WHERE driver_id=? AND sender_role <> 'driver' AND is_read=0`,
      [driver.id]
    );
    res.json({ unreadCount: Number(row?.unread || 0) });
  } catch (err) {
    res.status(500).json({ message: "Unread count error", error: err.message });
  }
};
