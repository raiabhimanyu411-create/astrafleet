const db = require("../db/connection");
const { bookTrailer, bookVehicle, releaseTrailer, releaseVehicle, setTrailerStatus, setVehicleStatus, trailerNeededBlock } = require("../utils/assetStatus");
const { fillStopTimes, validateSchedule, normalisePlan, mergeJobUpdate, workMins } = require('../utils/jobPlanning');
const { emitDriverChatMessage, emitDriverJobAssigned, emitJobUpdate } = require("../realtime");
const { getActor, logActivity, requireDeleteReason } = require("../utils/auditLogger");
const { buildRouteProgress } = require("../utils/routeProgress");
const { loadDropOutcomes } = require("../utils/dropOutcomes");
const { buildDriverTimeline, describeStops, loadDropOutcomesByTrip } = require("../utils/dropProgress");
const { actualDurationMins, assessPunctuality, buildJobPoints, nextPoint } = require("../utils/jobPunctuality");
const { describeRoute } = require("../utils/jobRoute");
const { bookingBlock, customerLedgers, findCustomerByName } = require("../utils/customerAccounts");
const {
  describeGoods, ensureJobGoodsSchema, goodsByTrip, goodsFreight, goodsText, handoversByTrip, mostOnBoard, readGoodsLines, sameName, stopTypeFromGoods, workAt
} = require("../utils/jobGoods");
const { REASON_NEEDED, handoverTimeline, jobHasStarted, recordHandover } = require("../utils/jobHandover");
const { noteToDriver } = require("../utils/driverNotice");
const { addHistory } = require("../utils/jobHistory");
const { addressOf, jobHistory } = require("../utils/jobLive");
const { drivenPath } = require("../utils/gpsRoad");
const { extractUkPostcode } = require("../utils/postcodeGeo");
const { currentCostSettings, resolveCostSettings, snapshotCostSettings } = require("../utils/jobCostSettings");
const { getSettingsMap, settingNumber } = require("./settingsController");
const { ensureComplianceSchema } = require("../utils/complianceSchema");
const { canSeeMoney } = require("../utils/workspaceRoles");
const { checkNotBusyNow, checkScheduleClashes, openWindows } = require("../utils/scheduleConflicts");

// Job cost / profit / margin keys. Removed from responses for office roles that must not see the
// company's margins (utils/workspaceRoles.js); freight (the customer's price) stays visible.
const MONEY_KEYS = new Set(["economics", "profitLossValue", "profitLoss", "isProfitable", "costSettings"]);
function withoutMoney(value) {
  if (Array.isArray(value)) return value.map(withoutMoney);
  if (!value || typeof value !== "object" || value instanceof Date) return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !MONEY_KEYS.has(key)).map(([key, item]) => [key, withoutMoney(item)]));
}
// Adds booked_windows (open jobs with their times) to driver / truck / trailer pick-list rows.
async function bookedWindows(conn, kind, rows) {
  const windows = await openWindows(conn, kind, rows.map((row) => row.id));
  return rows.map((row) => ({ ...row, booked_windows: windows.get(Number(row.id)) || [] }));
}
function guardMoney(req, res) {
  if (canSeeMoney(req.sessionUser)) return;
  const send = res.json.bind(res);
  res.json = (body) => send(withoutMoney(body));
}
const maintenanceController = require("./maintenanceController");
const { annotateDispatchBlockers, annotateDriverBlockers, canOverride, checkAssetsDispatchable, checkJobStartable, driverBlockers, jobComplianceIssues, recordOverride } = require("../utils/dispatchCompliance");
const {
  addWallMinutes,
  dateTimeKey,
  fmtUkDateTime,
  fmtUkTime,
  isDateTimeKey,
  ukNowDateTimeKey,
  wallMinutesBetween
} = require("../utils/jobDateTimes");

function fmtDate(d) {
  if (!d) return "—";
  return new Date(d).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
}
function fmtDateTime(d) {
  return fmtUkDateTime(d);
}
function fmtAmount(n) {
  if (n == null) return "—";
  return `£${Number(n).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
function rawDateTime(d) {
  return dateTimeKey(d);
}
function fmtTime(d) {
  return fmtUkTime(d);
}
const dispatchTone = { active: "success", loading: "warning", blocked: "danger", planned: "neutral", completed: "neutral" };
const priorityTone = { standard: "neutral", priority: "warning", critical: "danger" };
const driverStatusLabel = {
  unassigned: "No driver assigned",
  offered: "Offered",
  accepted: "Accepted",
  arrived_pickup: "Arrived at pickup",
  loaded: "Loaded",
  in_transit: "In transit",
  arrived_drop: "Arrived at drop",
  delivered: "Delivered",
  failed_delivery: "Failed delivery",
  declined: "Declined",
  taken_over: "Trip taken over"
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
  declined: "danger",
  taken_over: "success"
};
const stopStatusLabel = {
  pending: "Pending",
  arrived: "Arrived",
  completed: "Completed",
  skipped: "Skipped"
};

let driverOpsSchemaReady = false;
let softDeleteSchemaReady = false;
let jobCostSchemaReady = false;
let referenceSchemaReady = false;
const DEFAULT_LOADING_MINS = 90;
const DEFAULT_UNLOADING_MINS = 90;

function effectiveLoadingMins(rowOrValue) {
  const value = typeof rowOrValue === "object" ? rowOrValue?.loading_duration_mins : rowOrValue;
  return Number(value ?? DEFAULT_LOADING_MINS);
}

function effectiveUnloadingMins(rowOrValue) {
  if (typeof rowOrValue === "object") return Number(rowOrValue?.unloading_duration_mins ?? DEFAULT_UNLOADING_MINS);
  return Number(rowOrValue ?? DEFAULT_UNLOADING_MINS);
}

function optionalNonNegativeNumber(value) {
  if (value === "" || value == null) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

const MAX_DWELL_MINS = 12 * 60;
// Longest gap from leaving collection to arriving at delivery (same limit in JobFormPage.jsx). More is almost
// always a wrong date, and every hour is costed for driver and truck (an 18-day typo showed a £13k loss).
const MAX_TRAVEL_MINS = 4 * 24 * 60;

// validateJobTiming returns a message, or { field, message } when one box is clearly at fault.
const timingBody = issue => (typeof issue === "string" ? { message: issue } : issue);

function validateJobTiming(body) {
  const fields = [
    ["Collection arrival", body.planned_departure],
    ["Collection departure", body.loading_done_time],
    ["Delivery arrival", body.calculated_arrival],
    ["Delivery departure", body.calculated_unload_end],
    ["Delivery deadline", body.delivery_deadline]
  ];
  for (const [label, value] of fields) {
    if (value && !isDateTimeKey(value)) return `${label} must contain a valid UK date and time.`;
  }
  const ordered = [
    ["Collection departure cannot be before collection arrival.", body.planned_departure, body.loading_done_time],
    ["Delivery arrival cannot be before collection departure.", body.loading_done_time, body.calculated_arrival],
    ["Delivery departure cannot be before delivery arrival.", body.calculated_arrival, body.calculated_unload_end]
  ];
  for (const [message, start, end] of ordered) {
    if (start && end && wallMinutesBetween(start, end) < 0) return message;
  }
  // Counted from collection departure, or collection arrival when the departure is left blank, to
  // delivery arrival (or delivery departure), so leaving a box empty does not skip the check.
  const travelStart = body.loading_done_time || body.planned_departure;
  const travelEnd = body.calculated_arrival || body.calculated_unload_end;
  if (travelStart && travelEnd && isDateTimeKey(travelStart) && isDateTimeKey(travelEnd)) {
    const travelMins = wallMinutesBetween(travelStart, travelEnd);
    if (travelMins > MAX_TRAVEL_MINS) {
      const days = Math.round(travelMins / 1440);
      return { field: "calculated_arrival", message: `Delivery is about ${days} days after collection. Check the delivery date: a job can be at most 4 days from collection to delivery.` };
    }
  }
  for (const [index, stop] of (Array.isArray(body.stops) ? body.stops : []).entries()) {
    if (stop.planned_arrival && !isDateTimeKey(stop.planned_arrival)) return `Stop ${index + 2} arrival must contain a valid UK date and time.`;
    if (stop.planned_departure && !isDateTimeKey(stop.planned_departure)) return `Stop ${index + 2} departure must contain a valid UK date and time.`;
    if (stop.planned_arrival && stop.planned_departure && wallMinutesBetween(stop.planned_arrival, stop.planned_departure) < 0) {
      return `Stop ${index + 2} departure cannot be before its arrival.`;
    }
  }
  if (body.delivery_deadline && body.planned_departure && wallMinutesBetween(body.planned_departure, body.delivery_deadline) < 0) {
    return "Delivery deadline cannot be before collection arrival.";
  }
  // A date typo in a collection or delivery time can otherwise turn into days of loading (and a huge cost).
  const dwellWindows = [
    ["Loading", body.planned_departure, body.loading_done_time],
    ["Unloading", body.calculated_arrival, body.calculated_unload_end]
  ];
  for (const [label, start, end] of dwellWindows) {
    if (start && end && wallMinutesBetween(start, end) > MAX_DWELL_MINS) return `${label} would take more than 12 hours. Check the dates and times.`;
  }
  const loading = optionalNonNegativeNumber(body.loading_duration_mins);
  const unloading = optionalNonNegativeNumber(body.unloading_duration_mins);
  if (body.loading_duration_mins != null && (loading == null || !Number.isInteger(loading))) return "Loading duration must be a whole number of zero or more minutes.";
  if (body.unloading_duration_mins != null && (unloading == null || !Number.isInteger(unloading))) return "Unloading duration must be a whole number of zero or more minutes.";
  if (loading > MAX_DWELL_MINS || unloading > MAX_DWELL_MINS) return "Loading and unloading durations must be 12 hours (720 minutes) or less.";
  if (body.freight_amount != null && optionalNonNegativeNumber(body.freight_amount) == null) return "Freight amount must be zero or more.";
  return validateSchedule(body);
}

function trailerStatusForJob(status) {
  if (status === "active" || status === "loading") return "in_use";
  if (status === "planned") return "planned";
  return "available";
}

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
  // Driver / trip columns the shared compliance rules read (drivers.archived_at, DVLA, overrides).
  await ensureComplianceSchema();

  await addColumnIfMissing("trips", "driver_job_status", "VARCHAR(40) DEFAULT NULL");
  await addColumnIfMissing("trips", "delivery_notes", "TEXT DEFAULT NULL");
  await addColumnIfMissing("trips", "pod_signature_data", "LONGTEXT DEFAULT NULL");
  await addColumnIfMissing("trips", "pod_photo_data", "LONGTEXT DEFAULT NULL");
  await addColumnIfMissing("trips", "failed_delivery_reason", "TEXT DEFAULT NULL");
  await addColumnIfMissing("trips", "trailer_id", "INT DEFAULT NULL");
  await addColumnIfMissing("trips", "customer_id", "INT DEFAULT NULL");
  await addColumnIfMissing("trips", "client_phone", "VARCHAR(30) DEFAULT NULL");
  await addColumnIfMissing("trips", "pickup_address", "TEXT DEFAULT NULL");
  await addColumnIfMissing("trips", "drop_address", "TEXT DEFAULT NULL");
  await addColumnIfMissing("trips", "load_type", "VARCHAR(80) DEFAULT 'general'");
  await addColumnIfMissing("trips", "load_weight_kg", "DECIMAL(10,2) DEFAULT NULL");
  await addColumnIfMissing("trips", "load_volume_cbm", "DECIMAL(10,2) DEFAULT NULL");
  await addColumnIfMissing("trips", "vehicle_type_requirement", "VARCHAR(80) DEFAULT NULL");
  await addColumnIfMissing("trips", "delivery_deadline", "DATETIME DEFAULT NULL");
  await addColumnIfMissing("trips", "dispatcher_notes", "TEXT DEFAULT NULL");
  await addColumnIfMissing("trips", "cancellation_reason", "TEXT DEFAULT NULL");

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

  // Ensure dispatch_status ENUM includes all possible statuses
  try {
    await db.query(
      `ALTER TABLE trips MODIFY COLUMN dispatch_status
       ENUM('planned','loading','active','blocked','completed','failed','cancelled')
       NOT NULL DEFAULT 'planned'`
    );
  } catch (e) {
    if (e.code !== "ER_DUP_FIELDNAME") { /* ignore no-op or already-correct */ }
  }
  await addColumnIfMissing("trips", "load_description", "TEXT DEFAULT NULL");
  await addColumnIfMissing("trips", "special_instructions", "TEXT DEFAULT NULL");
  await addColumnIfMissing("trips", "actual_departure", "DATETIME DEFAULT NULL");
  await addColumnIfMissing("trips", "actual_arrival", "DATETIME DEFAULT NULL");
  await addColumnIfMissing("trips", "eta_updated_at", "DATETIME DEFAULT NULL");
  await addColumnIfMissing("trips", "primary_drop_status", "VARCHAR(40) DEFAULT 'pending'");
  await addColumnIfMissing("trips", "primary_drop_arrived_at", "DATETIME DEFAULT NULL");
  await addColumnIfMissing("trips", "primary_drop_completed_at", "DATETIME DEFAULT NULL");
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
    `CREATE TABLE IF NOT EXISTS driver_expenses (
      id INT AUTO_INCREMENT PRIMARY KEY,
      driver_id INT NOT NULL,
      trip_id INT DEFAULT NULL,
      expense_type VARCHAR(40) NOT NULL DEFAULT 'fuel',
      amount_gbp DECIMAL(10,2) NOT NULL DEFAULT 0,
      notes VARCHAR(255) DEFAULT NULL,
      receipt_data LONGTEXT DEFAULT NULL,
      expense_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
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
      actual_arrival DATETIME DEFAULT NULL,
      status ENUM('pending','arrived','completed','skipped') NOT NULL DEFAULT 'pending',
      notes TEXT DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_job_stops_trip (trip_id),
      CONSTRAINT fk_job_stops_trip FOREIGN KEY (trip_id) REFERENCES trips (id) ON DELETE CASCADE
    ) ENGINE=InnoDB`
  );
  await addColumnIfMissing("job_stops", "planned_departure", "DATETIME DEFAULT NULL");
  await addColumnIfMissing("job_stops", "actual_departure", "DATETIME DEFAULT NULL");
  await db.query(
    `CREATE TABLE IF NOT EXISTS defect_reports (
      id INT AUTO_INCREMENT PRIMARY KEY,
      vehicle_id INT NOT NULL,
      defect_type VARCHAR(80) NOT NULL,
      description TEXT DEFAULT NULL,
      severity ENUM('low','medium','high','critical') NOT NULL DEFAULT 'medium',
      reported_by VARCHAR(120) DEFAULT NULL,
      status ENUM('open','in_progress','resolved') NOT NULL DEFAULT 'open',
      reported_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      resolved_at DATETIME DEFAULT NULL
    ) ENGINE=InnoDB`
  );
  await addColumnIfMissing("defect_reports", "defect_type", "VARCHAR(80) NOT NULL DEFAULT 'Driver report'");
  await addColumnIfMissing("defect_reports", "reported_by", "VARCHAR(120) DEFAULT NULL");

  await ensureJobGoodsSchema();
  driverOpsSchemaReady = true;
}

async function ensureSoftDeleteSchema() {
  if (softDeleteSchemaReady) return;
  await addColumnIfMissing("trips", "deleted_at", "DATETIME DEFAULT NULL");
  await addColumnIfMissing("trips", "deleted_by", "INT DEFAULT NULL");
  await addColumnIfMissing("trips", "delete_reason", "TEXT DEFAULT NULL");
  softDeleteSchemaReady = true;
}

async function ensureJobCostSchema() {
  if (jobCostSchemaReady) return;
  const [freightColumns] = await db.query("SHOW COLUMNS FROM trips LIKE 'freight_amount_gbp'");
  if (freightColumns[0]?.Null === 'NO') await db.query('ALTER TABLE trips MODIFY freight_amount_gbp DECIMAL(10,2) NULL DEFAULT NULL');
  await addColumnIfMissing("trips", "loading_done_time", "DATETIME DEFAULT NULL");
  await addColumnIfMissing("trips", "loading_duration_mins", "INT DEFAULT 90");
  await addColumnIfMissing("trips", "unloading_duration_mins", "INT DEFAULT 90");
  await addColumnIfMissing("trips", "calculated_arrival", "DATETIME DEFAULT NULL");
  await addColumnIfMissing("trips", "calculated_unload_end", "DATETIME DEFAULT NULL");
  await addColumnIfMissing("trips", "total_job_duration_mins", "INT DEFAULT NULL");
  await addColumnIfMissing("trips", "estimated_distance_km", "DECIMAL(10,2) DEFAULT NULL");
  await addColumnIfMissing("trips", "estimated_eta_mins", "INT DEFAULT NULL");
  // Tolls, Dartford Crossing, ULEZ / Clean Air Zone, London DVS and similar charges planned for the job.
  await addColumnIfMissing("trips", "planned_charges_gbp", "DECIMAL(10,2) DEFAULT NULL");
  // A truck's own fuel economy (artic vs rigid); jobs on it use this instead of the Settings average.
  await addColumnIfMissing("vehicles", "fuel_mpg", "DECIMAL(5,2) DEFAULT NULL");
  await addColumnIfMissing("trips", "delay_reason", "TEXT DEFAULT NULL");
  // Written by driver geofences; read here so pickup / Drop 1 times match on every screen.
  await addColumnIfMissing("trips", "pickup_arrived_at", "DATETIME DEFAULT NULL");
  await addColumnIfMissing("trips", "primary_drop_departed_at", "DATETIME DEFAULT NULL");
  await addColumnIfMissing("trips", "cost_settings_json", "TEXT DEFAULT NULL");
  jobCostSchemaReady = true;
}

async function ensureReferenceSchema() {
  if (referenceSchemaReady) return;
  await addColumnIfMissing("trips", "reference", "VARCHAR(120) DEFAULT NULL");
  await addColumnIfMissing("trips", "load_id", "VARCHAR(80) DEFAULT NULL");
  referenceSchemaReady = true;
}

async function generateJobCode(conn) {
  const day = ukNowDateTimeKey().slice(0, 10).replaceAll('-', '');
  return `${day}-${require('node:crypto').randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase()}`;
}

// A typed client name is always linked to a customer account, so the Customers page counts its jobs
// and invoices: an existing account with the same (or an earlier) name, case and spacing ignored, else a new one.
async function matchCustomerByName(conn, name, { phone = null } = {}) {
  const clean = String(name || "").trim().replace(/\s+/g, " ");
  if (!clean) return null;
  const known = await findCustomerByName(conn, clean);
  if (known) return known.id;
  const [result] = await conn.query(
    `INSERT INTO customers (company_name, phone, payment_terms_days, account_status) VALUES (?, ?, ?, 'active')`,
    [clean, phone || null, Math.round(settingNumber("invoice_payment_terms_days")) || 30]
  );
  return result.insertId;
}
exports.matchCustomerByName = matchCustomerByName;

// No new work for a suspended or closed account: the job's own client and every client named on the goods.
async function customerBlock(conn, customerId, goods, already = []) {
  const ids = [customerId];
  for (const line of Array.isArray(goods) ? goods : []) ids.push((await findCustomerByName(conn, line?.client_name))?.id);
  return bookingBlock(conn, ids, already);
}
exports.customerBlock = customerBlock;

// Notes at Drop 1 and at every stop whether goods are loaded, unloaded or both there, for the time the truck stays.
function markWork(plan, stops, lines, keyOf = stop => String(stop.id)) {
  plan.drop_work = workAt("drop-1", lines);
  stops.forEach((stop, index) => { stop.work = workAt(keyOf(stop, index), lines); });
}

// Re-estimates distance and drive time from the job's postcodes (pickup -> Drop 1 -> extra stops) and the
// total job time (collection arrival to the last planned departure). Used after stops or addresses change.
async function refreshJobRouteEstimate(conn, tripId, { push = false } = {}) {
  const [[trip]] = await conn.query(
    `SELECT pickup_address, drop_address, planned_departure, loading_done_time, calculated_arrival, calculated_unload_end,
            loading_duration_mins, unloading_duration_mins
     FROM trips WHERE id=?`,
    [tripId]
  );
  if (!trip) return;
  const [stops] = await conn.query(
    `SELECT id, stop_type, address, planned_arrival, planned_departure FROM job_stops WHERE trip_id=? ORDER BY stop_order ASC, id ASC`,
    [tripId]
  );
  const [goodsLines] = await conn.query("SELECT load_point, unload_point FROM job_goods WHERE trip_id=?", [tripId]);
  markWork(trip, stops, goodsLines);
  const estimate = await estimateAddresses([trip.pickup_address, trip.drop_address, ...stops.map(stop => stop.address)]);
  // Jobs saved without delivery times (e.g. CSV import) get them from the route: leave collection, drive, unload.
  if (!trip.calculated_arrival && estimate) {
    const start = trip.loading_done_time
      ? dateTimeKey(trip.loading_done_time)
      : trip.planned_departure ? addWallMinutes(dateTimeKey(trip.planned_departure), effectiveLoadingMins(trip)) : null;
    if (start) {
      trip.calculated_arrival = addWallMinutes(start, estimate.firstLegMins);
      trip.calculated_unload_end = trip.calculated_unload_end || addWallMinutes(trip.calculated_arrival, workMins(trip, trip.drop_work));
      await conn.query(
        `UPDATE trips SET calculated_arrival=?, calculated_unload_end=COALESCE(calculated_unload_end, ?), eta=COALESCE(eta, ?) WHERE id=?`,
        [trip.calculated_arrival, trip.calculated_unload_end, trip.calculated_arrival, tripId]
      );
    }
  }
  // Extra stops left without times get them from the drive time of each leg.
  const timed = estimate ? fillStopTimes({ ...trip, stops }, estimate.legs, { push }) : stops;
  for (const [index, stop] of timed.entries()) {
    const before = stops[index];
    if (dateTimeKey(before.planned_arrival) === dateTimeKey(stop.planned_arrival) && dateTimeKey(before.planned_departure) === dateTimeKey(stop.planned_departure)) continue;
    await conn.query(`UPDATE job_stops SET planned_arrival=?, planned_departure=? WHERE id=?`, [stop.planned_arrival || null, stop.planned_departure || null, stop.id]);
  }
  await conn.query(
    `UPDATE trips SET route_id=NULL, estimated_distance_km=?, estimated_eta_mins=?, estimated_legs_json=?, total_job_duration_mins=? WHERE id=?`,
    [estimate?.distanceKm ?? null, estimate?.durationMins ?? null, estimate ? JSON.stringify(estimate.legs) : null, normalisePlan({ ...trip, stops: timed }).total_job_duration_mins, tripId]
  );
}

// Road estimate through these addresses in order, or null when a postcode is missing or the service does not answer.
async function estimateAddresses(addresses) {
  try {
    const postcodes = addresses.map(extractUkPostcode);
    if (!postcodes.every(Boolean)) return null;
    const points = await Promise.all(postcodes.map(lookupPostcode));
    return points.every(Boolean) ? await estimateDrivingPath(points) : null;
  } catch (error) {
    console.error("[Jobs] Route estimate failed:", error.message);
    return null;
  }
}

async function fetchJson(url, timeoutMs = 8000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timeout);
  }
}

async function lookupPostcode(postcode) {
  const clean = String(postcode || "").replace(/\s+/g, "");
  if (!clean) return null;
  let data;
  try {
    data = await fetchJson(`https://api.postcodes.io/postcodes/${encodeURIComponent(clean)}`);
  } catch (error) {
    // 404 = unknown or terminated postcode: report it as "not found" instead of a server error.
    if (String(error.message).includes("HTTP 404")) return null;
    throw error;
  }
  if (data?.status !== 200 || !data?.result) return null;
  return {
    postcode: data.result.postcode,
    latitude: Number(data.result.latitude),
    longitude: Number(data.result.longitude)
  };
}

function haversineKm(a, b) {
  const radiusKm = 6371;
  const toRad = deg => deg * Math.PI / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLon = toRad(b.longitude - a.longitude);
  const lat1 = toRad(a.latitude);
  const lat2 = toRad(b.latitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * radiusKm * Math.asin(Math.sqrt(h));
}

// GB/EU drivers' hours: a 45-minute break after every 4.5 hours of driving, at most 9 hours driving a day.
const MAX_DRIVING_BEFORE_BREAK_MINS = 270;
const DRIVING_BREAK_MINS = 45;
const MAX_DAILY_DRIVING_MINS = 9 * 60;

function breakMinsFor(drivingMins) {
  return drivingMins > 0 ? Math.floor((drivingMins - 1) / MAX_DRIVING_BEFORE_BREAK_MINS) * DRIVING_BREAK_MINS : 0;
}

// The road router times a car. An HGV is limited to 56 mph on motorways and averages far less, so a
// leg never takes less than distance / "Average speed" (Settings, default 40 mph).
function hgvMins(carSeconds, metres, avgSpeedMph) {
  const carMins = carSeconds / 60;
  const speed = Number(avgSpeedMph);
  if (!Number.isFinite(speed) || speed <= 0 || !Number.isFinite(metres)) return Math.round(carMins);
  const hgvAtAverage = (metres / 1609.344) / speed * 60;
  return Math.round(Math.max(carMins, hgvAtAverage));
}

exports.truckDriveMins = (carSeconds, metres) => {
  const mins = hgvMins(carSeconds, metres, settingNumber("avg_speed_mph"));
  return mins + breakMinsFor(mins);
};

// Drive time and distance of every leg. Breaks fall in the leg where the driver reaches the limit, so the
// legs add up to the total.
function legTimes(legs, avgSpeedMph) {
  let driven = 0;
  return legs.map(leg => {
    const mins = hgvMins(leg.duration, leg.distance, avgSpeedMph);
    const breaks = breakMinsFor(driven + mins) - breakMinsFor(driven);
    driven += mins;
    return { mins: mins + breaks, km: Math.round(leg.distance / 100) / 10 };
  });
}

// Legs sent by the job form or saved on the job: [{ mins, km }], one per drive. Anything else is ignored.
function readLegs(value, count) {
  let legs = value;
  if (typeof legs === "string") { try { legs = JSON.parse(legs); } catch { return null; } }
  if (!Array.isArray(legs) || legs.length !== count) return null;
  const clean = legs.map(leg => ({ mins: Math.round(Number(leg?.mins)), km: Math.round(Number(leg?.km) * 10) / 10 }));
  return clean.every(leg => leg.mins >= 0 && leg.km >= 0 && Number.isFinite(leg.mins) && Number.isFinite(leg.km)) ? clean : null;
}

async function estimateDrivingPath(points, settings = null) {
  if (!points || points.length < 2) throw new Error("At least two route points are required.");
  const coords = points.map(point => `${point.longitude},${point.latitude}`).join(";");
  const data = await fetchJson(`https://router.project-osrm.org/route/v1/driving/${coords}?overview=false&alternatives=false&steps=false`, 10000);
  const route = data?.routes?.[0];
  if (!route || !Number.isFinite(route.distance) || !Number.isFinite(route.duration)) throw new Error("Road estimate unavailable. Please retry; no distance has been assumed.");
  const avgSpeedMph = settings?.avg_speed_mph ?? settingNumber("avg_speed_mph");
  const legs = route.legs?.length ? route.legs : [{ duration: route.duration, distance: route.distance }];
  const drivingMins = legs.reduce((sum, leg) => sum + hgvMins(leg.duration, leg.distance, avgSpeedMph), 0);
  const firstLegDrivingMins = hgvMins(legs[0].duration, legs[0].distance, avgSpeedMph);
  // Travel time includes the legal driving breaks, so arrival times and driver cost allow for them.
  return {
    distanceKm: Math.round(route.distance / 1000 * 10) / 10,
    drivingMins,
    breakMins: breakMinsFor(drivingMins),
    durationMins: drivingMins + breakMinsFor(drivingMins),
    firstLegMins: firstLegDrivingMins + breakMinsFor(firstLegDrivingMins),
    legs: legTimes(legs, avgSpeedMph),
    overDailyDrivingLimit: drivingMins > MAX_DAILY_DRIVING_MINS,
    avgSpeedMph: Number(avgSpeedMph) || null,
    source: points.length > 2 ? "postcode-driving-multistop" : "postcode-driving"
  };
}

// Contribution profit inputs. Tolls are deliberately excluded (route estimates and driver toll receipts).
//   Fuel: the driver's fuel receipts when they fit this job's miles, otherwise the mileage estimate — never both.
//   Time: actual minutes once the job is completed, else the planned schedule, else travel + loading + unloading.
//         Actual minutes that would mean averaging over 56 mph (the HGV speed limiter), or that are more
//         than 3x the planned time (e.g. a job closed weeks after it was done), are a recording mistake,
//         so the plan is used instead and the job is flagged.
//   Fleet cost is always charged: every job needs a truck, even before one is assigned.
// The job form preview (client/src/utils/jobCost.js) follows exactly the same rules — change both together.
const HGV_MAX_AVG_MPH = 56;
const MAX_ACTUAL_VS_PLAN = 3;
// Fuel receipts more than 2x (or less than half) of the mileage estimate are not what this job burned.
const MAX_FUEL_VS_ESTIMATE = 2;

//   Optional costs (all 0 unless set): AdBlue per mile, empty running (% of loaded miles, adds fuel,
//   AdBlue and time at the average speed), planned tolls / charges for the job, overheads (% of cost).
//   A truck with its own mpg uses it instead of the Settings average.
function calcJobEconomics({
  distanceKm, plannedMins, actualMins = null, fallbackMins = null, settings,
  fuelExpenses = 0, otherExpenses = 0, vehicleMpg = null, plannedCharges = 0
}) {
  if (!settings) return null;
  if (![settings.mpg, settings.fuel_price_per_litre, settings.driver_rate_per_hour, settings.fleet_cost_per_hour, settings.margin_pct].every(value => Number.isFinite(Number(value)) && Number(value) >= 0) || Number(settings.mpg) <= 0) return null;
  const round2 = value => Math.round(value * 100) / 100;
  const validMins = value => value != null && Number.isFinite(Number(value)) && Number(value) >= 0;
  const optional = value => (Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : 0);

  const hasDistance = distanceKm != null && Number.isFinite(Number(distanceKm)) && Number(distanceKm) >= 0;
  const receiptsFuel = Number(fuelExpenses || 0);
  if (!hasDistance && receiptsFuel <= 0) return null;
  const distanceMiles = hasDistance ? Number(distanceKm) * 0.621371 : null;
  const mpg = optional(vehicleMpg) || Number(settings.mpg);
  const emptyMiles = distanceMiles != null ? distanceMiles * optional(settings.empty_running_pct) / 100 : 0;
  const avgSpeed = optional(settings.avg_speed_mph);
  const emptyMins = emptyMiles > 0 && avgSpeed > 0 ? Math.round(emptyMiles / avgSpeed * 60) : 0;
  const runMiles = distanceMiles != null ? distanceMiles + emptyMiles : null;
  const fuelCostPerMile = (4.546 / mpg) * settings.fuel_price_per_litre;
  const estimatedFuelCost = runMiles != null ? runMiles * fuelCostPerMile : null;
  // A full tank bought on one job is used on the next ones too, and a small top-up does not cover this one.
  const receiptsPlausible = receiptsFuel > 0 && (estimatedFuelCost == null
    || (receiptsFuel <= estimatedFuelCost * MAX_FUEL_VS_ESTIMATE && receiptsFuel >= estimatedFuelCost / MAX_FUEL_VS_ESTIMATE));
  const fuelSource = receiptsPlausible ? "receipts" : "estimate";
  const fuelCost = receiptsPlausible ? receiptsFuel : estimatedFuelCost;
  const adblueCost = runMiles != null ? runMiles * optional(settings.adblue_cost_per_mile) : 0;
  const chargesCost = optional(plannedCharges);

  const plannedSource = validMins(plannedMins) ? "planned" : validMins(fallbackMins) ? "fallback" : null;
  const estimateMins = plannedSource === "planned" ? Number(plannedMins) : plannedSource === "fallback" ? Number(fallbackMins) : null;
  const actualPositive = validMins(actualMins) && Number(actualMins) > 0;
  const tooFast = actualPositive && distanceMiles != null && distanceMiles / (Number(actualMins) / 60) > HGV_MAX_AVG_MPH;
  const tooSlow = actualPositive && estimateMins != null && estimateMins > 0 && Number(actualMins) > estimateMins * MAX_ACTUAL_VS_PLAN;
  const actualImplausible = tooFast || tooSlow;
  const durationSource = actualPositive && !actualImplausible ? "actual" : plannedSource;
  if (!durationSource) return null;
  const totalMinutes = (durationSource === "actual" ? Number(actualMins) : estimateMins) + emptyMins;
  const totalHours = totalMinutes / 60;

  const driverCost = totalHours * settings.driver_rate_per_hour;
  const fleetCost = totalHours * Number(settings.fleet_cost_per_hour);
  const safeOther = Number(otherExpenses || 0);
  const overheadRate = optional(settings.overhead_pct) / 100;
  const directCost = fuelCost + adblueCost + driverCost + fleetCost + chargesCost + safeOther;
  const overheadCost = directCost * overheadRate;
  const totalCost = directCost + overheadCost;

  // Quote guidance is always based on the plan, not on what actually happened.
  const quoteHours = ((estimateMins ?? totalMinutes - emptyMins) + emptyMins) / 60;
  const quoteDirect = (estimatedFuelCost ?? fuelCost) + adblueCost + chargesCost
    + quoteHours * (settings.driver_rate_per_hour + Number(settings.fleet_cost_per_hour));
  const quoteCost = quoteDirect * (1 + overheadRate);
  const suggestedPrice = quoteCost * (1 + settings.margin_pct / 100);

  return {
    basis: durationSource === "actual" ? "actual" : "estimate",
    durationSource,
    fuelSource,
    fuelReceipts: round2(receiptsFuel),
    distanceMiles: distanceMiles != null ? Math.round(distanceMiles * 10) / 10 : null,
    fuelCostPerMile: round2(fuelCostPerMile),
    estimatedFuelCost: estimatedFuelCost != null ? round2(estimatedFuelCost) : null,
    fuelCost: round2(fuelCost),
    driverCost: round2(driverCost),
    fleetCost: round2(fleetCost),
    adblueCost: round2(adblueCost),
    chargesCost: round2(chargesCost),
    overheadCost: round2(overheadCost),
    emptyMiles: Math.round(emptyMiles * 10) / 10,
    emptyMins,
    mpgUsed: mpg,
    fleetCharged: true,
    actualTimeRejected: Boolean(actualImplausible),
    actualTimeRejectedReason: tooFast
      ? `Recorded times mean over ${HGV_MAX_AVG_MPH} mph average; planned time used.`
      : tooSlow ? `Recorded time is more than ${MAX_ACTUAL_VS_PLAN}x the plan; planned time used.` : null,
    actualMinsRecorded: actualPositive ? Number(actualMins) : null,
    recordedExpenses: round2(safeOther),
    fleetCostPerHour: Number(settings.fleet_cost_per_hour),
    totalCost: round2(totalCost),
    suggestedPrice: round2(suggestedPrice),
    totalHours: round2(totalHours),
    totalMins: totalMinutes,
    plannedMins: estimateMins
  };
}
exports.calcJobEconomics = calcJobEconomics;

// Open jobs behind their plan: the same "Running late" rule the Jobs page uses, so Overview and Dispatch
// show the same number.
async function countOpenJobsRunningLate(conn = db) {
  return (await openJobsRunningLateIds(conn)).size;
}

// Ids of the open jobs counted above, so a list can mark the same rows.
async function openJobsRunningLateIds(conn = db) {
  const [rows] = await conn.query(
    `SELECT t.*, r.origin_hub FROM trips t LEFT JOIN routes r ON r.id = t.route_id
     WHERE t.deleted_at IS NULL AND t.dispatch_status IN ('planned','loading','active')`
  );
  if (!rows.length) return new Set();
  const ids = rows.map(row => row.id);
  const [stopRows] = await conn.query(`SELECT * FROM job_stops WHERE trip_id IN (?) ORDER BY trip_id, stop_order`, [ids]);
  const [eventRows] = await conn.query(
    `SELECT trip_id, status, created_at FROM driver_job_status_events WHERE trip_id IN (?) ORDER BY trip_id, created_at, id`,
    [ids]
  );
  const group = (list) => list.reduce((map, row) => map.set(row.trip_id, [...(map.get(row.trip_id) || []), row]), new Map());
  const stopsByTrip = group(stopRows);
  const eventsByTrip = group(eventRows);
  return new Set(rows.filter(row => {
    const stops = stopsByTrip.get(row.id) || [];
    const plan = { ...row, ...normalisePlan({ ...row, stops }) };
    return assessPunctuality(buildJobPoints(plan, stops, eventsByTrip.get(row.id) || []), { dispatchStatus: row.dispatch_status }).summary.state === "overdue";
  }).map(row => Number(row.id)));
}
exports.countOpenJobsRunningLate = countOpenJobsRunningLate;
exports.openJobsRunningLateIds = openJobsRunningLateIds;

// For Live tracking: the next place each job is going to, when it should get there, and whether that time has passed.
// The driver's own ETA is used when they sent one for that place.
async function nextArrivals(tripIds, conn = db) {
  const ids = [...new Set(tripIds.filter(Boolean).map(Number))];
  if (!ids.length) return new Map();
  await ensureDriverOpsSchema();
  const [trips] = await conn.query(`SELECT t.*, r.origin_hub, r.destination_hub FROM trips t LEFT JOIN routes r ON r.id = t.route_id WHERE t.id IN (?)`, [ids]);
  const [stops] = await conn.query(`SELECT * FROM job_stops WHERE trip_id IN (?) ORDER BY trip_id, stop_order`, [ids]);
  const now = ukNowDateTimeKey();
  return new Map(trips.map(trip => {
    const own = stops.filter(stop => stop.trip_id === trip.id);
    const point = nextPoint(buildJobPoints(trip, own));
    const eta = point ? point.driverEta || point.plannedArrival : null;
    return [Number(trip.id), { eta, label: point?.label || "", passed: Boolean(eta) && wallMinutesBetween(eta, now) > 0,
      address: point ? addressOf(trip, own, point.key) : "", planned: point?.plannedArrival || null, driverEta: point?.driverEta || null }];
  }));
}
exports.nextArrivals = nextArrivals;

// The job is delivered at its last drop, but the drive back to the yard is part of its cost. Without a recorded
// arrival there, the planned time of that leg is added.
function withDriveBack(mins, job, points) {
  const back = points[points.length - 1];
  if (mins == null || back?.kind !== "return" || back.actualArrival) return mins;
  const planned = wallMinutesBetween(points[points.length - 2]?.plannedDeparture, back.plannedArrival);
  const leg = readLegs(job.estimated_legs_json, points.length - 1)?.pop()?.mins;
  return mins + Math.max(0, planned ?? leg ?? 0);
}

// Shared by the job list and job detail so both pages always show the same numbers.
function jobEconomics(job, points, currentSettings, { fuelExpenses, otherExpenses }) {
  const { settings, fromSnapshot } = resolveCostSettings(currentSettings, job.cost_settings_json);
  const travelMins = job.standard_eta_hours ? Math.round(Number(job.standard_eta_hours) * 60) : null;
  const fallbackMins = travelMins != null ? effectiveLoadingMins(job) + travelMins + effectiveUnloadingMins(job) : null;
  const econ = calcJobEconomics({
    distanceKm: job.distance_km,
    plannedMins: job.total_job_duration_mins,
    actualMins: job.dispatch_status === "completed" ? withDriveBack(actualDurationMins(points), job, points) : null,
    fallbackMins,
    settings,
    fuelExpenses,
    otherExpenses,
    vehicleMpg: job.vehicle_fuel_mpg,
    plannedCharges: job.planned_charges_gbp
  });
  // Freight is always returned (null when not entered), even when the cost could not be worked out.
  const freightValue = job.freight_amount_gbp == null ? null : Number(job.freight_amount_gbp);
  if (!econ) return { econ: null, settings, freightValue, profitLossValue: null };
  const profitLossValue = freightValue !== null ? Math.round((freightValue - econ.totalCost) * 100) / 100 : null;
  return { econ: { ...econ, settingsFromSnapshot: fromSnapshot }, settings, freightValue, profitLossValue };
}

async function ensureJobNotesSchema() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS job_notes (
      id          INT AUTO_INCREMENT PRIMARY KEY,
      job_id      INT NOT NULL,
      note_text   TEXT NOT NULL,
      author_name VARCHAR(120) NOT NULL DEFAULT 'Admin',
      created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT fk_job_notes_trip FOREIGN KEY (job_id) REFERENCES trips (id) ON DELETE CASCADE
    ) ENGINE=InnoDB
  `);
}

// GET /api/jobs/:id/history  → { live, history, lateReasons }
exports.getJobHistory = async (req, res) => {
  try {
    const result = await jobHistory(Number(req.params.id));
    if (!result) return res.status(404).json({ message: "Job not found." });
    res.json(result);
  } catch (err) {
    res.status(500).json({ message: "Job history error", error: err.message });
  }
};

// GET /api/jobs/form-data
exports.getFormData = async (req, res) => {
  try {
    await ensureDriverOpsSchema();
    await ensureSoftDeleteSchema();
    await ensureJobCostSchema();

    const [customers] = await db.query(
      `SELECT id, company_name, contact_name, phone, email,
              address, billing_address, saved_pickup_addresses, saved_drop_addresses, credit_limit_gbp
       FROM customers
       WHERE account_status='active'
       ORDER BY company_name ASC`
    );
    // For the credit warning on the form. Roles without prices only learn that the limit is passed.
    const ledgers = customers.some(row => row.credit_limit_gbp != null) ? await customerLedgers() : new Map();
    for (const row of customers) {
      const limit = row.credit_limit_gbp;
      delete row.credit_limit_gbp;
      if (limit == null) continue;
      const owed = ledgers.get(Number(row.id))?.outstanding || 0;
      row.over_limit = owed > Number(limit);
      if (canSeeMoney(req.sessionUser)) Object.assign(row, { credit_limit_gbp: Number(limit), owed_gbp: owed });
    }
    const [drivers] = await db.query(
      `SELECT id, full_name, employee_code, phone, shift_status, compliance_status
       FROM drivers
       WHERE archived_at IS NULL
       ORDER BY shift_status='ready' DESC, full_name ASC`
    );
    const [vehicles] = await db.query(
      `SELECT id, registration_number, fleet_code, model_name, truck_type, status, capacity_tonnes, fuel_mpg
       FROM vehicles
       WHERE status IN ('available','planned','in_transit')
       ORDER BY status='available' DESC, registration_number ASC`
    );
    const [routes] = await db.query(
      `SELECT id, route_code, origin_hub, destination_hub, distance_km, standard_eta_hours, toll_estimate_gbp
       FROM routes WHERE status IN ('approved','active') ORDER BY origin_hub ASC`
    );
    const [trailers] = await db.query(
      `SELECT id, trailer_code, registration_number, trailer_type, capacity_tonnes, pallet_spaces, status
       FROM trailers
       WHERE status IN ('available','planned','in_use')
       ORDER BY status='available' DESC, trailer_code ASC`
    );

    // Forward planning: busy drivers / trucks / trailers are listed too, with the times they are booked
    // (booked_windows), so the form and the planning board can show and avoid clashes. The server still
    // refuses an overlapping assignment (utils/scheduleConflicts.js).
    res.json({
      customers,
      drivers: await bookedWindows(db, "driver", await annotateDriverBlockers(db, drivers)),
      vehicles: await bookedWindows(db, "vehicle", await annotateDispatchBlockers(db, "vehicle", vehicles)),
      trailers: await bookedWindows(db, "trailer", await annotateDispatchBlockers(db, "trailer", trailers)),
      routes,
      yardAddress: String((await getSettingsMap()).company_yard_address || "")
    });
  } catch (err) {
    res.status(500).json({ message: "Form data error", error: err.message });
  }
};

// POST /api/jobs/estimate-route
exports.estimateRouteFromAddresses = async (req, res) => {
  try {
    const { pickup_address, drop_address, stops = [] } = req.body;
    const pickupPostcode = extractUkPostcode(pickup_address);
    const dropPostcode = extractUkPostcode(drop_address);
    const stopPostcodes = stops.map(stop => extractUkPostcode(stop?.address || stop));

    if (!pickupPostcode) {
      return res.status(400).json({ field: "pickup_address", message: "The collection address has no UK postcode. Add the postcode at the end, e.g. \"Unit 4, Derby DE74 2TZ\"." });
    }
    if (!dropPostcode) {
      return res.status(400).json({ field: "drop_address", message: "The delivery address has no UK postcode. Add the postcode at the end, e.g. \"Unit 4, Derby DE74 2TZ\"." });
    }

    const noPostcode = stopPostcodes.findIndex(postcode => !postcode);
    if (noPostcode >= 0) {
      return res.status(400).json({ field: "stops", message: `Stop ${noPostcode + 2} has no UK postcode, so its miles cannot be counted. Add the postcode at the end of its address.` });
    }

    const settingsMap = await getSettingsMap();
    const settings = { avg_speed_mph: parseFloat(settingsMap.avg_speed_mph) };
    // Drop 1 is followed by the additional stops shown in the job planner.
    const postcodes = [pickupPostcode, dropPostcode, ...stopPostcodes];
    const points = await Promise.all(postcodes.map(postcode => lookupPostcode(postcode)));

    const missing = postcodes.filter((_, index) => !points[index]);
    if (missing.length) {
      return res.status(404).json({ message: `Postcode not found (it may be mistyped or no longer in use): ${missing.join(", ")}.` });
    }

    const estimate = await estimateDrivingPath(points, settings);
    const distanceMiles = Math.round(estimate.distanceKm * 0.621371 * 10) / 10;

    res.json({
      pickupPostcode: points[0].postcode,
      dropPostcode: points[1].postcode,
      stopPostcodes: points.slice(2).map(point => point.postcode),
      stopCount: points.length - 2,
      distanceKm: estimate.distanceKm,
      distanceMiles,
      durationMins: estimate.durationMins,
      drivingMins: estimate.drivingMins,
      breakMins: estimate.breakMins,
      overDailyDrivingLimit: estimate.overDailyDrivingLimit,
      firstLegMins: estimate.firstLegMins,
      legs: estimate.legs,
      standardEtaHours: Math.round((estimate.durationMins / 60) * 10) / 10,
      source: estimate.source
    });
  } catch (err) {
    res.status(500).json({ message: "Route estimate error", error: err.message });
  }
};

// GET /api/jobs
const RECENT_HISTORY_DAYS = 60;

exports.listJobs = async (req, res) => {
  guardMoney(req, res);
  try {
    await ensureDriverOpsSchema();
    await ensureJobCostSchema();
    await ensureReferenceSchema();

    const { status, priority, customer_id, search } = req.query;

    const [[counts]] = await db.query(
      `SELECT COUNT(*) as total,
        COALESCE(SUM(dispatch_status='active'), 0)    as active,
        COALESCE(SUM(dispatch_status='planned'), 0)   as planned,
        COALESCE(SUM(dispatch_status='completed'), 0) as completed,
        COALESCE(SUM(dispatch_status='blocked'), 0)   as blocked,
        COALESCE(SUM(dispatch_status IN ('blocked','cancelled','failed')), 0) as not_delivered,
        COALESCE(SUM(dispatch_status='loading'), 0)   as loading,
        COALESCE(SUM(priority_level='critical'), 0)   as critical,
        COALESCE(SUM((driver_id IS NULL OR vehicle_id IS NULL) AND dispatch_status IN ('planned','loading','active')), 0) as assignment_gaps,
        COALESCE(SUM(freight_amount_gbp), 0) as booked_value
       FROM trips
       WHERE deleted_at IS NULL`
    );

    let where = ["1=1"];
    let params = [];

    if (status)      { where.push("t.dispatch_status = ?");  params.push(status); }
    if (priority)    { where.push("t.priority_level = ?");   params.push(priority); }
    if (customer_id) { where.push("t.customer_id = ?");      params.push(customer_id); }
    if (search) {
      where.push("(t.trip_code LIKE ? OR t.client_name LIKE ? OR c.company_name LIKE ?)");
      params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }
    // Speed: every open job is always listed, but finished jobs (completed / cancelled / failed) only
    // from the last RECENT_HISTORY_DAYS unless ?history=all. With years of history the full list was
    // tens of MB and took many seconds to load.
    const allHistory = req.query.history === "all" || Boolean(status) || Boolean(search) || Boolean(customer_id);
    const historyFrom = addWallMinutes(`${ukNowDateTimeKey().slice(0, 10)}T00:00`, -RECENT_HISTORY_DAYS * 1440).slice(0, 10);
    const finishedFilter = "(t.dispatch_status NOT IN ('completed','cancelled','failed') OR COALESCE(t.planned_departure, t.created_at) >= ?)";
    let olderFinished = 0;
    if (!allHistory) {
      where.push(finishedFilter);
      params.push(historyFrom);
      const [[older]] = await db.query(
        `SELECT COUNT(*) AS total FROM trips t
         WHERE t.deleted_at IS NULL AND t.dispatch_status IN ('completed','cancelled','failed')
           AND COALESCE(t.planned_departure, t.created_at) < ?`,
        [historyFrom]
      );
      olderFinished = Number(older.total || 0);
    }

    const settings = await currentCostSettings();

    const [rows] = await db.query(
      `SELECT t.id, t.trip_code, t.customer_id, t.client_name, t.route_id, t.vehicle_id, t.trailer_id, t.driver_id,
              t.dispatch_status, t.priority_level, t.driver_job_status,
              t.planned_departure, t.eta, t.eta_updated_at, t.primary_drop_status, t.primary_drop_arrived_at, t.primary_drop_completed_at,
              t.delivery_deadline, t.actual_departure, t.actual_arrival,
              t.dock_window, t.freight_amount_gbp, t.load_type, t.load_weight_kg, t.load_volume_cbm,
              t.vehicle_type_requirement, t.load_description, t.special_instructions, t.dispatcher_notes,
              t.pod_status, t.pickup_address, t.drop_address, t.client_phone, t.created_at, t.cancellation_reason, t.delay_reason,
              t.loading_done_time, t.loading_duration_mins, t.unloading_duration_mins, t.calculated_arrival,
              t.calculated_unload_end, t.total_job_duration_mins, t.reference, t.load_id,
              t.pickup_arrived_at, t.primary_drop_departed_at, t.primary_drop_type, t.estimated_legs_json, t.cost_settings_json, t.planned_charges_gbp,
              t.failed_delivery_reason, t.pod_signature_data IS NOT NULL AS has_pod_signature, t.pod_photo_data IS NOT NULL AS has_pod_photo,
              c.company_name as customer_name, c.contact_name as customer_contact, c.phone as customer_phone,
              r.route_code, r.origin_hub, r.destination_hub,
              COALESCE(t.estimated_distance_km, r.distance_km) AS distance_km,
              COALESCE(t.estimated_eta_mins / 60, r.standard_eta_hours) AS standard_eta_hours,
              d.full_name as driver_name, d.phone as driver_phone, d.employee_code,
              v.registration_number, v.fleet_code, v.model_name, v.truck_type, v.fuel_mpg AS vehicle_fuel_mpg,
              tr.trailer_code, tr.registration_number AS trailer_registration, tr.trailer_type, tr.capacity_tonnes AS trailer_capacity_tonnes, tr.pallet_spaces AS trailer_pallet_spaces,
              COUNT(DISTINCT js.id) as stop_count
              ,(SELECT COALESCE(SUM(e.amount_gbp),0) FROM driver_expenses e WHERE e.trip_id=t.id AND e.expense_type='fuel') AS fuel_expenses_gbp
              ,(SELECT COALESCE(SUM(e.amount_gbp),0) FROM driver_expenses e WHERE e.trip_id=t.id AND e.expense_type NOT IN ('fuel','toll')) AS other_expenses_gbp
       FROM trips t
       LEFT JOIN customers c  ON t.customer_id = c.id
       LEFT JOIN routes    r  ON t.route_id    = r.id
       LEFT JOIN drivers   d  ON t.driver_id   = d.id
       LEFT JOIN vehicles  v  ON t.vehicle_id  = v.id
       LEFT JOIN trailers  tr ON t.trailer_id  = tr.id
       LEFT JOIN job_stops js ON js.trip_id    = t.id
       WHERE ${where.join(" AND ")} AND t.deleted_at IS NULL
       GROUP BY t.id
       ORDER BY t.created_at DESC`,
      params
    );

    const [drivers] = await db.query(
      `SELECT id, full_name, employee_code, phone, shift_status, compliance_status,
              (SELECT t.id FROM trips t WHERE t.driver_id = drivers.id
                 AND t.deleted_at IS NULL AND t.dispatch_status IN ('planned','loading','active')
               ORDER BY t.id DESC LIMIT 1) AS busy_trip_id,
              (SELECT t.trip_code FROM trips t WHERE t.driver_id = drivers.id
                 AND t.deleted_at IS NULL AND t.dispatch_status IN ('planned','loading','active')
               ORDER BY t.id DESC LIMIT 1) AS busy_trip_code
       FROM drivers
       WHERE archived_at IS NULL
       ORDER BY shift_status='ready' DESC, full_name ASC`
    );
    const [vehicles] = await db.query(
      `SELECT id, registration_number, fleet_code, model_name, truck_type, status, capacity_tonnes,
              (SELECT t.id FROM trips t WHERE t.vehicle_id = vehicles.id
                 AND t.deleted_at IS NULL AND t.dispatch_status IN ('planned','loading','active')
               ORDER BY t.id DESC LIMIT 1) AS busy_trip_id,
              (SELECT t.trip_code FROM trips t WHERE t.vehicle_id = vehicles.id
                 AND t.deleted_at IS NULL AND t.dispatch_status IN ('planned','loading','active')
               ORDER BY t.id DESC LIMIT 1) AS busy_trip_code
       FROM vehicles
       WHERE status != 'stopped'
       ORDER BY registration_number ASC`
    );
    const [trailers] = await db.query(
      `SELECT id, trailer_code, registration_number, trailer_type, capacity_tonnes, pallet_spaces, status,
              (SELECT t.id FROM trips t WHERE t.trailer_id = trailers.id
                 AND t.deleted_at IS NULL AND t.dispatch_status IN ('planned','loading','active')
               ORDER BY t.id DESC LIMIT 1) AS busy_trip_id,
              (SELECT t.trip_code FROM trips t WHERE t.trailer_id = trailers.id
                 AND t.deleted_at IS NULL AND t.dispatch_status IN ('planned','loading','active')
               ORDER BY t.id DESC LIMIT 1) AS busy_trip_code
       FROM trailers
       WHERE status != 'maintenance'
       ORDER BY trailer_code ASC`
    );

    // Listing jobs must never rewrite schedules or call external routing services.
    const hydratedRows = rows;
    const jobIds = hydratedRows.map(row => row.id);
    // Truck / trailer / driver problems on open jobs, from the same rules as dispatch.
    const complianceByJob = await jobComplianceIssues(db, hydratedRows.filter(row => ["planned", "loading", "active"].includes(row.dispatch_status)));
    const todayKey = ukNowDateTimeKey().slice(0, 10);
    const stopsByTrip = new Map();
    const driverStatusEventsByTrip = new Map();
    if (jobIds.length > 0) {
      const [stopRows] = await db.query(
        `SELECT id, trip_id, stop_order, stop_type, address, contact_name, contact_phone,
                planned_arrival, planned_departure, actual_arrival, actual_departure, status, notes
         FROM job_stops
         WHERE trip_id IN (?)
         ORDER BY trip_id ASC, stop_order ASC`,
        [jobIds]
      );
      for (const stop of stopRows) {
        const list = stopsByTrip.get(stop.trip_id) || [];
        list.push(stop);
        stopsByTrip.set(stop.trip_id, list);
      }

      const [eventRows] = await db.query(
        `SELECT e.id, e.trip_id, e.driver_id, e.status, e.reason, e.source, e.created_at,
                d.full_name AS driver_name
         FROM driver_job_status_events e
         LEFT JOIN drivers d ON d.id = e.driver_id
         WHERE e.trip_id IN (?)
         ORDER BY e.trip_id ASC, e.created_at ASC, e.id ASC`,
        [jobIds]
      );
      for (const event of eventRows) {
        const list = driverStatusEventsByTrip.get(event.trip_id) || [];
        list.push(event);
        driverStatusEventsByTrip.set(event.trip_id, list);
      }
    }

    const dropOutcomesByTrip = await loadDropOutcomesByTrip(jobIds);
    const goodsOfTrips = await goodsByTrip(db, jobIds);
    const handoversOfTrips = await handoversByTrip(db, jobIds);

    const jobs = hydratedRows.map(r => {
    const stopsForTrip = stopsByTrip.get(r.id) || [];
    r = { ...r, ...normalisePlan({ ...r, drop_work: workAt("drop-1", goodsOfTrips.get(r.id) || []), stops: stopsForTrip }) };
    const statusEventsForTrip = driverStatusEventsByTrip.get(r.id) || [];
    const loadingMins = effectiveLoadingMins(r);
    const unloadingMins = effectiveUnloadingMins(r);
    const punctuality = assessPunctuality(buildJobPoints(r, stopsForTrip, statusEventsForTrip), { dispatchStatus: r.dispatch_status });
    const pointByKey = new Map(punctuality.points.map(point => [point.key, point]));
    const pickupPoint = pointByKey.get("pickup");
    const drop1Point = pointByKey.get("drop-1");
    const { econ, freightValue, profitLossValue = null } = jobEconomics(r, punctuality.points, settings, {
      fuelExpenses: r.fuel_expenses_gbp,
      otherExpenses: r.other_expenses_gbp
    });
    const totalJobDurationMins = r.total_job_duration_mins || econ?.plannedMins || null;
    const stopProgress = describeStops(r, punctuality.points, stopsForTrip, dropOutcomesByTrip.get(r.id));
    const hasDropPod = stopProgress.some(stop => stop.hasSignature || stop.hasPhoto);
    const handovers = handoversOfTrips.get(Number(r.id)) || [];
    const goodsLines = goodsOfTrips.get(Number(r.id)) || [];
    const driverTimeline = buildDriverTimeline([...statusEventsForTrip.map(event => ({
      id: event.id,
      status: event.status,
      label: driverStatusLabel[event.status] || event.status,
      tone: driverStatusTone[event.status] || "neutral",
      reason: event.reason || "",
      source: event.source,
      driverName: event.driver_name || r.driver_name || "Driver",
      at: fmtDateTime(event.created_at),
      atRaw: rawDateTime(event.created_at)
    })), ...handoverTimeline(handovers, fmtDateTime).map(entry => ({ ...entry, atRaw: rawDateTime(entry.atRaw) }))]
      .sort((a, b) => a.atRaw.localeCompare(b.atRaw)), stopProgress, r.driver_name || "Driver");
    if (driverTimeline.length === 0 && r.driver_job_status && r.driver_id) {
      driverTimeline.push({
        id: `current-${r.id}`,
        status: r.driver_job_status,
        label: driverStatusLabel[r.driver_job_status] || r.driver_job_status,
        tone: driverStatusTone[r.driver_job_status] || "neutral",
        reason: "",
        source: "system",
        driverName: r.driver_name || "Driver",
        at: "Time not recorded",
        atRaw: ""
      });
    }
    return {
      id: r.id,
      code: r.trip_code,
      customerId: r.customer_id,
      routeId: r.route_id,
      driverId: r.driver_id,
      vehicleId: r.vehicle_id,
      trailerId: r.trailer_id,
      customer: r.customer_name || r.client_name || "—",
      customerContact: r.customer_contact || "—",
      customerPhone: r.customer_phone || r.client_phone || "—",
      lane: r.origin_hub && r.destination_hub ? `${r.origin_hub} → ${r.destination_hub}` : (r.pickup_address ? "Custom route" : "Route TBD"),
      routeCode: r.route_code || "—",
      pickupAddress: r.pickup_address || r.origin_hub || "—",
      dropAddress: r.drop_address || r.destination_hub || "—",
      dockWindow: r.dock_window || "—",
      distanceKm: r.distance_km,
      distanceMiles: r.distance_km ? Math.round(r.distance_km * 0.621371 * 10) / 10 : null,
      etaHours: r.standard_eta_hours,
      driver: r.driver_name || "Unassigned",
      driverPhone: r.driver_phone || "—",
      driverEmployeeCode: r.employee_code || "—",
      driverAssigned: Boolean(r.driver_name),
      driverJobStatus: r.driver_id ? r.driver_job_status || "—" : "unassigned",
      driverStatusTimeline: driverTimeline,
      stopProgress,
      // Goods lines (empty for jobs booked before they existed) and the most on the truck at once.
      goods: describeGoods(goodsLines, punctuality.points, { dispatchStatus: r.dispatch_status, jobClient: r.customer_name || r.client_name }),
      onBoard: mostOnBoard(goodsLines, punctuality.points.map(point => point.key)),
      started: jobHasStarted(r),
      // Waiting for the new driver to tap Take over.
      handoverWaiting: jobHasStarted(r) && handovers.some(item => !item.accepted_at && Number(item.to_driver_id) === Number(r.driver_id)),
      primaryDropType: r.primary_drop_type || null,
      primaryDropLabel: drop1Point.label,
      trailerPalletSpaces: r.trailer_pallet_spaces || null,
      // One POD for the whole job (older app versions). Not repeated when the drops have their own.
      jobPod: { hasSignature: !hasDropPod && Boolean(Number(r.has_pod_signature)), hasPhoto: !hasDropPod && Boolean(Number(r.has_pod_photo)) },
      vehicle: r.registration_number || "Unassigned",
      vehicleFleetCode: r.fleet_code || "—",
      vehicleModel: r.model_name || "—",
      vehicleType: r.truck_type || "—",
      vehicleAssigned: Boolean(r.registration_number),
      trailer: r.trailer_code || "Unassigned",
      trailerCode: r.trailer_code || "—",
      trailerType: r.trailer_type || "—",
      trailerAssigned: Boolean(r.trailer_registration),
      departure: fmtDateTime(r.planned_departure),
      departureRaw: rawDateTime(r.planned_departure),
      collectionArrivedAt: fmtDateTime(pickupPoint.actualArrival),
      collectionArrivedAtRaw: rawDateTime(pickupPoint.actualArrival),
      eta: fmtDateTime(r.eta),
      etaRaw: rawDateTime(r.eta),
      etaTime: fmtTime(r.eta),
      driverEtaUpdatedAt: fmtDateTime(r.eta_updated_at),
      driverEtaUpdatedAtRaw: rawDateTime(r.eta_updated_at),
      hasDriverEtaUpdate: Boolean(r.eta_updated_at),
      deadline: fmtDateTime(r.delivery_deadline),
      deadlineRaw: rawDateTime(r.delivery_deadline),
      // The plan itself already misses the deadline (planned delivery arrival is after it).
      planAfterDeadline: Boolean(r.delivery_deadline && r.calculated_arrival
        && wallMinutesBetween(rawDateTime(r.delivery_deadline), rawDateTime(r.calculated_arrival)) > 0),
      actualDeparture: fmtDateTime(r.actual_departure),
      actualDepartureRaw: rawDateTime(r.actual_departure),
      actualArrival: fmtDateTime(r.actual_arrival),
      actualArrivalRaw: rawDateTime(r.actual_arrival),
      // Still planned after its collection day has passed with nothing recorded: flagged as missed.
      missed: ["planned", "loading"].includes(r.dispatch_status) && !r.actual_departure
        && Boolean(rawDateTime(r.planned_departure)) && rawDateTime(r.planned_departure).slice(0, 10) < todayKey,
      etaRisk: punctuality.summary.state === "overdue",
      complianceIssues: complianceByJob.get(Number(r.id)) || [],
      missingRouteData: r.distance_km == null,
      punctuality,
      primaryDropStatus: r.primary_drop_status || "pending",
      primaryDropStatusLabel: stopStatusLabel[r.primary_drop_status] || "Pending",
      primaryDropArrivedAt: fmtDateTime(drop1Point.actualArrival),
      primaryDropArrivedAtRaw: rawDateTime(drop1Point.actualArrival),
      primaryDropCompletedAt: fmtDateTime(r.primary_drop_completed_at),
      primaryDropCompletedAtRaw: rawDateTime(r.primary_drop_completed_at),
      primaryDropDepartedAt: fmtDateTime(drop1Point.actualDeparture),
      primaryDropDepartedAtRaw: rawDateTime(drop1Point.actualDeparture),
      freight: fmtAmount(r.freight_amount_gbp),
      freightValue,
      loadType: r.load_type || "general",
      loadWeightKg: r.load_weight_kg,
      loadVolumeCbm: r.load_volume_cbm,
      vehicleRequirement: r.vehicle_type_requirement || "—",
      loadDescription: r.load_description || "—",
      specialInstructions: r.special_instructions || "—",
      dispatcherNotes: r.dispatcher_notes || "—",
      status: r.dispatch_status,
      statusTone: dispatchTone[r.dispatch_status] || "neutral",
      priority: r.priority_level,
      priorityTone: priorityTone[r.priority_level] || "neutral",
      podStatus: r.pod_status,
      // Extra stops after Drop 1 (collection and Drop 1 are not counted).
      stopCount: stopsForTrip.length,
      stops: stopsForTrip.map((s, i) => {
        const point = pointByKey.get(String(s.id));
        const isReturnPoint = point?.kind === "return";
        return ({
        id: s.id,
        order: i + 1,
        type: s.stop_type,
        label: point?.label || `Stop ${i + 2}`,
        address: s.address || "—",
        contactName: s.contact_name || "—",
        contactPhone: s.contact_phone || "—",
        plannedArrival: fmtDateTime(s.planned_arrival),
        plannedArrivalRaw: rawDateTime(s.planned_arrival),
        plannedDeparture: fmtDateTime(s.planned_departure),
        plannedDepartureRaw: rawDateTime(s.planned_departure),
        actualArrival: fmtDateTime(s.actual_arrival),
        actualArrivalRaw: rawDateTime(s.actual_arrival),
        actualDeparture: fmtDateTime(s.actual_departure),
        actualDepartureRaw: rawDateTime(s.actual_departure),
        status: s.status || "pending",
        statusLabel: stopStatusLabel[s.status] || "Pending",
        isReturnPoint,
        notes: s.notes || "—"
      });
      }),
      reference: r.reference || "",
      loadId: r.load_id || "",
      cancellationReason: r.cancellation_reason || "",
      delayReason: r.delay_reason || "",
      loadingDoneTime: rawDateTime(r.loading_done_time),
      loadingDurationMins: loadingMins,
      unloadingDurationMins: unloadingMins,
      calculatedArrival: rawDateTime(r.calculated_arrival),
      calculatedUnloadEnd: rawDateTime(r.calculated_unload_end),
      totalJobDurationMins,
      economics: econ,
      profitLossValue,
      profitLoss: profitLossValue !== null ? fmtAmount(Math.abs(profitLossValue)) : null,
      isProfitable: profitLossValue !== null ? profitLossValue >= 0 : null,
      settings: { avgSpeedMph: settings.avg_speed_mph }
    };
  });
    const etaRiskCount = jobs.filter(job => job.etaRisk).length;

    res.json({
      stats: [
        { label: "Total jobs",  value: counts.total,     description: "All freight bookings.", change: "Live from database", tone: "neutral" },
        { label: "Active",      value: Number(counts.active) + Number(counts.loading), description: "Loading or on the road.", change: "On road", tone: "success" },
        { label: "Planned",     value: counts.planned,   description: "Scheduled but not dispatched.", change: "Ready queue", tone: "warning" },
        { label: "Completed",   value: counts.completed, description: "Delivered jobs.", change: "Closed loop", tone: "neutral" },
        { label: "Blocked / cancelled / failed", value: counts.not_delivered, description: "Jobs that did not go ahead or need review.", change: "Review", tone: Number(counts.not_delivered) ? "danger" : "neutral" }
      ],
      opsHealth: [
        { label: "Booked value", value: fmtAmount(counts.booked_value), description: "Total freight value.", change: "GBP", tone: "neutral" },
        { label: "Assignment gaps", value: counts.assignment_gaps, description: "Missing driver or vehicle.", change: "Needs dispatch", tone: counts.assignment_gaps ? "danger" : "success" },
        { label: "Running late", value: etaRiskCount, description: "Open jobs past a planned arrival or departure.", change: "Ops review", tone: etaRiskCount ? "danger" : "success" },
        { label: "Critical jobs", value: counts.critical, description: "Critical priority bookings.", change: "Priority desk", tone: counts.critical ? "danger" : "neutral" }
      ],
      // booked_windows: forward planning; the quick-dispatch lists only disable a clash (utils/scheduleConflicts.js).
      drivers: await bookedWindows(db, "driver", await annotateDriverBlockers(db, drivers)),
      vehicles: await bookedWindows(db, "vehicle", await annotateDispatchBlockers(db, "vehicle", vehicles)),
      trailers: await bookedWindows(db, "trailer", await annotateDispatchBlockers(db, "trailer", trailers)),
      // What the list holds: all open jobs, and finished jobs since `since` unless allLoaded.
      history: { allLoaded: allHistory, since: allHistory ? null : historyFrom, days: RECENT_HISTORY_DAYS, olderFinished },
      jobs
    });

  } catch (err) {
    res.status(500).json({ message: "Job list error", error: err.message });
  }
};

// PATCH /api/jobs/:id/assignment
exports.updateJobAssignment = async (req, res) => {
  try {
    await ensureDriverOpsSchema();
    await ensureSoftDeleteSchema();
    await ensureJobCostSchema();

    const { id } = req.params;
    const driverId = req.body.driver_id || req.body.driverId || null;
    const vehicleId = req.body.vehicle_id || req.body.vehicleId || null;
    const trailerId = req.body.trailer_id || req.body.trailerId || null;
    const hasFreight = Object.prototype.hasOwnProperty.call(req.body, "freight_amount") || Object.prototype.hasOwnProperty.call(req.body, "freightAmount");
    const freightAmount = hasFreight ? (req.body.freight_amount ?? req.body.freightAmount) : undefined;
    const priorityLevel = req.body.priority_level || req.body.priorityLevel || null;

    const [[job]] = await db.query(
      `SELECT id, trip_code, driver_id, vehicle_id, trailer_id, freight_amount_gbp, priority_level, dispatch_status, driver_job_status,
              planned_departure, calculated_unload_end, eta, total_job_duration_mins
       FROM trips WHERE id = ? AND deleted_at IS NULL`,
      [id]
    );
    if (!job) return res.status(404).json({ message: "Job not found." });
    const touchesAssets = ["driver_id", "driverId", "vehicle_id", "vehicleId", "trailer_id", "trailerId"].some(key => Object.hasOwn(req.body, key));
    if (touchesAssets && ["completed", "cancelled", "failed"].includes(job.dispatch_status)) {
      return res.status(409).json({ message: `This job is ${job.dispatch_status}; driver, truck and trailer are locked to preserve its history.` });
    }
    if (touchesAssets && ["loading", "active"].includes(job.dispatch_status) && !vehicleId && (Object.hasOwn(req.body, "vehicle_id") || Object.hasOwn(req.body, "vehicleId"))) {
      return res.status(409).json({ message: "A job that is loading or on the road must keep a truck assigned." });
    }
    const sent = (snake, camel) => Object.hasOwn(req.body, snake) || Object.hasOwn(req.body, camel);
    const after = {
      driver_id: sent("driver_id", "driverId") ? driverId : job.driver_id,
      vehicle_id: sent("vehicle_id", "vehicleId") ? vehicleId : job.vehicle_id,
      trailer_id: sent("trailer_id", "trailerId") ? trailerId : job.trailer_id
    };
    const started = jobHasStarted(job);
    const changesAssets = ["driver_id", "vehicle_id", "trailer_id"].some(key => String(after[key] || "") !== String(job[key] || ""));
    // Once the job has started a change is a handover: the reason is kept, and the job carries on where it is.
    const handover = started && changesAssets;
    const changeReason = String(req.body.change_reason || "").trim();
    if (handover && !after.driver_id && job.driver_id) return res.status(409).json({ message: "A job that has started must keep a driver. Choose the new driver instead." });
    if (handover && changeReason.length < 3) return res.status(400).json(REASON_NEEDED);
    if (hasFreight && ["completed", "cancelled", "failed"].includes(job.dispatch_status)) return res.status(409).json({ message: `This job is ${job.dispatch_status}; its freight is locked.` });
    if (hasFreight) {
      const [[priced]] = await db.query("SELECT COUNT(*) AS n FROM job_goods WHERE trip_id=? AND price_gbp IS NOT NULL", [id]);
      if (Number(priced.n)) return res.status(409).json({ message: "The freight of this job is added up from its goods lines. Change the prices in Edit Job." });
    }

    if (driverId) {
      const [[driver]] = await db.query(
        `SELECT id FROM drivers WHERE id = ? AND archived_at IS NULL`,
        [driverId]
      );
      if (!driver) return res.status(400).json({ message: "Selected driver is not available for assignment." });
    }
    if (vehicleId) {
      const [[vehicle]] = await db.query(`SELECT id FROM vehicles WHERE id = ? AND status != 'stopped'`, [vehicleId]);
      if (!vehicle) return res.status(400).json({ message: "Selected truck is not available for assignment." });
    }
    if (trailerId) {
      const [[trailer]] = await db.query(`SELECT id FROM trailers WHERE id = ? AND status != 'maintenance'`, [trailerId]);
      if (!trailer) return res.status(400).json({ message: "Selected trailer is not available for assignment." });
    }
    // Forward planning: the chosen driver / truck / trailer may have other jobs, just not at the same time.
    const scheduleClash = await checkScheduleClashes(db, { driver: driverId, vehicle: vehicleId, trailer: trailerId }, { ...job, from_now: started }, id);
    if (scheduleClash) return res.status(scheduleClash.status).json(scheduleClash.body);

    if (handover) {
      // The new driver or truck must be free right now, not only on paper.
      const busy = await checkNotBusyNow(db, {
        driver_id: String(after.driver_id || "") !== String(job.driver_id || "") ? after.driver_id : null,
        vehicle_id: String(after.vehicle_id || "") !== String(job.vehicle_id || "") ? after.vehicle_id : null,
        trailer_id: String(after.trailer_id || "") !== String(job.trailer_id || "") ? after.trailer_id : null
      }, id);
      if (busy) return res.status(busy.status).json({ ...busy.body, message: busy.body.message.replace("before starting this one", "first, or choose another one") });
    }
    const complianceBlock = await checkAssetsDispatchable(db, req, {
      vehicleId: vehicleId && String(vehicleId) !== String(job.vehicle_id || "") ? vehicleId : null,
      trailerId: trailerId && String(trailerId) !== String(job.trailer_id || "") ? trailerId : null,
      driverId: driverId && String(driverId) !== String(job.driver_id || "") ? driverId : null,
      jobId: job.id
    });
    if (complianceBlock) return res.status(complianceBlock.status).json(complianceBlock.body);
    const setsVehicle = Object.hasOwn(req.body, "vehicle_id") || Object.hasOwn(req.body, "vehicleId");
    const setsTrailer = Object.hasOwn(req.body, "trailer_id") || Object.hasOwn(req.body, "trailerId");
    if (setsVehicle || setsTrailer) {
      const trailerBlock = await trailerNeededBlock(db, setsVehicle ? vehicleId : job.vehicle_id, setsTrailer ? trailerId : job.trailer_id);
      if (trailerBlock) return res.status(trailerBlock.status).json(trailerBlock.body);
    }

    const driverChanged = Object.prototype.hasOwnProperty.call(req.body, "driver_id") || Object.prototype.hasOwnProperty.call(req.body, "driverId")
      ? String(job.driver_id || "") !== String(driverId || "")
      : false;
    const updates = [];
    const values = [];

    if (Object.prototype.hasOwnProperty.call(req.body, "driver_id") || Object.prototype.hasOwnProperty.call(req.body, "driverId")) {
      updates.push("driver_id = ?");
      values.push(driverId || null);
      // New driver → "accepted"; driver removed → no driver status at all (never "Accepted" with nobody).
      updates.push("driver_job_status = CASE WHEN ? IS NULL THEN NULL WHEN ? = 1 AND NOT ? THEN 'accepted' ELSE driver_job_status END");
      values.push(driverId || null, driverChanged ? 1 : 0, started ? 1 : 0);
    }
    if (Object.prototype.hasOwnProperty.call(req.body, "vehicle_id") || Object.prototype.hasOwnProperty.call(req.body, "vehicleId")) {
      updates.push("vehicle_id = ?");
      values.push(vehicleId || null);
    }
    if (Object.prototype.hasOwnProperty.call(req.body, "trailer_id") || Object.prototype.hasOwnProperty.call(req.body, "trailerId")) {
      updates.push("trailer_id = ?");
      values.push(trailerId || null);
    }
    if (hasFreight && freightAmount !== '' && freightAmount != null && optionalNonNegativeNumber(freightAmount) == null) return res.status(400).json({ message: 'Freight must be a finite amount of zero or more.' });
    if (priorityLevel && !['standard','priority','critical'].includes(priorityLevel)) return res.status(400).json({ message: 'Invalid priority.' });
    if (hasFreight) {
      updates.push("freight_amount_gbp = ?");
      values.push(freightAmount === "" || freightAmount == null ? null : Number(freightAmount));
    }
    if (priorityLevel) {
      updates.push("priority_level = ?");
      values.push(priorityLevel);
    }

    if (updates.length === 0) {
      return res.status(400).json({ message: "No editable job fields supplied." });
    }

    await db.query(
      `UPDATE trips SET ${updates.join(", ")} WHERE id = ? AND deleted_at IS NULL`,
      [...values, id]
    );
    if (Object.hasOwn(req.body, 'vehicle_id') || Object.hasOwn(req.body, 'vehicleId')) {
      if (job.vehicle_id && String(job.vehicle_id) !== String(vehicleId || '')) await releaseVehicle(db, job.vehicle_id, id);
      if (vehicleId) await bookVehicle(db, vehicleId, job.dispatch_status, id);
    }
    if (Object.hasOwn(req.body, 'trailer_id') || Object.hasOwn(req.body, 'trailerId')) {
      if (job.trailer_id && String(job.trailer_id) !== String(trailerId || '')) await releaseTrailer(db, job.trailer_id, id);
      if (trailerId) await bookTrailer(db, trailerId, job.dispatch_status, id);
    }

    let handedOver = null;
    if (handover) {
      handedOver = await recordHandover(db, { job, after, reason: changeReason, meetingPlace: req.body.meeting_place, changedBy: req.sessionUser?.name });
      const place = handedOver.meetingPlace ? ` Meet at: ${handedOver.meetingPlace}.` : "";
      const names = handedOver.parts.filter(part => part.kind !== "driver").map(part => `${part.label} is now ${part.to}`).join(". ");
      const body = handedOver.driverChanged
        ? `Trip handed over to you: ${job.trip_code}.${place} It is already under way: open it, tap Take over, and carry on from the next stop.${names ? ` ${names}.` : ""}`
        : `Change on ${job.trip_code}: ${names}.${place} Carry on from the next stop.`;
      (await noteToDriver(db, { driverId: after.driver_id, tripId: id, body })).send();
      if (handedOver.driverChanged) emitDriverJobAssigned({ driverId: Number(after.driver_id), jobId: Number(id), jobCode: job.trip_code, message: body });
    } else if (driverChanged && driverId) {
      await db.query(
        `INSERT INTO driver_job_status_events (trip_id, driver_id, status, reason, source, created_at)
         VALUES (?, ?, 'accepted', 'Job assigned by dispatch', 'dispatch', ?)`,
        [id, driverId, ukNowDateTimeKey()]
      );

      const [[assignedJob]] = await db.query(
        `SELECT t.trip_code, t.planned_departure,
                COALESCE(r.origin_hub, t.pickup_address, 'Pickup TBD') AS pickup_label,
                COALESCE(r.destination_hub, t.drop_address, 'Drop TBD') AS drop_label,
                d.full_name AS driver_name
         FROM trips t
         LEFT JOIN routes r ON r.id = t.route_id
         LEFT JOIN drivers d ON d.id = t.driver_id
         WHERE t.id = ?`,
        [id]
      );
      const body = `New job assigned: ${assignedJob?.trip_code || job.trip_code}. ${assignedJob?.pickup_label || "Pickup TBD"} to ${assignedJob?.drop_label || "Drop TBD"}. Please open the driver app to start the job.`;
      const [messageResult] = await db.query(
        `INSERT INTO driver_messages (driver_id, sender_role, sender_name, body, trip_id)
         VALUES (?, 'dispatch', 'Dispatch', ?, ?)`,
        [driverId, body, id]
      );
      const [[createdMessage]] = await db.query(`SELECT * FROM driver_messages WHERE id=?`, [messageResult.insertId]);
      const message = {
        id: createdMessage.id,
        driverId: Number(driverId),
        driverName: assignedJob?.driver_name || "Driver",
        senderRole: createdMessage.sender_role,
        senderName: createdMessage.sender_name || "Dispatch",
        body: createdMessage.body,
        tripId: createdMessage.trip_id,
        isRead: Boolean(createdMessage.is_read),
        at: fmtDateTime(createdMessage.sent_at),
        sentAt: createdMessage.sent_at ? new Date(createdMessage.sent_at).toISOString() : null
      };
      emitDriverChatMessage(message);
      emitDriverJobAssigned({
        driverId: Number(driverId),
        jobId: Number(id),
        jobCode: assignedJob?.trip_code || job.trip_code,
        message: body
      });
    }

    await logActivity(req, {
      module: "jobs",
      action: "inline_update",
      entityType: "job",
      entityId: id,
      entityLabel: job.trip_code,
      details: {
        previous_driver_id: job.driver_id,
        driver_id: Object.prototype.hasOwnProperty.call(req.body, "driver_id") || Object.prototype.hasOwnProperty.call(req.body, "driverId") ? driverId || null : job.driver_id,
        vehicle_id: Object.prototype.hasOwnProperty.call(req.body, "vehicle_id") || Object.prototype.hasOwnProperty.call(req.body, "vehicleId") ? vehicleId || null : job.vehicle_id,
        trailer_id: Object.prototype.hasOwnProperty.call(req.body, "trailer_id") || Object.prototype.hasOwnProperty.call(req.body, "trailerId") ? trailerId || null : job.trailer_id,
        freight_amount_gbp: hasFreight ? freightAmount : job.freight_amount_gbp,
        priority_level: priorityLevel || job.priority_level,
        ...(handedOver ? { change_reason: changeReason, meeting_place: handedOver.meetingPlace } : {})
      }
    });

    emitJobUpdate({ jobId: Number(id), source: handedOver ? "job-handover" : "admin-planner", previousDriverId: job.driver_id });

    res.json({ message: handedOver ? "Changed. The job carries on from where it is." : "Job updated from planner." });
  } catch (err) {
    res.status(500).json({ message: "Planner update error", error: err.message });
  }
};

// Read-only route preview. Keep every stop in order, including unresolved stops.
// GET /api/jobs/:id/drops/:dropKey/pod — signature and photo of one drop, loaded when someone opens them.
// dropKey "job" is the single POD older app versions submit for the whole job.
exports.getJobDropPod = async (req, res) => {
  try {
    const { id, dropKey } = req.params;
    const [[pod]] = dropKey === "job"
      ? await db.query(`SELECT pod_signature_data AS signature_data, pod_photo_data AS photo_data FROM trips WHERE id=? AND deleted_at IS NULL`, [id])
      : await db.query(
          `SELECT o.signature_data, o.photo_data FROM job_drop_outcomes o INNER JOIN trips t ON t.id = o.trip_id
           WHERE o.trip_id=? AND o.drop_key=? AND o.outcome='delivered' AND t.deleted_at IS NULL`,
          [id, dropKey]
        );
    if (!pod?.signature_data && !pod?.photo_data) return res.status(404).json({ message: "No proof of delivery is saved for this drop." });
    res.json({ signatureData: pod.signature_data || "", photoData: pod.photo_data || "" });
  } catch (err) {
    if (err.code === "ER_NO_SUCH_TABLE") return res.status(404).json({ message: "No proof of delivery is saved for this drop." });
    res.status(500).json({ message: "Proof of delivery error", error: err.message });
  }
};

// Each driven leg is asked from the free road service once; the last 500 are kept.
const roadLegs = new Map();
async function roadLeg(from, to) {
  const coords = `${from.longitude},${from.latitude};${to.longitude},${to.latitude}`;
  if (roadLegs.has(coords)) return roadLegs.get(coords);
  const data = await fetchJson(`https://router.project-osrm.org/route/v1/driving/${coords}?overview=full&geometries=geojson&steps=false`, 10000);
  const route = data.routes?.[0];
  if (!route?.geometry?.coordinates?.length) return null;
  const leg = { coordinates: route.geometry.coordinates, distanceMiles: Math.round(route.distance / 1609.344 * 10) / 10, durationMins: Math.round(route.duration / 60), source: "road" };
  if (roadLegs.size >= 500) roadLegs.delete(roadLegs.keys().next().value);
  roadLegs.set(coords, leg);
  return leg;
}

// Points (with what is already done there) and road legs of a job, or null when there is no such job.
async function routeMapFor(jobId) {
  await ensureDriverOpsSchema();
  await ensureSoftDeleteSchema();
  const [[job]] = await db.query(
    `SELECT t.*, r.origin_hub, r.destination_hub FROM trips t LEFT JOIN routes r ON r.id=t.route_id WHERE t.id=? AND t.deleted_at IS NULL`, [jobId]
  );
  if (!job) return null;
  const [stops] = await db.query(`SELECT * FROM job_stops WHERE trip_id=? ORDER BY stop_order, id`, [jobId]);
  const progress = buildJobPoints(job, stops);
  const locations = describeRoute(job, stops).map(({ address, label, kind }, index) => ({ address, label, kind, status: progress[index].status }));
  const lookups = new Map();
  const points = await Promise.all(locations.map(async (location, index) => {
    const postcode = extractUkPostcode(location.address);
    if (postcode && !lookups.has(postcode)) lookups.set(postcode, lookupPostcode(postcode).catch(() => null));
    const point = postcode ? await lookups.get(postcode) : null;
    return { ...location, index, ...(point || {}), resolved: Boolean(point) };
  }));
  const legs = await Promise.all(points.slice(1).map(async (to, index) => {
    const from = points[index];
    const base = { from: index, to: index + 1, coordinates: [], distanceMiles: null, durationMins: null, source: "unavailable" };
    if (!from.resolved || !to.resolved) return base;
    const road = await roadLeg(from, to).catch(() => null);   // the sequence stays when the routing service is unavailable
    return road ? { ...base, ...road } : { ...base, coordinates: [[from.longitude, from.latitude], [to.longitude, to.latitude]], source: "straight-line" };
  }));
  return { points, legs };
}
exports.routeMapFor = routeMapFor;

exports.getRouteMap = async (req, res) => {
  try {
    const route = await routeMapFor(req.params.id);
    if (!route) return res.status(404).json({ message: "Job not found." });
    res.json({ ...route, path: await drivenPath(req.params.id).catch(() => []) });
  } catch (err) {
    res.status(500).json({ message: "Could not load route map. Please retry." });
  }
};

// GET /api/jobs/:id
exports.getJobById = async (req, res) => {
  guardMoney(req, res);
  try {
    await ensureDriverOpsSchema();
    await ensureSoftDeleteSchema();
    await ensureJobCostSchema();
    await ensureReferenceSchema();

    const { id } = req.params;

    const currentSettings = await currentCostSettings();

    const [[t]] = await db.query(
      `SELECT t.*,
              c.company_name, c.contact_name as cust_contact, c.email as cust_email, c.phone as cust_phone,
              t.client_phone,
              r.route_code, r.origin_hub, r.destination_hub,
              COALESCE(t.estimated_distance_km, r.distance_km) AS distance_km,
              COALESCE(t.estimated_eta_mins / 60, r.standard_eta_hours) AS standard_eta_hours,
              d.full_name as driver_name, d.phone as driver_phone, d.employee_code, d.license_number, d.compliance_status,
              v.registration_number, v.model_name, v.truck_type, v.fleet_code, v.capacity_tonnes, v.fuel_mpg AS vehicle_fuel_mpg,
              tr.trailer_code, tr.registration_number AS trailer_registration, tr.trailer_type,
              tr.capacity_tonnes AS trailer_capacity_tonnes
       FROM trips t
       LEFT JOIN customers c ON t.customer_id = c.id
       LEFT JOIN routes    r ON t.route_id    = r.id
       LEFT JOIN drivers   d ON t.driver_id   = d.id
       LEFT JOIN vehicles  v ON t.vehicle_id  = v.id
       LEFT JOIN trailers  tr ON t.trailer_id  = tr.id
       WHERE t.id = ? AND t.deleted_at IS NULL`,
      [id]
    );
    if (!t) return res.status(404).json({ message: "Job not found." });
    const hydratedJob = t;
    const j = hydratedJob;

    const [stops] = await db.query(
      `SELECT * FROM job_stops WHERE trip_id = ? ORDER BY stop_order ASC`, [id]
    );
    const [workLines] = await db.query("SELECT load_point, unload_point FROM job_goods WHERE trip_id=?", [id]);
    Object.assign(j, normalisePlan({ ...j, drop_work: workAt("drop-1", workLines), stops }));
    const [expenses] = await db.query(
      `SELECT e.*, d.full_name
       FROM driver_expenses e
       LEFT JOIN drivers d ON d.id = e.driver_id
       WHERE e.trip_id = ?
       ORDER BY e.expense_at DESC`,
      [id]
    );
    const [statusEvents] = await db.query(
      `SELECT status, created_at FROM driver_job_status_events WHERE trip_id=? ORDER BY created_at ASC, id ASC`,
      [id]
    );
    const punctuality = assessPunctuality(buildJobPoints(j, stops, statusEvents), { dispatchStatus: j.dispatch_status });
    const pickupPoint = punctuality.points.find(point => point.key === "pickup");
    const fuelExpenses = expenses.filter(e => e.expense_type === "fuel").reduce((sum, e) => sum + Number(e.amount_gbp || 0), 0);
    const otherExpenses = expenses.filter(e => !["fuel", "toll"].includes(e.expense_type)).reduce((sum, e) => sum + Number(e.amount_gbp || 0), 0);
    const { econ, settings, freightValue, profitLossValue = null } = jobEconomics(j, punctuality.points, currentSettings, { fuelExpenses, otherExpenses });
    const [defects] = j.vehicle_id ? await db.query(
      `SELECT * FROM defect_reports
       WHERE vehicle_id = ?
       ORDER BY reported_at DESC LIMIT 8`,
      [j.vehicle_id]
    ) : [[]];

    const stopStatusTone = { pending: "neutral", arrived: "warning", completed: "success", skipped: "danger" };
    // No driver → no driver status ("Unassigned"), never a default "Accepted".
    const driverStatus = hydratedJob.driver_id ? hydratedJob.driver_job_status || "accepted" : "unassigned";
    const progress = await buildRouteProgress(j, stops, statusEvents, punctuality);
    const dropOutcomes = await loadDropOutcomes(j.id, punctuality.points);
    const goodsLines = (await goodsByTrip(db, [j.id])).get(Number(j.id)) || [];

    res.json({
      id: hydratedJob.id,
      code: hydratedJob.trip_code,
      status: hydratedJob.dispatch_status,
      statusTone: dispatchTone[hydratedJob.dispatch_status] || "neutral",
      priority: hydratedJob.priority_level,
      priorityTone: priorityTone[hydratedJob.priority_level] || "neutral",
      podStatus: hydratedJob.pod_status,
      delayReason: hydratedJob.delay_reason,
      cancellationReason: hydratedJob.cancellation_reason,
      failedDeliveryReason: hydratedJob.failed_delivery_reason,
      specialInstructions: hydratedJob.special_instructions,
      form: {
        planned_charges_gbp: j.planned_charges_gbp != null ? Number(j.planned_charges_gbp) : null,
        customer_id: j.customer_id,
        route_id: j.route_id,
        driver_id: j.driver_id,
        vehicle_id: j.vehicle_id,
        trailer_id: j.trailer_id,
        planned_departure: rawDateTime(j.planned_departure),
        delivery_deadline: rawDateTime(j.delivery_deadline)
      },
      driverExecution: {
        status: driverStatus,
        statusLabel: driverStatusLabel[driverStatus] || driverStatus,
        statusTone: driverStatusTone[driverStatus] || "neutral",
        deliveryNotes: j.delivery_notes || "—",
        failedDeliveryReason: j.failed_delivery_reason || "—"
      },
      proofOfDelivery: {
        status: j.pod_status,
        signatureData: j.pod_signature_data || "",
        photoData: j.pod_photo_data || "",
        deliveryNotes: j.delivery_notes || "",
        drops: dropOutcomes
      },

      customer: j.company_name ? {
        name: j.company_name,
        contact: j.cust_contact,
        email: j.cust_email,
        phone: j.cust_phone
      } : { name: j.client_name || "—", phone: j.client_phone || "—" },

      route: {
        code: j.route_code,
        from: j.origin_hub || j.pickup_address,
        to: j.destination_hub || j.drop_address,
        pickupAddress: j.pickup_address,
        dropAddress: j.drop_address,
        distanceKm: j.distance_km,
        distanceMiles: j.distance_km ? Math.round(j.distance_km * 0.621371 * 10) / 10 : null,
        etaHours: j.standard_eta_hours,
        legs: readLegs(j.estimated_legs_json, 1 + stops.length)
      },

      schedule: {
        collectionArrival: fmtDateTime(j.planned_departure),
        collectionArrivalRaw: rawDateTime(j.planned_departure),
        actualCollectionArrival: fmtDateTime(pickupPoint.actualArrival),
        collectionDeparture: fmtDateTime(j.loading_done_time),
        plannedDeliveryArrival: fmtDateTime(j.calculated_arrival || j.eta),
        plannedDeliveryDeparture: fmtDateTime(j.calculated_unload_end),
        eta: fmtDateTime(j.eta),
        actualDeparture: fmtDateTime(j.actual_departure),
        actualArrival: fmtDateTime(j.actual_arrival),
        deliveryDeadline: fmtDateTime(j.delivery_deadline),
        planAfterDeadline: Boolean(j.delivery_deadline && j.calculated_arrival
          && wallMinutesBetween(rawDateTime(j.delivery_deadline), rawDateTime(j.calculated_arrival)) > 0),
        dockWindow: j.dock_window || "—"
      },

      load: {
        type: j.load_type || "general",
        weightKg: j.load_weight_kg ? `${j.load_weight_kg} kg` : "—",
        volumeCbm: j.load_volume_cbm ? `${j.load_volume_cbm} cbm` : "—",
        vehicleRequirement: j.vehicle_type_requirement || "—",
        description: j.load_description || "—",
        freight: fmtAmount(j.freight_amount_gbp),
        freightValue: Number(j.freight_amount_gbp || 0),
        reference: j.reference || "—",
        loadId: j.load_id || "—"
      },
      dispatcherNotes: j.dispatcher_notes || "—",

      timing: {
        loadingDoneTime: rawDateTime(j.loading_done_time),
        loadingDurationMins: effectiveLoadingMins(j),
        unloadingDurationMins: effectiveUnloadingMins(j),
        calculatedArrival: rawDateTime(j.calculated_arrival),
        calculatedUnloadEnd: rawDateTime(j.calculated_unload_end),
        totalJobDurationMins: j.total_job_duration_mins
      },

      punctuality: punctuality.summary,
      points: punctuality.points.map(({ key, label, kind, status }) => ({ key, label, kind, status })),
      primaryDropType: j.primary_drop_type || null,
      goods: describeGoods(goodsLines, punctuality.points, { dispatchStatus: j.dispatch_status, jobClient: j.company_name || j.client_name }),
      onBoard: mostOnBoard(goodsLines, punctuality.points.map(point => point.key)),
      economics: econ ? {
        ...econ,
        freightValue,
        profitLossValue,
        profitLoss: profitLossValue == null ? null : fmtAmount(Math.abs(profitLossValue)),
        isProfitable: profitLossValue == null ? null : profitLossValue >= 0,
        settings: {
          fuelPricePerLitre: settings.fuel_price_per_litre,
          mpg: settings.mpg,
          driverRatePerHour: settings.driver_rate_per_hour,
          fleetCostPerHour: settings.fleet_cost_per_hour,
          marginPct: settings.margin_pct,
          avgSpeedMph: settings.avg_speed_mph
        }
      } : null,

      driver: t.driver_name ? {
        name: t.driver_name,
        phone: t.driver_phone,
        employeeCode: t.employee_code,
        license: t.license_number,
        compliance: t.compliance_status,
        // The live dispatch rule (licence check, points, CPC, medical, tacho...), not the stored flag,
        // which can still say "clear" for a driver who may not be dispatched.
        dispatchBlockers: t.driver_id ? ((await driverBlockers(db, [t.driver_id])).get(Number(t.driver_id))?.all || []) : []
      } : null,

      vehicle: t.registration_number ? {
        registration: t.registration_number,
        model: t.model_name,
        type: t.truck_type,
        fleetCode: t.fleet_code,
        capacity: t.capacity_tonnes ? `${t.capacity_tonnes}t` : "—"
      } : null,

      trailer: t.trailer_registration ? {
        code: t.trailer_code,
        registration: t.trailer_registration,
        type: t.trailer_type,
        capacity: t.trailer_capacity_tonnes ? `${t.trailer_capacity_tonnes}t` : "—"
      } : null,

      stops: stops.map((s, i) => ({
        id: s.id,
        order: s.stop_order,
        type: s.stop_type,
        address: s.address,
        contactName: s.contact_name || "—",
        contactPhone: s.contact_phone || "—",
        plannedArrival: fmtDateTime(s.planned_arrival),
        plannedArrivalRaw: rawDateTime(s.planned_arrival),
        plannedDeparture: fmtDateTime(s.planned_departure),
        plannedDepartureRaw: rawDateTime(s.planned_departure),
        actualArrival: fmtDateTime(s.actual_arrival),
        actualArrivalRaw: rawDateTime(s.actual_arrival),
        actualDeparture: fmtDateTime(s.actual_departure),
        actualDepartureRaw: rawDateTime(s.actual_departure),
        status: s.status,
        tone: stopStatusTone[s.status] || "neutral",
        notes: s.notes || "—"
      })),

      routeProgress: progress.routeProgress,
      geofenceEvents: progress.geofenceEvents,

      driverExpenses: expenses.map(e => ({
        id: e.id,
        type: e.expense_type,
        amount: fmtAmount(e.amount_gbp),
        notes: e.notes || "—",
        driver: e.full_name || "Driver",
        at: fmtDateTime(e.expense_at)
      })),

      vehicleDefects: defects.map(d => ({
        id: d.id,
        type: d.defect_type,
        description: d.description || "—",
        severity: d.severity,
        tone: d.severity === "critical" || d.severity === "high" ? "danger" : d.severity === "medium" ? "warning" : "neutral",
        reportedBy: d.reported_by || "—",
        status: d.status,
        at: fmtDateTime(d.reported_at)
      }))
    });
  } catch (err) {
    res.status(500).json({ message: "Job detail error", error: err.message });
  }
};

// POST /api/jobs
// Tolls / Dartford / ULEZ-CAZ / DVS charges planned for a job (only when sent). Returns an error or null.
async function savePlannedCharges(conn, jobId, body) {
  if (!Object.hasOwn(body || {}, "planned_charges_gbp")) return null;
  const raw = body.planned_charges_gbp;
  const value = raw === "" || raw == null ? null : Number(raw);
  if (value !== null && (!Number.isFinite(value) || value < 0 || value > 100000)) return "Tolls and charges must be a positive amount.";
  await conn.query("UPDATE trips SET planned_charges_gbp=? WHERE id=?", [value, jobId]);
  return null;
}

// Goods lines sent with a job. In a request a stop is "stop-0", "stop-1"… (its place in the stops list) because a
// new stop has no id yet; a saved stop's id is accepted too. Sets the stop types, the load text and the freight.
// Returns an error message or null; body.goodsLines holds the checked lines.
function applyGoods(body) {
  const stops = body.stops || [];
  const missing = stops.findIndex(stop => !String(stop.address || "").trim());
  if (missing >= 0) return { field: "stops", message: `Stop ${missing + 2} needs an address.` };
  const keyOf = point => {
    const index = stops.findIndex(stop => stop.id && String(stop.id) === String(point));
    return index >= 0 ? `stop-${index}` : point;
  };
  const kinds = Object.fromEntries(stops.map((stop, index) => [`stop-${index}`, stop.stop_type]));
  const goods = Array.isArray(body.goods)
    ? body.goods.map(line => ({ ...line, load_point: keyOf(line?.load_point), unload_point: keyOf(line?.unload_point) })) : body.goods;
  const { error, lines } = readGoodsLines(goods, ["pickup", "drop-1", ...Object.keys(kinds)], kinds);
  if (error) return { field: "goods", message: error };
  body.stops = stops.map((stop, index) => ({ ...stop, stop_type: stopTypeFromGoods(`stop-${index}`, stop.stop_type, lines) }));
  body.primary_drop_type = !lines.some(line => line.unload_point === "drop-1") && lines.some(line => line.load_point === "drop-1") ? "pickup" : null;
  markWork(body, body.stops, lines, (_stop, index) => `stop-${index}`);
  body.load_description = goodsText(lines);
  const freight = goodsFreight(lines);
  if (freight != null) body.freight_amount = freight;
  body.goodsLines = lines;
  return null;
}

const requestPoint = (stops, key) => {
  const index = (stops || []).findIndex(stop => String(stop.id) === String(key));
  return index >= 0 ? `stop-${index}` : key;
};

// Saves the goods lines of a job. stopIds: the saved id of every stop, in order.
async function saveGoods(conn, tripId, lines, stopIds, { jobClient }) {
  const point = key => (/^stop-\d+$/.test(key) ? String(stopIds[Number(key.slice(5))]) : key);
  const kept = [];
  for (const [index, line] of lines.entries()) {
    const client = line.client_name && !sameName(line.client_name, jobClient) ? line.client_name : null;
    const values = {
      line_no: index + 1, description: line.description, pallets: line.pallets, weight_kg: line.weight_kg,
      load_point: point(line.load_point), unload_point: point(line.unload_point),
      customer_id: client ? await matchCustomerByName(conn, client) : null, client_name: client, price_gbp: line.price_gbp
    };
    const [updated] = line.id ? await conn.query("UPDATE job_goods SET ? WHERE id=? AND trip_id=?", [values, line.id, tripId]) : [{ affectedRows: 0 }];
    if (updated.affectedRows) kept.push(line.id);
    else kept.push((await conn.query("INSERT INTO job_goods SET ?", [{ ...values, trip_id: tripId }]))[0].insertId);
  }
  await conn.query("DELETE FROM job_goods WHERE trip_id=? AND id NOT IN (?)", [tripId, kept]);
}

exports.createJob = async (req, res) => {
  const conn = await db.getConnection();
  try {
    await ensureDriverOpsSchema();
    await ensureSoftDeleteSchema();
    await ensureJobCostSchema();
    await ensureReferenceSchema();
    await conn.beginTransaction();

    if (!Array.isArray(req.body.stops || [])) { await conn.rollback(); return res.status(400).json({ message: 'Stops must be a list.' }); }
    if (Object.hasOwn(req.body, "goods")) {
      const goodsError = applyGoods(req.body);
      if (goodsError) { await conn.rollback(); return res.status(400).json(goodsError); }
    }
    const legs = readLegs(req.body.estimated_legs, 1 + (req.body.stops || []).length);
    const inputError = validateJobTiming(req.body);
    if (inputError) { await conn.rollback(); return res.status(400).json(timingBody(inputError)); }
    if (legs) req.body.stops = fillStopTimes(req.body, legs);
    req.body = normalisePlan(req.body);
    const {
      customer_id, client_name, client_phone,
      route_id, pickup_address, drop_address,
      planned_departure, dock_window,
      load_type, load_weight_kg, load_volume_cbm, vehicle_type_requirement, delivery_deadline, load_description,
      freight_amount, priority_level, special_instructions,
      driver_id, vehicle_id, trailer_id, dispatcher_notes,
      loading_done_time, loading_duration_mins, unloading_duration_mins,
      estimated_distance_km, estimated_eta_mins,
      calculated_arrival, calculated_unload_end, total_job_duration_mins,
      reference, load_id,
      stops = []
    } = req.body;

    const timingError = validateJobTiming(req.body);
    if (timingError) {
      await conn.rollback();
      return res.status(400).json(timingBody(timingError));
    }
    // A CSV import must not create a job twice. The page only knows the jobs it has loaded (recent
    // history), so the reference / load ID check is done here against every job.
    if (req.body.source === "csv_import" && (String(reference || "").trim() || String(load_id || "").trim())) {
      const [[duplicate]] = await conn.query(
        `SELECT trip_code FROM trips WHERE deleted_at IS NULL
           AND ((? <> '' AND LOWER(TRIM(reference)) = ?) OR (? <> '' AND LOWER(TRIM(load_id)) = ?)) LIMIT 1`,
        [String(reference || "").trim().toLowerCase(), String(reference || "").trim().toLowerCase(),
          String(load_id || "").trim().toLowerCase(), String(load_id || "").trim().toLowerCase()]
      );
      if (duplicate) {
        await conn.rollback();
        return res.status(409).json({ field: "reference", message: `Already exists as job ${duplicate.trip_code}.` });
      }
    }

    let resolvedClientName = client_name || null;
    // A typed client name is linked to its customer account (created if new), so invoices can use the
    // customer's billing address and VAT number and the Customers page counts the job.
    const linkedCustomerId = customer_id || await matchCustomerByName(conn, client_name, { phone: req.body.client_phone });
    if (customer_id && !resolvedClientName) {
      const [[customer]] = await conn.query(`SELECT company_name FROM customers WHERE id = ?`, [customer_id]);
      resolvedClientName = customer?.company_name || null;
    }

    if (!customer_id && !resolvedClientName) {
      await conn.rollback();
      return res.status(400).json({ field: "client_name", message: "Select a customer or enter a client name." });
    }
    const accountBlock = await customerBlock(conn, linkedCustomerId, req.body.goods);
    if (accountBlock) {
      await conn.rollback();
      return res.status(accountBlock.status).json(accountBlock.body);
    }

    // Forward planning: a driver / truck / trailer may hold several jobs as long as the times do not overlap.
    const scheduleClash = await checkScheduleClashes(conn, { driver: driver_id, vehicle: vehicle_id, trailer: trailer_id },
      { planned_departure, calculated_unload_end, total_job_duration_mins, stops }, 0);
    if (scheduleClash) {
      await conn.rollback();
      return res.status(scheduleClash.status).json(scheduleClash.body);
    }
    const complianceBlock = await checkAssetsDispatchable(conn, req, { vehicleId: vehicle_id, trailerId: trailer_id, driverId: driver_id });
    if (complianceBlock) {
      await conn.rollback();
      return res.status(complianceBlock.status).json(complianceBlock.body);
    }
    // After the legal check, so a truck that may not drive says why before asking for a trailer.
    const trailerBlock = await trailerNeededBlock(conn, vehicle_id, trailer_id);
    if (trailerBlock) {
      await conn.rollback();
      return res.status(trailerBlock.status).json(trailerBlock.body);
    }

    // With no collection departure time the truck leaves once loading is done.
    const routeStartTime = loading_done_time
      || (planned_departure ? addWallMinutes(planned_departure, Number(loading_duration_mins ?? DEFAULT_LOADING_MINS)) : null);
    let eta = null;
    if (estimated_eta_mins && routeStartTime) {
      eta = addWallMinutes(routeStartTime, Number(estimated_eta_mins));
    } else if (route_id && routeStartTime) {
      const [[route]] = await conn.query(`SELECT standard_eta_hours FROM routes WHERE id = ?`, [route_id]);
      if (route) {
        eta = addWallMinutes(routeStartTime, Number(route.standard_eta_hours) * 60);
      }
    }

    const jobCode = await generateJobCode(conn);

    const [result] = await conn.query(
      `INSERT INTO trips
         (trip_code, customer_id, client_name, client_phone, route_id, vehicle_id, trailer_id, driver_id,
          pickup_address, drop_address, dispatch_status, priority_level,
          planned_departure, eta, dock_window, pod_status,
          load_type, load_weight_kg, load_volume_cbm, vehicle_type_requirement, delivery_deadline,
          load_description, freight_amount_gbp, special_instructions, dispatcher_notes,
          driver_job_status,
          loading_done_time, loading_duration_mins, unloading_duration_mins, estimated_distance_km, estimated_eta_mins,
          calculated_arrival, calculated_unload_end, total_job_duration_mins,
          reference, load_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'planned', ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        jobCode,
        linkedCustomerId || null,
        resolvedClientName,
        client_phone || null,
        route_id || null,
        vehicle_id || null,
        trailer_id || null,
        driver_id || null,
        pickup_address || null,
        drop_address || null,
        priority_level || "standard",
        planned_departure || null,
        calculated_arrival || eta,
        dock_window || null,
        load_type || "general",
        load_weight_kg || null,
        load_volume_cbm || null,
        vehicle_type_requirement || null,
        delivery_deadline || null,
        load_description || null,
        optionalNonNegativeNumber(freight_amount),
        special_instructions || null,
        dispatcher_notes || null,
        driver_id ? "accepted" : null,
        loading_done_time || null,
        loading_duration_mins != null ? Number(loading_duration_mins) : DEFAULT_LOADING_MINS,
        unloading_duration_mins != null ? Number(unloading_duration_mins) : DEFAULT_UNLOADING_MINS,
        estimated_distance_km ? Number(estimated_distance_km) : null,
        estimated_eta_mins ? Number(estimated_eta_mins) : null,
        calculated_arrival || null,
        calculated_unload_end || null,
        optionalNonNegativeNumber(total_job_duration_mins),
        reference || null,
        load_id || null
      ]
    );

    const jobId = result.insertId;
    await conn.query("UPDATE trips SET primary_drop_type=?, estimated_legs_json=? WHERE id=?", [req.body.primary_drop_type || null, legs ? JSON.stringify(legs) : null, jobId]);
    // Book the job on today's cost rates (schema already ensured above, before the transaction).
    await snapshotCostSettings(conn, jobId);
    const chargesError = await savePlannedCharges(conn, jobId, req.body);
    if (chargesError) {
      await conn.rollback();
      return res.status(400).json({ message: chargesError });
    }
    if (canOverride(req) && String(req.body.compliance_override_reason || "").trim().length >= 5 && (vehicle_id || trailer_id || driver_id)) {
      await recordOverride(conn, jobId, String(req.body.compliance_override_reason).trim());
    }

    await bookVehicle(conn, vehicle_id, "planned", null);
    await bookTrailer(conn, trailer_id, "planned", null);

    // Insert stops
    const stopIds = [];
    for (let i = 0; i < stops.length; i++) {
      const s = stops[i];
      if (!s.address) continue;
      const [saved] = await conn.query(
        `INSERT INTO job_stops (trip_id, stop_order, stop_type, address, contact_name, contact_phone, planned_arrival, planned_departure, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [jobId, i + 1, s.stop_type || "delivery", s.address, s.contact_name || null, s.contact_phone || null, s.planned_arrival || null, s.planned_departure || null, s.notes || null]
      );
      stopIds.push(saved.insertId);
    }
    if (req.body.goodsLines) await saveGoods(conn, jobId, req.body.goodsLines, stopIds, { jobClient: resolvedClientName });
    // This job delivers goods that were refused on an earlier one.
    if (Number(req.body.redelivery_of_goods_id)) {
      await conn.query("UPDATE job_goods SET resolution='redeliver', resolution_note=?, resolved_at=? WHERE id=? AND resolution IS NULL",
        [`Booked again on job ${jobCode}`, ukNowDateTimeKey(), Number(req.body.redelivery_of_goods_id)]);
      const [[line]] = await conn.query("SELECT trip_id, description FROM job_goods WHERE id=?", [Number(req.body.redelivery_of_goods_id)]);
      if (line) await addHistory(conn, line.trip_id, { kind: "goods", label: `Refused goods booked again on job ${jobCode}: ${line.description}` }, { actorName: req.sessionUser?.name });
    }

    await conn.commit();

    // Saved without a road estimate or saved route (CSV import, API): work it out from the postcodes.
    if (!estimated_distance_km && !route_id) await refreshJobRouteEstimate(db, jobId);

    const [[newJob]] = await db.query(`SELECT id, trip_code FROM trips WHERE id = ?`, [jobId]);
    await logActivity(req, {
      module: "jobs",
      action: "create",
      entityType: "job",
      entityId: jobId,
      entityLabel: newJob?.trip_code || jobCode,
      details: { customer_id, client_name: resolvedClientName, client_phone, vehicle_id, trailer_id, driver_id }
    });
    emitJobUpdate({ jobId, source: "admin-create" });
    res.status(201).json({ message: "Job created.", job: newJob });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ message: "Job create error", error: err.message });
  } finally {
    conn.release();
  }
};

// PUT /api/jobs/:id
exports.updateJob = async (req, res) => {
  const conn = await db.getConnection();
  try {
    await ensureDriverOpsSchema();
    await ensureSoftDeleteSchema();
    await ensureJobCostSchema();
    await ensureReferenceSchema();
    await conn.beginTransaction();
    const { id } = req.params;

    const [[existing]] = await conn.query(`SELECT * FROM trips WHERE id = ? AND deleted_at IS NULL FOR UPDATE`, [id]);
    if (!existing) {
      await conn.rollback();
      return res.status(404).json({ message: "Job not found." });
    }

    const [savedStops] = await conn.query(`SELECT * FROM job_stops WHERE trip_id = ? ORDER BY stop_order, id FOR UPDATE`, [id]);
    const patch = req.body;
    if (["completed", "cancelled", "failed"].includes(existing.dispatch_status)) {
      // Closed jobs are history: only the references and the office's own notes may still be corrected.
      const allowed = ["reference", "load_id", "dispatcher_notes"].filter(key => Object.hasOwn(patch, key));
      if (!allowed.length || Object.keys(patch).some(key => !allowed.includes(key))) {
        await conn.rollback();
        return res.status(409).json({ code: "JOB_CLOSED", message: existing.dispatch_status === "completed"
          ? "This job is completed, so its addresses, times, goods and freight are locked. Only the reference, load ID and notes can be changed."
          : `This job is ${existing.dispatch_status}. Set it back to Planned before changing it.` });
      }
      await conn.query(`UPDATE trips SET ${allowed.map(key => `${key}=?`).join(", ")} WHERE id=?`, [...allowed.map(key => String(patch[key] || "").trim() || null), id]);
      await conn.commit();
      await logActivity(req, { module: "jobs", action: "update", entityType: "job", entityId: id, entityLabel: existing.trip_code, details: Object.fromEntries(allowed.map(key => [key, patch[key]])) });
      emitJobUpdate({ jobId: Number(id), source: "admin-edit", driverId: existing.driver_id, previousDriverId: existing.driver_id });
      return res.json({ message: "Job updated." });
    }
    if (patch.require_planned && existing.dispatch_status !== 'planned') { await conn.rollback(); return res.status(409).json({ message: 'Driver progress changed this job. Reload before editing.' }); }
    req.body = mergeJobUpdate(existing, patch, savedStops);
    if (jobHasStarted(existing) && ["driver_id", "vehicle_id", "trailer_id"].some(key => Object.hasOwn(patch, key) && String(patch[key] || "") !== String(existing[key] || ""))) {
      await conn.rollback();
      return res.status(409).json({ message: "This job has already started. Change its driver, truck or trailer from Quick Dispatch on the Jobs page, where the reason is recorded." });
    }
    const [savedGoods] = await conn.query("SELECT * FROM job_goods WHERE trip_id=? ORDER BY line_no, id FOR UPDATE", [id]);
    if (Object.hasOwn(patch, "goods")) {
      if (Array.isArray(req.body.stops)) {
        const goodsError = applyGoods(req.body);
        if (goodsError) { await conn.rollback(); return res.status(400).json(goodsError); }
      }
      // Goods already on the truck stay on the job.
      const route = buildJobPoints(existing, savedStops);
      const gone = savedGoods.find(line => route.find(point => point.key === line.load_point)?.status === "completed"
        && !(req.body.goodsLines || []).some(next => Number(next.id) === Number(line.id) && next.load_point === requestPoint(req.body.stops, line.load_point)));
      if (gone) { await conn.rollback(); return res.status(409).json({ field: "goods", message: `"${gone.description}" is already loaded, so it cannot be removed or loaded somewhere else.` }); }
    } else if (savedGoods.length && Array.isArray(patch.stops)) {
      const stopKeys = new Set(patch.stops.map((stop, index) => String(stop.id || savedStops[index]?.id)));
      const used = savedGoods.find(line => [line.load_point, line.unload_point].some(key => /^\d+$/.test(key) && !stopKeys.has(key)));
      if (used) { await conn.rollback(); return res.status(409).json({ message: `"${used.description}" is loaded or unloaded at a stop you removed. Change the goods in Edit Job first.` }); }
      req.body.stops = req.body.stops.map(stop => ({ ...stop, stop_type: stopTypeFromGoods(String(stop.id), stop.stop_type, savedGoods) }));
    }
    if (!Object.hasOwn(patch, "goods") && Array.isArray(req.body.stops)) markWork(req.body, req.body.stops, savedGoods, (stop, index) => String(stop.id || savedStops[index]?.id));
    const pathChanged = ['pickup_address', 'drop_address'].some(key => Object.hasOwn(patch, key) && patch[key] !== existing[key]) ||
      (Array.isArray(patch.stops) && (patch.stops.length !== savedStops.length || patch.stops.some((s, i) => s.address !== savedStops[i]?.address)));
    const scheduleChanged = pathChanged || ['planned_departure', 'loading_done_time', 'calculated_arrival', 'calculated_unload_end']
      .some(key => Object.hasOwn(patch, key) && dateTimeKey(patch[key]) !== dateTimeKey(existing[key]));
    const legCount = 1 + (Array.isArray(req.body.stops) ? req.body.stops.length : 0);
    const legs = readLegs(patch.estimated_legs, legCount) || (pathChanged ? null : readLegs(existing.estimated_legs_json, legCount));
    if (pathChanged && !Object.hasOwn(patch, 'estimated_distance_km')) {
      req.body.estimated_distance_km = null; req.body.estimated_eta_mins = null; req.body.route_id = null;
    }
    if (!Array.isArray(req.body.stops)) { await conn.rollback(); return res.status(400).json({ message: 'Stops must be a list.' }); }
    const inputError = validateJobTiming(req.body);
    if (inputError) { await conn.rollback(); return res.status(400).json(timingBody(inputError)); }
    if (legs) req.body.stops = fillStopTimes(req.body, legs);
    req.body = normalisePlan(req.body);
    const {
      customer_id, client_name, client_phone,
      route_id, pickup_address, drop_address,
      planned_departure, dock_window,
      load_type, load_weight_kg, load_volume_cbm, vehicle_type_requirement, delivery_deadline, load_description,
      freight_amount, priority_level, special_instructions,
      driver_id, vehicle_id, trailer_id, dispatcher_notes,
      loading_done_time, loading_duration_mins, unloading_duration_mins,
      estimated_distance_km, estimated_eta_mins,
      calculated_arrival, calculated_unload_end, total_job_duration_mins,
      reference, load_id,
      stops = []
    } = req.body;

    const timingError = validateJobTiming(req.body);
    if (timingError) {
      await conn.rollback();
      return res.status(400).json(timingBody(timingError));
    }

    let resolvedClientName = client_name || null;
    // A typed client name is linked to its customer account (created if new), so invoices can use the
    // customer's billing address and VAT number and the Customers page counts the job.
    const linkedCustomerId = customer_id || await matchCustomerByName(conn, client_name, { phone: req.body.client_phone });
    if (customer_id && !resolvedClientName) {
      const [[customer]] = await conn.query(`SELECT company_name FROM customers WHERE id = ?`, [customer_id]);
      resolvedClientName = customer?.company_name || null;
    }

    if (!customer_id && !resolvedClientName) {
      await conn.rollback();
      return res.status(400).json({ field: "client_name", message: "Select a customer or enter a client name." });
    }
    const [goodsCustomers] = await conn.query("SELECT customer_id FROM job_goods WHERE trip_id=?", [id]);
    const accountBlock = await customerBlock(conn, linkedCustomerId, req.body.goods, [existing.customer_id, ...goodsCustomers.map(row => row.customer_id)]);
    if (accountBlock) {
      await conn.rollback();
      return res.status(accountBlock.status).json(accountBlock.body);
    }

    // Forward planning: a driver / truck / trailer may hold several jobs as long as the times do not overlap.
    const scheduleClash = await checkScheduleClashes(conn, { driver: driver_id, vehicle: vehicle_id, trailer: trailer_id },
      { planned_departure, calculated_unload_end, total_job_duration_mins, stops, from_now: jobHasStarted(existing) }, id);
    if (scheduleClash) {
      await conn.rollback();
      return res.status(scheduleClash.status).json(scheduleClash.body);
    }
    // Only a newly chosen truck / trailer is checked, so other edits to an existing job still save.
    const complianceBlock = await checkAssetsDispatchable(conn, req, {
      vehicleId: vehicle_id && String(vehicle_id) !== String(existing.vehicle_id || "") ? vehicle_id : null,
      trailerId: trailer_id && String(trailer_id) !== String(existing.trailer_id || "") ? trailer_id : null,
      driverId: driver_id && String(driver_id) !== String(existing.driver_id || "") ? driver_id : null,
      jobId: existing.id
    });
    if (complianceBlock) {
      await conn.rollback();
      return res.status(complianceBlock.status).json(complianceBlock.body);
    }
    // Only when the truck or trailer changes, so other edits to an older job still save.
    if (String(vehicle_id || "") !== String(existing.vehicle_id || "") || String(trailer_id || "") !== String(existing.trailer_id || "")) {
      const trailerBlock = await trailerNeededBlock(conn, vehicle_id, trailer_id);
      if (trailerBlock) {
        await conn.rollback();
        return res.status(trailerBlock.status).json(trailerBlock.body);
      }
    }

    // With no collection departure time the truck leaves once loading is done.
    const routeStartTime = loading_done_time
      || (planned_departure ? addWallMinutes(planned_departure, Number(loading_duration_mins ?? DEFAULT_LOADING_MINS)) : null);
    let eta = null;
    if (estimated_eta_mins && routeStartTime) {
      eta = addWallMinutes(routeStartTime, Number(estimated_eta_mins));
    } else if (route_id && routeStartTime) {
      const [[route]] = await conn.query(`SELECT standard_eta_hours FROM routes WHERE id = ?`, [route_id]);
      if (route) eta = addWallMinutes(routeStartTime, Number(route.standard_eta_hours) * 60);
    }

    // Reset old vehicle if changed
    if (existing.vehicle_id && String(existing.vehicle_id) !== String(vehicle_id || "")) {
      await releaseVehicle(conn, existing.vehicle_id, id);
    }
    if (existing.trailer_id && String(existing.trailer_id) !== String(trailer_id || "")) {
      await releaseTrailer(conn, existing.trailer_id, id);
    }
    await bookVehicle(conn, vehicle_id, existing.dispatch_status, id);
    await bookTrailer(conn, trailer_id, existing.dispatch_status, id);

    const valueOrExisting = (key, currentValue, fallback = null) =>
      Object.prototype.hasOwnProperty.call(req.body, key) ? (req.body[key] ?? fallback) : currentValue;

    await conn.query(
      `UPDATE trips SET
         customer_id=?, client_name=?, client_phone=?, route_id=?, vehicle_id=?, trailer_id=?, driver_id=?,
         pickup_address=?, drop_address=?, priority_level=?,
         planned_departure=?, eta=?, eta_updated_at=?, dock_window=?,
         load_type=?, load_weight_kg=?, load_volume_cbm=?, vehicle_type_requirement=?, delivery_deadline=?,
         load_description=?, freight_amount_gbp=?, special_instructions=?, dispatcher_notes=?,
         driver_job_status=IF(? = 1, 'accepted', driver_job_status),
         loading_done_time=?, loading_duration_mins=?, unloading_duration_mins=?, estimated_distance_km=?, estimated_eta_mins=?,
         calculated_arrival=?, calculated_unload_end=?, total_job_duration_mins=?,
         reference=?, load_id=?
       WHERE id=? AND deleted_at IS NULL`,
      [
        linkedCustomerId || null, resolvedClientName, client_phone || null, route_id || null,
        vehicle_id || null, trailer_id || null, driver_id || null,
        pickup_address || null, drop_address || null,
        priority_level || existing.priority_level || "standard",
        planned_departure || null, scheduleChanged ? (calculated_arrival || eta) : (existing.eta_updated_at ? existing.eta : (calculated_arrival || eta)), scheduleChanged ? null : existing.eta_updated_at, dock_window || null,
        valueOrExisting("load_type", "general", "general"),
        valueOrExisting("load_weight_kg", null),
        valueOrExisting("load_volume_cbm", null),
        valueOrExisting("vehicle_type_requirement", null),
        delivery_deadline || null,
        load_description || null,
        optionalNonNegativeNumber(freight_amount),
        valueOrExisting("special_instructions", null),
        valueOrExisting("dispatcher_notes", null),
        String(existing.driver_id || "") !== String(driver_id || "") && driver_id ? 1 : 0,
        loading_done_time || null,
        loading_duration_mins != null ? Number(loading_duration_mins) : DEFAULT_LOADING_MINS,
        unloading_duration_mins != null ? Number(unloading_duration_mins) : DEFAULT_UNLOADING_MINS,
        estimated_distance_km ? Number(estimated_distance_km) : null,
        estimated_eta_mins ? Number(estimated_eta_mins) : null,
        calculated_arrival || null,
        calculated_unload_end || null,
        optionalNonNegativeNumber(total_job_duration_mins),
        reference || null,
        load_id || null,
        id
      ]
    );

    // Preserve stop identifiers and actual execution history on every edit.
    const oldStops = savedStops;
    const validStops = stops.filter(s => s.address);
    const retainedIds = new Set();
    const stopIds = [];
    for (let i = 0; i < validStops.length; i++) {
      const s = validStops[i];
      const saved = s.id ? savedStops.find(old => Number(old.id) === Number(s.id)) : savedStops[i];
      if (s.id && !saved) { await conn.rollback(); return res.status(409).json({ message: 'A stop changed. Reload the job before saving.' }); }
      if (saved) {
        retainedIds.add(saved.id);
        stopIds.push(saved.id);
        await conn.query(`UPDATE job_stops SET stop_order=?, stop_type=?, address=?, contact_name=?, contact_phone=?, planned_arrival=?, planned_departure=?, notes=? WHERE id=? AND trip_id=?`,
          [i + 1, s.stop_type || 'delivery', s.address, s.contact_name || null, s.contact_phone || null, s.planned_arrival || null, s.planned_departure || null, s.notes || null, saved.id, id]);
      } else {
        const [added] = await conn.query(
          `INSERT INTO job_stops (trip_id, stop_order, stop_type, address, contact_name, contact_phone, planned_arrival, planned_departure, notes)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [id, i + 1, s.stop_type || "delivery", s.address, s.contact_name || null, s.contact_phone || null, s.planned_arrival || null, s.planned_departure || null, s.notes || null]
        );
        stopIds.push(added.insertId);
      }
    }

    for (const removed of savedStops.filter(s => !retainedIds.has(s.id))) {
      if (removed.status !== 'pending' || removed.actual_arrival || removed.actual_departure) {
        await conn.rollback(); return res.status(409).json({ message: 'A progressed stop cannot be removed; its actual history must be preserved.' });
      }
      await conn.query(`DELETE FROM job_stops WHERE id=? AND trip_id=?`, [removed.id, id]);
    }

    if (req.body.goodsLines) {
      await saveGoods(conn, id, req.body.goodsLines, stopIds, { jobClient: resolvedClientName });
      await conn.query("UPDATE trips SET primary_drop_type=? WHERE id=?", [req.body.primary_drop_type, id]);
    }
    await conn.query("UPDATE trips SET estimated_legs_json=? WHERE id=?", [legs ? JSON.stringify(legs) : null, id]);

    // Notify driver if stops changed and driver is assigned
    const stopsChanged = oldStops.length !== validStops.length || validStops.some((s, i) => {
      const old = oldStops[i];
      return !old || old.address !== s.address || (old.stop_type || "delivery") !== (s.stop_type || "delivery");
    });
    if (driver_id && stopsChanged && validStops.length > 0) {
      const [[jobRow]] = await conn.query(
        `SELECT t.trip_code, d.full_name as driver_name
         FROM trips t LEFT JOIN drivers d ON d.id = t.driver_id
         WHERE t.id = ?`, [id]
      );
      const body = `Route update for ${jobRow?.trip_code || "your job"}: ${validStops.length} stop(s) have been set on your route. Please check your updated route details.`;
      const [msgResult] = await conn.query(
        `INSERT INTO driver_messages (driver_id, sender_role, sender_name, body, trip_id) VALUES (?, 'dispatch', 'Dispatch', ?, ?)`,
        [driver_id, body, id]
      );
      const [[createdMsg]] = await conn.query(`SELECT * FROM driver_messages WHERE id = ?`, [msgResult.insertId]);
      emitDriverChatMessage({
        id: createdMsg.id,
        driverId: Number(driver_id),
        driverName: jobRow?.driver_name || "Driver",
        senderRole: "dispatch",
        senderName: "Dispatch",
        body: createdMsg.body,
        tripId: Number(id),
        isRead: false,
        at: fmtDateTime(createdMsg.sent_at),
        sentAt: createdMsg.sent_at ? new Date(createdMsg.sent_at).toISOString() : null
      });
    }

    const chargesError = await savePlannedCharges(conn, id, req.body);
    if (chargesError) {
      await conn.rollback();
      return res.status(400).json({ message: chargesError });
    }
    await conn.commit();
    // Addresses or stops changed without a fresh estimate from the form: work it out from the postcodes.
    if (pathChanged && !Object.hasOwn(patch, 'estimated_distance_km')) await refreshJobRouteEstimate(db, id);
    await logActivity(req, {
      module: "jobs",
      action: "update",
      entityType: "job",
      entityId: id,
      details: { customer_id, client_name: resolvedClientName, client_phone, vehicle_id, trailer_id, driver_id }
    });
    emitJobUpdate({ jobId: Number(id), source: 'admin-edit', driverId: driver_id, previousDriverId: existing.driver_id });
    res.json({ message: "Job updated." });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ message: "Job update error", error: err.message });
  } finally {
    conn.release();
  }
};

// PATCH /api/jobs/:id/status
exports.updateJobStatus = async (req, res) => {
  try {
    await ensureDriverOpsSchema();
    await ensureSoftDeleteSchema();

    const { id } = req.params;
    const { status, reason, actual_departure, actual_arrival } = req.body;

    const validStatuses = ["planned", "loading", "active", "blocked", "completed", "failed", "cancelled"];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ message: "Invalid status value." });
    }

    const [[job]] = await db.query(`SELECT * FROM trips WHERE id = ? AND deleted_at IS NULL`, [id]);
    if (!job) return res.status(404).json({ message: "Job not found." });
    if (job.dispatch_status === 'completed' && status !== 'completed') return res.status(409).json({ message: 'Completed jobs cannot be reopened because delivery history is final.' });
    if (['blocked','failed','cancelled'].includes(job.dispatch_status) && status === 'planned' && (job.actual_departure || job.actual_arrival)) {
      return res.status(409).json({ message: 'This attempt has actual progress. Create a follow-up job instead of reopening it.' });
    }

    // A job on the road has left the collection: it can be finished, blocked, failed or cancelled, not un-started.
    if (job.dispatch_status === 'active' && ['planned','loading'].includes(status)) {
      return res.status(409).json({ message: `This job is already on the road, so it cannot go back to ${status}. Block it with a reason, or change the driver or truck from Quick Dispatch.` });
    }
    const reopened = ['blocked','failed','cancelled'].includes(job.dispatch_status) && ['planned','loading','active'].includes(status);
    // Only a blocked job that was on the road can carry on straight away.
    if (reopened && status !== 'planned' && !(job.dispatch_status === 'blocked' && status === 'active' && job.actual_departure)) {
      return res.status(409).json({ message: `This job is ${job.dispatch_status}. Set it back to Planned first, then start it.` });
    }

    const cleanReason = String(reason || "").trim();
    if (['blocked', 'failed', 'cancelled'].includes(status) && status !== job.dispatch_status && !cleanReason) {
      return res.status(400).json({ message: `Enter a reason before marking the job ${status}.` });
    }

    const updates = { dispatch_status: status };
    // Admin status changes do not invent operational timestamps. Actual times
    // come from driver actions, or may be supplied explicitly as UK time.
    if (actual_departure) {
      if (!isDateTimeKey(actual_departure)) return res.status(400).json({ message: "Actual departure must contain a valid UK date and time." });
      if (wallMinutesBetween(ukNowDateTimeKey(), actual_departure) > 2) return res.status(400).json({ field: "actual_departure", message: "Actual departure is in the future. Enter when the truck really left." });
      updates.actual_departure = dateTimeKey(actual_departure);
    }
    if (actual_arrival) {
      if (!isDateTimeKey(actual_arrival)) return res.status(400).json({ message: "Actual arrival must contain a valid UK date and time." });
      if (wallMinutesBetween(ukNowDateTimeKey(), actual_arrival) > 2) return res.status(400).json({ field: "actual_arrival", message: "Actual arrival is in the future. Enter when the truck really arrived." });
      const departure = actual_departure || job.actual_departure;
      if (departure && wallMinutesBetween(departure, actual_arrival) < 0) {
        return res.status(400).json({ message: "Actual arrival cannot be before actual departure." });
      }
      updates.actual_arrival = dateTimeKey(actual_arrival);
    }
    const effectiveDeparture = updates.actual_departure || job.actual_departure;
    const effectiveArrival = updates.actual_arrival || job.actual_arrival;
    if (['loading','active'].includes(status) && !job.vehicle_id) return res.status(409).json({ message: 'Assign a truck before the job starts loading or moving.' });
    if (status === 'active' && !effectiveDeparture) return res.status(409).json({ message: 'Actual collection departure is required before marking a job in transit.' });
    // A document can expire after assignment: check truck, trailer and driver again when the job starts.
    if (['loading','active'].includes(status) && !['loading','active'].includes(job.dispatch_status)) {
      const startBlock = await checkJobStartable(db, req, job.id);
      if (startBlock) return res.status(startBlock.status).json(startBlock.body);
      // With forward planning the truck / driver may hold later jobs; they cannot run two at once.
      const busyNow = await checkNotBusyNow(db, job, job.id);
      if (busyNow) return res.status(busyNow.status).json(busyNow.body);
    }
    if (status === 'completed' && (!job.driver_id || !job.vehicle_id)) return res.status(409).json({ message: 'Assign a driver and a truck before completing the job.' });
    if (status === 'completed' && (!effectiveDeparture || !effectiveArrival)) return res.status(409).json({ message: 'Actual departure and delivery arrival are required before completion.' });
    if (status === 'completed' && !['uploaded','verified'].includes(job.pod_status)) return res.status(409).json({ message: 'POD must be uploaded before completing the job.' });
    // Physically impossible actual times (faster than the 56 mph HGV limiter on average) are refused.
    if (status === 'completed' && effectiveDeparture && effectiveArrival) {
      const [[route]] = await db.query(
        `SELECT COALESCE(t.estimated_distance_km, r.distance_km) AS distance_km
         FROM trips t LEFT JOIN routes r ON r.id = t.route_id WHERE t.id = ?`,
        [id]
      );
      const mins = wallMinutesBetween(effectiveDeparture, effectiveArrival);
      // The recorded arrival is at the last delivery, so the drive back to the yard is not part of these miles.
      const [routeStops] = await db.query("SELECT id, address, stop_type FROM job_stops WHERE trip_id=? ORDER BY stop_order", [id]);
      const legCount = 1 + routeStops.length;
      let km = route?.distance_km != null ? Number(route.distance_km) : null;
      if (km != null && describeRoute(job, routeStops).pop().kind === "return") {
        const back = readLegs(job.estimated_legs_json, legCount)?.pop()?.km;
        km = back != null ? km - back : km * (legCount - 1) / legCount;
      }
      const miles = km != null ? km * 0.621371 : null;
      if (miles && mins != null && mins > 0 && miles / (mins / 60) > HGV_MAX_AVG_MPH) {
        return res.status(409).json({
          code: "ACTUAL_TIMES_IMPOSSIBLE",
          message: `Actual times give ${Math.round(miles / (mins / 60))} mph average over ${Math.round(miles)} miles (${mins} min). An HGV cannot average more than ${HGV_MAX_AVG_MPH} mph — correct the actual departure / arrival before completing.`
        });
      }
    }
    // Its driver, truck or trailer may have been booked on another job since: those are taken off, never double-booked.
    const takenOff = [];
    if (reopened) {
      for (const [kind, column] of [["driver", "driver_id"], ["vehicle", "vehicle_id"], ["trailer", "trailer_id"]]) {
        const clash = await checkScheduleClashes(db, { [kind]: job[column] }, { ...job, stops: undefined, from_now: status === "active" }, id);
        if (!clash) continue;
        if (status !== "planned") return res.status(clash.status).json(clash.body);
        updates[column] = null;
        takenOff.push(`${{ driver: "driver", vehicle: "truck", trailer: "trailer" }[kind]} (now on job ${clash.body.clash.jobCode})`);
      }
    }
    if (status === 'planned' && ['blocked','failed','cancelled'].includes(job.dispatch_status)) {
      updates.cancellation_reason = null;
      updates.pickup_arrived_at = null;   // it belongs to the attempt that was stopped
      updates.delay_reason = null;
      updates.driver_job_status = !job.driver_id || Object.hasOwn(updates, "driver_id") ? null : job.driver_job_status === 'offered' ? 'offered' : 'accepted';
    }
    if (["blocked", "failed", "cancelled"].includes(status) && cleanReason) updates.cancellation_reason = cleanReason;
    if (req.body.delay_reason)  updates.delay_reason = req.body.delay_reason;

    const fields = Object.keys(updates).map(k => `${k}=?`).join(", ");
    await db.query(`UPDATE trips SET ${fields} WHERE id=? AND deleted_at IS NULL`, [...Object.values(updates), id]);
    if (status === 'completed') {
      await ensureJobCostSchema();
      await snapshotCostSettings(db, id);
    }

    // Update vehicle status accordingly
    const terminalStatuses = ["completed", "blocked", "failed", "cancelled"];
    if (Object.hasOwn(updates, "vehicle_id")) job.vehicle_id = null;
    if (Object.hasOwn(updates, "trailer_id")) job.trailer_id = null;
    if (job.vehicle_id) {
      const vStatus = status === "active" ? "in_transit" : terminalStatuses.includes(status) ? "available" : "planned";
      await setVehicleStatus(db, job.vehicle_id, vStatus, id);
    }
    if (job.trailer_id) {
      await setTrailerStatus(db, job.trailer_id, trailerStatusForJob(status), id);
    }

    await logActivity(req, {
      module: "jobs",
      action: "status_update",
      entityType: "job",
      entityId: id,
      reason: cleanReason || undefined,
      details: { status, from: job.dispatch_status, via: req.statusSource || "jobs" }
    });

    emitJobUpdate({ jobId: Number(id), source: req.statusSource === "dispatch" ? "dispatch-status" : "admin-status", status });

    res.json({
      message: takenOff.length ? `Job is back to Planned. Assign again: ${takenOff.join(", ")}.` : "Job status updated.",
      status, takenOff
    });
  } catch (err) {
    res.status(500).json({ message: "Status update error", error: err.message });
  }
};

// DELETE /api/jobs/:id  (cancel — sets cancelled + reason; the job stays, unlike Delete)
exports.cancelJob = async (req, res) => {
  try {
    await ensureDriverOpsSchema();
    await ensureSoftDeleteSchema();

    const { id } = req.params;
    const reasonCheck = requireDeleteReason(req);
    if (!reasonCheck.ok) return res.status(400).json({ message: reasonCheck.message });

    const [[job]] = await db.query(`SELECT id, trip_code, vehicle_id, trailer_id, dispatch_status FROM trips WHERE id = ? AND deleted_at IS NULL`, [id]);
    if (!job) return res.status(404).json({ message: "Job not found." });
    if (job.dispatch_status === "completed") return res.status(409).json({ message: "A delivered job cannot be cancelled." });
    if (job.dispatch_status === "cancelled") return res.status(409).json({ message: "This job is already cancelled." });

    await db.query(
      `UPDATE trips SET dispatch_status='cancelled', cancellation_reason=? WHERE id=? AND deleted_at IS NULL`,
      [reasonCheck.reason, id]
    );
    if (job.vehicle_id) {
      await releaseVehicle(db, job.vehicle_id, id);
    }
    if (job.trailer_id) {
      await releaseTrailer(db, job.trailer_id, id);
    }

    await logActivity(req, {
      module: "jobs",
      // A status change, not a delete: it must not show as "deleted job" or offer Restore.
      action: "status_update",
      entityType: "job",
      entityId: id,
      entityLabel: job.trip_code,
      reason: reasonCheck.reason,
      reasonCategory: reasonCheck.reasonCategory,
      details: { status: "cancelled", from: job.dispatch_status, via: "cancel", vehicle_id: job.vehicle_id, trailer_id: job.trailer_id }
    });

    emitJobUpdate({ jobId: Number(id), source: "admin-cancel", status: "cancelled" });

    res.json({ message: "Job cancelled." });
  } catch (err) {
    res.status(500).json({ message: "Cancel error", error: err.message });
  }
};

// Everything linked to a job, grouped by what deleting the job does to it. Used both to show the admin a
// preview and to perform the delete, so the two can never disagree.
//   delete   → soft-deleted together with the job (invoices)
//   resolve  → closed with a "job deleted" note (open control-room alerts)
//   hidden   → stays attached to the soft-deleted job, so it disappears with it and comes back on restore
//   kept     → left untouched on purpose (real driver spend, vehicle safety / DVSA records)
async function countRows(conn, sql, params) {
  try {
    const [[row]] = await conn.query(sql, params);
    return Number(row?.n || 0);
  } catch (error) {
    if (error.code === "ER_NO_SUCH_TABLE") return 0;
    throw error;
  }
}

async function collectJobDeleteImpact(conn, id) {
  const [[job]] = await conn.query(
    `SELECT id, trip_code, client_name, dispatch_status, driver_id, vehicle_id, trailer_id FROM trips WHERE id = ? AND deleted_at IS NULL`,
    [id]
  );
  if (!job) return null;

  const [invoices] = await conn.query(
    `SELECT i.id, i.invoice_no, i.amount_gbp, i.payment_status,
            (SELECT COALESCE(SUM(p.amount_gbp), 0) FROM invoice_payments p WHERE p.invoice_id = i.id) AS paid_gbp
     FROM invoices i WHERE i.trip_id = ? AND i.deleted_at IS NULL ORDER BY i.id`,
    [id]
  );
  const [alerts] = await conn.query(
    `SELECT id, alert_code, title FROM control_room_alerts WHERE trip_id = ? AND alert_status IN ('open','watch') ORDER BY id`,
    [id]
  );
  const [[expenses]] = await conn.query(`SELECT COUNT(*) AS n, COALESCE(SUM(amount_gbp), 0) AS total FROM driver_expenses WHERE trip_id = ?`, [id]);

  const hidden = [
    ["Stops", await countRows(conn, `SELECT COUNT(*) AS n FROM job_stops WHERE trip_id = ?`, [id])],
    ["Drop PODs", await countRows(conn, `SELECT COUNT(*) AS n FROM job_drop_outcomes WHERE trip_id = ?`, [id])],
    ["Job notes", await countRows(conn, `SELECT COUNT(*) AS n FROM job_notes WHERE job_id = ?`, [id])],
    ["Driver messages", await countRows(conn, `SELECT COUNT(*) AS n FROM driver_messages WHERE trip_id = ?`, [id])],
    ["Driver status history", await countRows(conn, `SELECT COUNT(*) AS n FROM driver_job_status_events WHERE trip_id = ?`, [id])],
    ["GPS arrival / departure events", await countRows(conn, `SELECT COUNT(*) AS n FROM job_geofence_events WHERE trip_id = ?`, [id])]
  ].filter(([, n]) => n > 0).map(([label, count]) => ({ label, count }));

  const safety = [
    ["Defect reports", await countRows(conn, `SELECT COUNT(*) AS n FROM defect_reports WHERE trip_id = ?`, [id])],
    ["Walkaround checks", await countRows(conn, `SELECT COUNT(*) AS n FROM driver_walkarounds WHERE trip_id = ?`, [id])],
    ["Odometer logs", await countRows(conn, `SELECT COUNT(*) AS n FROM driver_odometer_logs WHERE trip_id = ?`, [id])]
  ].filter(([, n]) => n > 0).map(([label, count]) => ({ label, count }));

  const kept = [
    ...(Number(expenses.n) ? [{ label: "Driver expenses", count: Number(expenses.n), amount: Number(expenses.total), note: "Real driver spend; stays in Finance." }] : []),
    ...safety.map(item => ({ ...item, note: "Vehicle safety record; kept for DVSA." }))
  ];

  return {
    job,
    blocker: ["loading", "active"].includes(job.dispatch_status)
      ? "This job is loading or on the road. Block or finish it before deleting."
      : job.dispatch_status === "completed"
        ? "Completed jobs are kept as delivery and tax records and cannot be deleted."
        : invoices.some(inv => Number(inv.paid_gbp) > 0)
          ? "This job is on an invoice with money received, so it cannot be deleted. Remove the payment first if it was wrong."
          : null,
    invoices: invoices.map(inv => ({
      id: inv.id,
      invoiceNo: inv.invoice_no,
      amount: Number(inv.amount_gbp || 0),
      paid: Number(inv.paid_gbp || 0),
      status: inv.payment_status
    })),
    alerts: alerts.map(alert => ({ id: alert.id, code: alert.alert_code, title: alert.title })),
    hidden,
    kept
  };
}

// GET /api/jobs/:id/delete-preview
exports.getJobDeletePreview = async (req, res) => {
  try {
    await ensureSoftDeleteSchema();
    const impact = await collectJobDeleteImpact(db, req.params.id);
    if (!impact) return res.status(404).json({ message: "Job not found." });
    const { job, ...rest } = impact;
    res.json({ code: job.trip_code, status: job.dispatch_status, ...rest });
  } catch (err) {
    res.status(500).json({ message: "Delete preview error", error: err.message });
  }
};

// POST /api/jobs/:id/delete — soft delete with a logged reason, together with the job's invoices and open
// alerts. The rows stay in the database (deleted_at) so they can be recovered. `includeRelated: true` is
// required whenever invoices are attached, so nothing financial is removed without the admin seeing it.
// "Copy last job" on the job form: this client's newest job, a cancelled one only when there is nothing else.
exports.lastJobOfClient = async (req, res) => {
  try {
    await ensureSoftDeleteSchema();
    const customerId = Number(req.query.customer_id) || null;
    const name = String(req.query.client_name || "").trim();
    if (!customerId && !name) return res.status(400).json({ message: "Choose the client first." });
    const [[job]] = await db.query(
      `SELECT id, trip_code FROM trips
       WHERE deleted_at IS NULL AND ${customerId ? "customer_id = ?" : "client_name = ?"}
       ORDER BY dispatch_status = 'cancelled', id DESC LIMIT 1`,
      [customerId || name]
    );
    return res.json({ id: job?.id || null, code: job?.trip_code || null });
  } catch (error) {
    console.error("[Jobs] Last job lookup failed:", error.message);
    return res.status(500).json({ message: "The last job could not be loaded." });
  }
};

exports.deleteJob = async (req, res) => {
  const conn = await db.getConnection();
  try {
    await ensureSoftDeleteSchema();

    const { id } = req.params;
    const reasonCheck = requireDeleteReason(req);
    if (!reasonCheck.ok) return res.status(400).json({ message: reasonCheck.message });

    await conn.beginTransaction();
    const [[locked]] = await conn.query(`SELECT id FROM trips WHERE id = ? AND deleted_at IS NULL FOR UPDATE`, [id]);
    const impact = locked ? await collectJobDeleteImpact(conn, id) : null;
    if (!impact) {
      await conn.rollback();
      return res.status(404).json({ message: "Job not found." });
    }
    const { job, invoices, alerts } = impact;
    if (impact.blocker) {
      await conn.rollback();
      return res.status(409).json({ message: impact.blocker });
    }
    if (invoices.length && req.body?.includeRelated !== true) {
      await conn.rollback();
      return res.status(409).json({
        message: `Job is billed on invoice ${invoices.map(inv => inv.invoiceNo).join(", ")}. Confirm deleting the invoice with the job.`,
        code: "RELATED_RECORDS"
      });
    }

    const actor = await getActor(req);
    const now = ukNowDateTimeKey();
    const reason = `${reasonCheck.reason} (deleted with job ${job.trip_code})`;
    if (invoices.length) {
      await conn.query(
        `UPDATE invoices SET deleted_at=?, deleted_by=?, delete_reason=? WHERE id IN (?) AND deleted_at IS NULL`,
        [now, actor?.id || null, reason, invoices.map(inv => inv.id)]
      );
    }
    if (alerts.length) {
      await conn.query(
        `UPDATE control_room_alerts SET alert_status='resolved', resolved_at=?, updated_at=?, resolution_note=? WHERE id IN (?)`,
        [now, now, `Job ${job.trip_code} deleted: ${reasonCheck.reason}`, alerts.map(alert => alert.id)]
      );
    }
    await conn.query(
      "UPDATE trips SET deleted_at=?, deleted_by=?, delete_reason=? WHERE id = ? AND deleted_at IS NULL",
      [now, actor?.id || null, reasonCheck.reason, id]
    );
    // Only a still-planned job is holding its truck and trailer; finished or blocked jobs already released them,
    // and those assets may now be on another job.
    if (job.dispatch_status === "planned") {
      if (job.vehicle_id) await releaseVehicle(conn, job.vehicle_id, id);
      if (job.trailer_id) await releaseTrailer(conn, job.trailer_id, id);
    }
    await conn.commit();

    await logActivity(req, {
      module: "jobs",
      action: "delete",
      entityType: "job",
      entityId: id,
      entityLabel: job.trip_code,
      reason: reasonCheck.reason,
      reasonCategory: reasonCheck.reasonCategory,
      details: {
        status: job.dispatch_status, client_name: job.client_name, driver_id: job.driver_id, vehicle_id: job.vehicle_id, trailer_id: job.trailer_id,
        invoices_deleted: invoices.map(inv => inv.invoiceNo), alerts_resolved: alerts.map(alert => alert.code)
      }
    });
    for (const inv of invoices) {
      await logActivity(req, {
        module: "billing",
        action: "delete",
        entityType: "invoice",
        entityId: inv.id,
        entityLabel: inv.invoiceNo,
        reason,
        reasonCategory: reasonCheck.reasonCategory,
        details: { amount_gbp: inv.amount, payment_status: inv.status, deleted_with_job: job.trip_code }
      });
    }

    emitJobUpdate({ jobId: Number(id), source: "admin-delete", deleted: true, previousDriverId: job.driver_id });
    const extras = [
      invoices.length ? `${invoices.length} invoice${invoices.length > 1 ? "s" : ""} deleted` : "",
      alerts.length ? `${alerts.length} alert${alerts.length > 1 ? "s" : ""} resolved` : ""
    ].filter(Boolean).join(", ");
    res.json({ message: `Job ${job.trip_code} deleted${extras ? `; ${extras}` : ""}.` });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ message: "Job delete error", error: err.message });
  } finally {
    conn.release();
  }
};

// POST /api/jobs/:id/stops  — append a stop, recalc ETA, notify driver
exports.addJobStop = async (req, res) => {
  try {
    await ensureDriverOpsSchema();
    const { id } = req.params;
    const { address, stop_type, contact_name, contact_phone, planned_arrival, planned_departure, notes } = req.body;

    if (!address?.trim()) return res.status(400).json({ message: "Stop address is required." });
    if (planned_arrival && !isDateTimeKey(planned_arrival)) return res.status(400).json({ message: "Stop arrival must contain a valid UK date and time." });
    if (planned_departure && !isDateTimeKey(planned_departure)) return res.status(400).json({ message: "Stop departure must contain a valid UK date and time." });
    if (planned_arrival && planned_departure && wallMinutesBetween(planned_arrival, planned_departure) < 0) {
      return res.status(400).json({ message: "Stop departure cannot be before its arrival." });
    }

    const [[job]] = await db.query(
      `SELECT t.id, t.trip_code, t.driver_id, t.route_id, t.planned_departure, t.loading_done_time,
              t.estimated_eta_mins, t.dispatch_status,
              d.full_name as driver_name, r.standard_eta_hours
       FROM trips t
       LEFT JOIN drivers d ON d.id = t.driver_id
       LEFT JOIN routes r ON r.id = t.route_id
       WHERE t.id = ? AND t.deleted_at IS NULL`,
      [id]
    );
    if (!job) return res.status(404).json({ message: "Job not found." });
    if (!["planned", "loading", "active"].includes(job.dispatch_status)) return res.status(409).json({ message: `This job is ${job.dispatch_status}, so a stop cannot be added.` });

    const [[fullJob]] = await db.query(`SELECT planned_departure, loading_done_time, calculated_arrival, calculated_unload_end FROM trips WHERE id=?`, [id]);
    const [allStops] = await db.query(`SELECT * FROM job_stops WHERE trip_id=? ORDER BY stop_order ASC`, [id]);
    // A new stop goes before the way back to the yard, whose times then move with it.
    const [[tripRow]] = await db.query(`SELECT pickup_address, drop_address, primary_drop_type FROM trips WHERE id=?`, [id]);
    const lastPoint = describeRoute(tripRow, allStops).pop();
    const yard = stop_type !== "return" && lastPoint.kind === "return" ? lastPoint.stop : null;
    if (yard && yard.status !== "pending") return res.status(409).json({ message: "The driver is already back at the yard, so a stop cannot be added." });
    const existingStops = allStops.filter(stop => stop !== yard);
    const scheduleError = validateSchedule({
      ...fullJob,
      stops: [...existingStops, { planned_arrival, planned_departure }].map(stop => ({
        planned_arrival: stop.planned_arrival ? dateTimeKey(stop.planned_arrival) : null,
        planned_departure: stop.planned_departure ? dateTimeKey(stop.planned_departure) : null
      }))
    });
    if (scheduleError) return res.status(400).json({ message: scheduleError });

    const [[{ maxOrder }]] = await db.query(
      `SELECT COALESCE(MAX(stop_order), 0) as maxOrder FROM job_stops WHERE trip_id = ?`,
      [id]
    );

    await db.query(
      `INSERT INTO job_stops (trip_id, stop_order, stop_type, address, contact_name, contact_phone, planned_arrival, planned_departure, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, maxOrder + 1, stop_type || "delivery", address.trim(), contact_name || null, contact_phone || null, planned_arrival || null, planned_departure || null, notes || null]
    );

    if (yard) await db.query("UPDATE job_stops SET stop_order=?, stop_type='return' WHERE id=?", [maxOrder + 2, yard.id]);

    // Route changed: work the road distance, drive time and total job time out again from the postcodes,
    // so the job keeps a cost estimate. (Cleared only if the new route cannot be estimated.)
    await refreshJobRouteEstimate(db, id, { push: Boolean(yard) });

    // Notify driver via chat + socket
    if (job.driver_id) {
      const typeLabel = { pickup: "a pickup", delivery: "a delivery", waypoint: "a waypoint" }[stop_type] || "a";
      const body = `Route update for ${job.trip_code}: ${typeLabel} stop has been added at "${address.trim()}". Please check your updated route.`;
      const [msgResult] = await db.query(
        `INSERT INTO driver_messages (driver_id, sender_role, sender_name, body, trip_id) VALUES (?, 'dispatch', 'Dispatch', ?, ?)`,
        [job.driver_id, body, id]
      );
      const [[createdMsg]] = await db.query(`SELECT * FROM driver_messages WHERE id = ?`, [msgResult.insertId]);
      emitDriverChatMessage({
        id: createdMsg.id,
        driverId: Number(job.driver_id),
        driverName: job.driver_name || "Driver",
        senderRole: "dispatch",
        senderName: "Dispatch",
        body: createdMsg.body,
        tripId: Number(id),
        isRead: false,
        at: fmtDateTime(createdMsg.sent_at),
        sentAt: createdMsg.sent_at ? new Date(createdMsg.sent_at).toISOString() : null
      });
    }

    emitJobUpdate({ jobId: Number(id), source: "admin-add-stop" });
    res.status(201).json({ message: "Stop added." });
  } catch (err) {
    res.status(500).json({ message: "Add stop error", error: err.message });
  }
};

// DELETE /api/jobs/:id/stops/:stopId  — remove stop, reorder, recalc ETA, notify driver
exports.deleteJobStop = async (req, res) => {
  try {
    await ensureDriverOpsSchema();
    const { id, stopId } = req.params;

    const [[stop]] = await db.query(`SELECT * FROM job_stops WHERE id = ? AND trip_id = ?`, [stopId, id]);
    if (!stop) return res.status(404).json({ message: "Stop not found." });
    if (stop.status !== 'pending' || stop.actual_arrival || stop.actual_departure) return res.status(409).json({ message: 'A progressed stop cannot be deleted.' });

    const [[job]] = await db.query(
      `SELECT t.id, t.trip_code, t.driver_id, t.route_id, t.planned_departure, t.loading_done_time,
              t.estimated_eta_mins, t.dispatch_status,
              d.full_name as driver_name, r.standard_eta_hours
       FROM trips t
       LEFT JOIN drivers d ON d.id = t.driver_id
       LEFT JOIN routes r ON r.id = t.route_id
       WHERE t.id = ? AND t.deleted_at IS NULL`,
      [id]
    );
    if (!job) return res.status(404).json({ message: "Job not found." });
    if (!["planned", "loading", "active"].includes(job.dispatch_status)) return res.status(409).json({ message: `This job is ${job.dispatch_status}, so its stops cannot be changed.` });
    const [[used]] = await db.query("SELECT description FROM job_goods WHERE trip_id=? AND (load_point=? OR unload_point=?) LIMIT 1", [id, String(stopId), String(stopId)]);
    if (used) return res.status(409).json({ message: `"${used.description}" is loaded or unloaded at this stop. Change the goods in Edit Job first.` });

    await db.query(`DELETE FROM job_stops WHERE id = ?`, [stopId]);

    // Reorder remaining stops
    const [remaining] = await db.query(
      `SELECT id FROM job_stops WHERE trip_id = ? ORDER BY stop_order ASC`, [id]
    );
    for (let i = 0; i < remaining.length; i++) {
      await db.query(`UPDATE job_stops SET stop_order = ? WHERE id = ?`, [i + 1, remaining[i].id]);
    }

    // Route changed: work the road distance, drive time and total job time out again from the postcodes,
    // so the job keeps a cost estimate. (Cleared only if the new route cannot be estimated.)
    await refreshJobRouteEstimate(db, id);

    // Notify driver
    if (job.driver_id) {
      const body = `Route update for ${job.trip_code}: a stop at "${stop.address}" has been removed. Please check your updated route.`;
      const [msgResult] = await db.query(
        `INSERT INTO driver_messages (driver_id, sender_role, sender_name, body, trip_id) VALUES (?, 'dispatch', 'Dispatch', ?, ?)`,
        [job.driver_id, body, id]
      );
      const [[createdMsg]] = await db.query(`SELECT * FROM driver_messages WHERE id = ?`, [msgResult.insertId]);
      emitDriverChatMessage({
        id: createdMsg.id,
        driverId: Number(job.driver_id),
        driverName: job.driver_name || "Driver",
        senderRole: "dispatch",
        senderName: "Dispatch",
        body: createdMsg.body,
        tripId: Number(id),
        isRead: false,
        at: fmtDateTime(createdMsg.sent_at),
        sentAt: createdMsg.sent_at ? new Date(createdMsg.sent_at).toISOString() : null
      });
    }

    emitJobUpdate({ jobId: Number(id), source: "admin-remove-stop" });
    res.json({ message: "Stop removed." });
  } catch (err) {
    res.status(500).json({ message: "Remove stop error", error: err.message });
  }
};

exports.getJobNotes = async (req, res) => {
  try {
    await ensureJobNotesSchema();
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ message: "Valid job id required." });
    const [notes] = await db.query(
      `SELECT id, note_text, author_name, created_at FROM job_notes WHERE job_id=? ORDER BY created_at ASC`,
      [id]
    );
    res.json({ notes: notes.map(note => ({
      ...note,
      createdAtRaw: rawDateTime(note.created_at),
      createdAtLabel: fmtDateTime(note.created_at)
    })) });
  } catch (err) {
    res.status(500).json({ message: "Could not load job notes.", error: err.message });
  }
};

exports.addJobNote = async (req, res) => {
  try {
    await ensureJobNotesSchema();
    const id = Number(req.params.id);
    const noteText = String(req.body.note_text || "").trim();
    const authorName = String(req.body.author_name || "Admin").trim();
    if (!id || !noteText) return res.status(400).json({ message: "Job id and note text are required." });
    const [[job]] = await db.query(`SELECT id, trip_code FROM trips WHERE id=? AND deleted_at IS NULL`, [id]);
    if (!job) return res.status(404).json({ message: "Job not found." });
    const [result] = await db.query(
      `INSERT INTO job_notes (job_id, note_text, author_name, created_at) VALUES (?, ?, ?, ?)`,
      [id, noteText, authorName, ukNowDateTimeKey()]
    );
    await addHistory(db, id, { kind: "note", label: "Office note", changes: [{ what: "Note", to: noteText.slice(0, 1000) }] }, { actorName: req.sessionUser?.name || authorName });
    await logActivity(req, { module: "jobs", action: "note", entityType: "job", entityId: id, entityLabel: job.trip_code, details: { note: noteText } });
    res.status(201).json({ message: "Note added.", id: result.insertId });
  } catch (err) {
    res.status(500).json({ message: "Could not add job note.", error: err.message });
  }
};

// PATCH /api/jobs/:id/replace-vehicle
// Swaps the assigned vehicle on an active job (e.g. after a breakdown), sends the old
// vehicle to maintenance with a defect + repair job, and logs the reason on the job.
exports.replaceJobVehicle = async (req, res) => {
  const conn = await db.getConnection();
  try {
    await ensureDriverOpsSchema();
    await ensureSoftDeleteSchema();
    await ensureJobNotesSchema();
    await new Promise((resolve, reject) => {
      maintenanceController.ensureMaintenanceSchema({}, { status: () => ({ json: (body) => reject(new Error(body?.message || "Maintenance schema sync error")) }) }, resolve);
    });

    const { id } = req.params;
    const newVehicleId = req.body.vehicle_id || req.body.vehicleId || null;
    const reason = String(req.body.reason || "").trim();

    await conn.beginTransaction();

    const [[job]] = await conn.query(
      `SELECT id, trip_code, vehicle_id, trailer_id, driver_id, dispatch_status, driver_job_status, planned_departure, calculated_unload_end, eta, total_job_duration_mins
       FROM trips WHERE id = ? AND deleted_at IS NULL`,
      [id]
    );
    if (!job) {
      await conn.rollback();
      return res.status(404).json({ message: "Job not found." });
    }
    if (!job.vehicle_id) {
      await conn.rollback();
      return res.status(400).json({ message: "This job has no vehicle assigned to replace." });
    }
    if (!job.driver_id) {
      await conn.rollback();
      return res.status(400).json({ message: "This job has no driver assigned — assign a driver before reporting a breakdown." });
    }
    if (["completed", "cancelled", "failed"].includes(job.dispatch_status)) {
      await conn.rollback();
      return res.status(400).json({ message: `Vehicle cannot be replaced on a ${job.dispatch_status} job.` });
    }
    if (!newVehicleId || String(newVehicleId) === String(job.vehicle_id)) {
      await conn.rollback();
      return res.status(400).json({ message: "Select a different vehicle to replace it with." });
    }
    if (!reason) {
      await conn.rollback();
      return res.status(400).json({ message: "Enter a reason for replacing the vehicle." });
    }
    const complianceBlock = await checkAssetsDispatchable(conn, req, { vehicleId: newVehicleId, jobId: job.id });
    if (complianceBlock) {
      await conn.rollback();
      return res.status(complianceBlock.status).json(complianceBlock.body);
    }
    const trailerBlock = await trailerNeededBlock(conn, newVehicleId, job.trailer_id);
    if (trailerBlock) {
      await conn.rollback();
      return res.status(trailerBlock.status).json({ ...trailerBlock.body, message: `${trailerBlock.body.message.replace(" Choose the trailer.", "")} This job has no trailer, so replace it with a rigid truck or add a trailer to the job first.` });
    }

    const [[newVehicle]] = await conn.query(
      `SELECT id, registration_number FROM vehicles WHERE id = ? AND status IN ('available','planned')`,
      [newVehicleId]
    );
    if (!newVehicle) {
      await conn.rollback();
      return res.status(400).json({ message: "Selected truck is not available for assignment." });
    }
    // The replacement truck is needed from now until this job ends; later jobs it already has are fine.
    const scheduleClash = await checkScheduleClashes(conn, { vehicle: newVehicleId }, { ...job, from_now: jobHasStarted(job) }, id);
    if (scheduleClash) {
      await conn.rollback();
      return res.status(scheduleClash.status).json(scheduleClash.body);
    }

    const [[oldVehicle]] = await conn.query(`SELECT registration_number FROM vehicles WHERE id = ?`, [job.vehicle_id]);

    await conn.query(`UPDATE trips SET vehicle_id = ? WHERE id = ? AND deleted_at IS NULL`, [newVehicleId, id]);
    // The replacement takes over this job as it stands: on the road (in transit) or still planned.
    await bookVehicle(conn, newVehicleId, job.dispatch_status, id);
    // Same as a breakdown reported in Maintenance: the old truck is VOR until a return-to-service inspection.
    const vorReason = `Breakdown: ${reason}`.slice(0, 250);
    const vorSince = ukNowDateTimeKey().slice(0, 10);
    await conn.query(
      `UPDATE vehicles SET status='maintenance', vor_reason=?, vor_marked_at=COALESCE(vor_marked_at, ?) WHERE id=?`,
      [vorReason, vorSince, job.vehicle_id]
    );
    await conn.query(
      `INSERT INTO vor_history (asset_type, asset_id, reason, since_date, expected_till_date) VALUES ('vehicle', ?, ?, ?, NULL)`,
      [job.vehicle_id, vorReason, vorSince]
    );

    const reportedBy = req.sessionUser?.name || "Dispatch";
    const [defectResult] = await conn.query(
      `INSERT INTO defect_reports (vehicle_id, driver_id, trip_id, asset_type, defect_type, description, severity, reported_by, status, workflow_status)
       VALUES (?, ?, ?, 'vehicle', 'Breakdown', ?, 'high', ?, 'open', 'booked')`,
      [job.vehicle_id, job.driver_id, id, reason, reportedBy]
    );

    const maintenanceJobNumber = await require("./maintenanceController").nextJobNumber();
    const dueDate = addWallMinutes(ukNowDateTimeKey(), 3 * 24 * 60).slice(0, 10);

    await conn.query(
      `INSERT INTO maintenance_jobs (job_number, asset_type, vehicle_id, defect_id, service_type, due_date, priority, status, notes)
       VALUES (?, 'vehicle', ?, ?, 'Breakdown', ?, 'high', 'booked', ?)`,
      [maintenanceJobNumber, job.vehicle_id, defectResult.insertId, dueDate, reason]
    );

    const noteText = `Vehicle replaced: ${oldVehicle?.registration_number || "previous truck"} -> ${newVehicle.registration_number}. Reason: ${reason}. ${oldVehicle?.registration_number || "Previous truck"} sent to maintenance (Job ${maintenanceJobNumber}).`;
    await conn.query(
      `INSERT INTO job_notes (job_id, note_text, author_name) VALUES (?, ?, ?)`,
      [id, noteText, "Dispatch"]
    );

    const handedOver = jobHasStarted(job)
      ? await recordHandover(conn, { job, after: { ...job, vehicle_id: newVehicleId }, reason: `Breakdown: ${reason}`, meetingPlace: req.body.meeting_place, changedBy: req.sessionUser?.name }) : null;
    const place = handedOver?.meetingPlace ? ` Meet at: ${handedOver.meetingPlace}.` : "";
    const notice = await noteToDriver(conn, { driverId: job.driver_id, tripId: id, body: `Change on ${job.trip_code}: Truck is now ${newVehicle.registration_number}.${place}${handedOver ? " Carry on from the next stop." : ""}` });
    await conn.commit();
    notice.send();

    emitJobUpdate({ jobId: Number(id), source: "vehicle-replacement" });

    res.json({ message: "Vehicle replaced. Old truck sent to maintenance.", maintenanceJobNumber });
  } catch (err) {
    await conn.rollback();
    res.status(500).json({ message: "Could not replace vehicle.", error: err.message });
  } finally {
    conn.release();
  }
};

// Pure rules exposed for regression tests; no route uses this property.
exports.__test = { calcJobEconomics, validateJobTiming, breakMinsFor, hgvMins };
exports.ensureJobCostSchema = ensureJobCostSchema;
exports.refreshJobRouteEstimate = refreshJobRouteEstimate;
