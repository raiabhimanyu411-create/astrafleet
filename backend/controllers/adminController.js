const { chooseArrival, drivenPath, gpsArrival, gpsLabel, nameTruckPlace, within } = require("../utils/gpsRoad");
const { bookingBlock, findCustomerByName } = require("../utils/customerAccounts");
const { firstMissing } = require("../utils/fieldErrors");
const bcrypt = require("bcrypt");
const db = require("../db/connection");
const { addHistory } = require("../utils/jobHistory");
const { getSettingsMap, settingNumber, settingText } = require("./settingsController");
const { bookTrailer, bookVehicle, manualVehicleStatusBlock, releaseTrailer, releaseVehicle, vehicleNeedsTrailer } = require("../utils/assetStatus");
const { JOB_FIELDS, billingByTrip, completedJobs, deliveredOn, jobsToInvoice } = require("../utils/jobBilling");
const { BILLED_JOBS_SQL, MONEY_SQL, billedElsewhere, ensureInvoiceTables, invoiceDateIssue, invoiceStatusLabel, invoiceWarnings, isLocked, lockedChange, moneyOn, series } = require("../utils/invoiceRules");
const { ensureJobGoodsSchema, sameName } = require("../utils/jobGoods");
const { jobHasStarted } = require("../utils/jobHandover");
const { checkScheduleClashes } = require("../utils/scheduleConflicts");
const { addWallMinutes, dateTimeKey, ukNowDateTimeKey, wallMinutesBetween } = require("../utils/jobDateTimes");
const { debtorList } = require("../utils/debtors");
const { fleetCounts } = require("../utils/fleetCounts");
const { JOB_OF_TRUCK_SQL, describeTruck, toMph } = require("../utils/liveTracking");
const { ukDateKey } = require("../utils/maintenanceDates");
const { invoiceStatusWithMoney, payoutIssue, pounds, profitSoFar, yearsFrom } = require("../utils/financeMoney");
const { annotateDispatchBlockers, annotateDriverBlockers, assetBlockers, canOverride, checkAssetsDispatchable, jobComplianceIssues, recordOverride } = require("../utils/dispatchCompliance");
const { ensureEmployeeAuthSchema, employeeModules, parseAccessModules } = require("./authController");
const { isWorkspaceRole, WORKSPACE_ROLES, workspaceRoleList } = require("../utils/workspaceRoles");
const { emitDriverChatMessage, emitDriverLocationUpdate } = require("../realtime");
const { buildChangeSet, ensureActivitySchema, ensureSessionSchema, getActor, logActivity, requireDeleteReason, revokeUserSessions } = require("../utils/auditLogger");

function severityTone(s) {
  return s === "critical" || s === "high" ? "danger" : s === "medium" ? "warning" : "neutral";
}

// Made once: a new formatter per value took seconds on a list of 10,000 invoices.
const DAY_FORMAT = new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "short", year: "numeric" });
const MONEY_FORMAT = new Intl.NumberFormat("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function fmtDate(d) {
  if (!d) return "—";
  return DAY_FORMAT.format(new Date(d));
}

function fmtDateTime(d) {
  if (!d) return "—";
  return new Date(d).toLocaleString("en-GB", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

function isoDateTime(d) {
  return d ? new Date(d).toISOString() : null;
}

function rawDate(d) {
  if (!d) return "";
  const date = new Date(d);
  const offsetMs = date.getTimezoneOffset() * 60000;
  return new Date(date.getTime() - offsetMs).toISOString().slice(0, 10);
}

function rawDateTime(d) {
  if (!d) return "";
  const date = new Date(d);
  const offsetMs = date.getTimezoneOffset() * 60000;
  return new Date(date.getTime() - offsetMs).toISOString().slice(0, 16);
}

function fmtTime(d) {
  if (!d) return "—";
  return new Date(d).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}

// The time alone for today, with its day for any other day: "18:04" or "30 Dec, 18:04".
function fmtDayTime(d) {
  if (!d) return "—";
  const today = dateTimeKey(d).slice(0, 10) === ukNowDateTimeKey().slice(0, 10);
  return today ? fmtTime(d) : `${new Date(d).toLocaleDateString("en-GB", { day: "2-digit", month: "short" })}, ${fmtTime(d)}`;
}

function fmtAmount(n) {
  if (n == null) return "—";
  const value = Number(n);
  // UK style puts the minus before the pound sign: -£16,470.00
  return `${value < 0 ? "-" : ""}£${MONEY_FORMAT.format(Math.abs(value))}`;
}

// An open job with no driver or no truck (a trailer is not needed on every job). Same rule as the Jobs page.
function isAssignmentGap(row) {
  return ["planned", "loading", "active"].includes(row.dispatch_status) && (!row.driver_name || !row.registration_number);
}

// Jobs created with their own addresses have no saved route, so fall back to the pickup / delivery postcodes.
function shortPlace(address) {
  const text = String(address || "").trim();
  if (!text) return "";
  const postcode = text.toUpperCase().match(/\b([A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2})\b/);
  return postcode ? postcode[1] : text.split(",")[0].trim();
}
function laneLabel(row) {
  const from = row.origin_hub || shortPlace(row.pickup_address);
  const to = row.destination_hub || shortPlace(row.drop_address);
  return from && to ? `${from} → ${to}` : "Route TBD";
}

function roundMoney(value) {
  return Math.round(Number(value) * 100) / 100;
}

// UK VAT treatments. Zero-rated, exempt and outside the scope all charge 0% but are different on an invoice.
const VAT_TREATMENTS = {
  standard: { rate: 20, label: "Standard rate 20%" },
  reduced: { rate: 5, label: "Reduced rate 5%" },
  zero: { rate: 0, label: "Zero-rated 0%" },
  exempt: { rate: 0, label: "Exempt from VAT" },
  outside_scope: { rate: 0, label: "Outside the scope of VAT" }
};
function resolveVat(treatment, rate) {
  if (treatment) return VAT_TREATMENTS[treatment] ? { treatment, rate: VAT_TREATMENTS[treatment].rate } : null;
  const value = Number(rate ?? settingNumber("invoice_vat_rate"));
  if (value === 20) return { treatment: "standard", rate: 20 };
  if (value === 5) return { treatment: "reduced", rate: 5 };
  if (value === 0) return { treatment: "zero", rate: 0 };
  return Number.isFinite(value) && value > 0 && value <= 100 ? { treatment: null, rate: value } : null;
}

// Next number in the latest invoice's series, e.g. INV-5007 -> INV-5008. Deleted invoices count too, so a
// number is never reused.
async function nextInvoiceNumber() {
  const [rows] = await db.query("SELECT invoice_no FROM invoices ORDER BY id DESC LIMIT 200");
  const latest = rows.map(row => String(row.invoice_no || "").match(/^(.*?)(\d+)$/)).find(Boolean);
  if (!latest) return "INV-0001";
  const prefix = latest[1];
  const width = latest[2].length;
  const highest = rows.reduce((max, row) => {
    const match = String(row.invoice_no || "").match(/^(.*?)(\d+)$/);
    return match && match[1] === prefix ? Math.max(max, Number(match[2])) : max;
  }, 0);
  return `${prefix}${String(highest + 1).padStart(width, "0")}`;
}

// Sent / pending invoices past their due date (UK date) become overdue. Run before any page counts them.
async function markOverdueInvoices() {
  await db.query(
    `UPDATE invoices
     SET payment_status='overdue'
     WHERE deleted_at IS NULL AND due_date < CURDATE()
       AND payment_status IN ('sent','pending')`
  );
  // The due date was moved, or "overdue" was once set by hand before the day.
  await db.query("UPDATE invoices SET payment_status='pending' WHERE deleted_at IS NULL AND payment_status='overdue' AND due_date >= CURDATE()");
}

function parseJsonValue(value) {
  if (!value) return null;
  if (typeof value === "object") return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function cleanAlertCopy(text) {
  if (!text) return "No description added.";
  if (text.includes("Rest-rule breach") && text.includes("Leeds to London")) {
    return "A new driver must be confirmed for the Leeds to London trip after a rest-rule breach.";
  }
  if (text.includes("LON-MAN lane") && text.includes("ETA review")) {
    return "ETA review is required because of traffic load on the LON-MAN lane.";
  }
  if (text.includes("Driver CPC renewal")) {
    return "Release approval is on hold because Driver CPC renewal is pending.";
  }
  if (text.includes("Billing release") && text.includes("POD scan")) {
    return "Billing release is blocked because the POD scan is missing.";
  }
  return text;
}

function vehicleStatusForTrip(status) {
  if (status === "active" || status === "loading") return "in_transit";
  if (status === "planned") return "planned";
  return "available";
}

function trailerStatusForTrip(status) {
  if (status === "active" || status === "loading") return "in_use";
  if (status === "planned") return "planned";
  return "available";
}

let driverOpsSchemaReady = false;
async function markPodVerified(req, tripId) {
  const [saved] = await db.query("UPDATE trips SET pod_status='verified' WHERE id=? AND pod_status<>'verified'", [tripId]);
  if (saved.affectedRows) await addHistory(db, tripId, { kind: "pod", tone: "success", label: "Proof of delivery checked and accepted" }, { actorName: req.sessionUser?.name });
}

let vehicleGpsSchemaReady = false;
let trailerSchemaReady = false;
let driverChatSchemaReady = false;
let softDeleteSchemaReady = false;
let notificationAckSchemaReady = false;
let invoiceComplianceSchemaReady = false;
let alertWorkflowSchemaReady = false;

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
  await addColumnIfMissing("trips", "driver_job_status", "VARCHAR(40) DEFAULT NULL");
  await addColumnIfMissing("trips", "delivery_notes", "TEXT DEFAULT NULL");
  await addColumnIfMissing("trips", "pod_signature_data", "LONGTEXT DEFAULT NULL");
  await addColumnIfMissing("trips", "pod_photo_data", "LONGTEXT DEFAULT NULL");
  await addColumnIfMissing("trips", "failed_delivery_reason", "TEXT DEFAULT NULL");
  await addColumnIfMissing("trips", "customer_id", "INT DEFAULT NULL");
  await addColumnIfMissing("trips", "pickup_address", "TEXT DEFAULT NULL");
  await addColumnIfMissing("trips", "drop_address", "TEXT DEFAULT NULL");
  await addColumnIfMissing("trips", "load_type", "VARCHAR(80) DEFAULT 'general'");
  await addColumnIfMissing("trips", "load_weight_kg", "DECIMAL(10,2) DEFAULT NULL");
  await addColumnIfMissing("trips", "load_volume_cbm", "DECIMAL(10,2) DEFAULT NULL");
  await addColumnIfMissing("trips", "vehicle_type_requirement", "VARCHAR(80) DEFAULT NULL");
  await addColumnIfMissing("trips", "delivery_deadline", "DATETIME DEFAULT NULL");
  await addColumnIfMissing("trips", "dispatcher_notes", "TEXT DEFAULT NULL");
  await addColumnIfMissing("trips", "load_description", "TEXT DEFAULT NULL");
  await addColumnIfMissing("trips", "special_instructions", "TEXT DEFAULT NULL");
  await addColumnIfMissing("trips", "actual_departure", "DATETIME DEFAULT NULL");
  await addColumnIfMissing("trips", "actual_arrival", "DATETIME DEFAULT NULL");
  await addColumnIfMissing("trips", "eta_updated_at", "DATETIME DEFAULT NULL");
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
  await addColumnIfMissing("defect_reports", "defect_type", "VARCHAR(80) NOT NULL DEFAULT 'Driver report'");
  await addColumnIfMissing("defect_reports", "reported_by", "VARCHAR(120) DEFAULT NULL");
  driverOpsSchemaReady = true;
}

async function ensureVehicleGpsSchema() {
  if (vehicleGpsSchemaReady) return;
  await addColumnIfMissing("vehicles", "current_location", "VARCHAR(160) DEFAULT NULL");
  await addColumnIfMissing("vehicles", "speed_kph", "DECIMAL(5,1) DEFAULT 0");
  await addColumnIfMissing("vehicles", "last_ping_at", "DATETIME DEFAULT NULL");
  await addColumnIfMissing("vehicles", "gps_latitude", "DECIMAL(10,7) DEFAULT NULL");
  await addColumnIfMissing("vehicles", "gps_longitude", "DECIMAL(10,7) DEFAULT NULL");
  await addColumnIfMissing("vehicles", "gps_accuracy_m", "DECIMAL(8,2) DEFAULT NULL");
  vehicleGpsSchemaReady = true;
}

async function ensureTrailerSchema() {
  if (trailerSchemaReady) return;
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
  await addColumnIfMissing("trips", "trailer_id", "INT DEFAULT NULL");
  trailerSchemaReady = true;
}

async function ensureDriverChatSchema() {
  if (driverChatSchemaReady) return;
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
  driverChatSchemaReady = true;
}

async function ensureSoftDeleteSchema() {
  if (softDeleteSchemaReady) return;
  for (const table of ["invoices", "vendor_payouts", "trips"]) {
    await addColumnIfMissing(table, "deleted_at", "DATETIME DEFAULT NULL");
    await addColumnIfMissing(table, "deleted_by", "INT DEFAULT NULL");
    await addColumnIfMissing(table, "delete_reason", "TEXT DEFAULT NULL");
  }
  await addColumnIfMissing("vendor_payouts", "paid_at", "DATETIME DEFAULT NULL");
  // Ticked when the same cost is already in Maintenance or in a driver's expenses, so profit counts it once.
  await addColumnIfMissing("vendor_payouts", "already_recorded", "TINYINT(1) NOT NULL DEFAULT 0");
  softDeleteSchemaReady = true;
}

async function ensureInvoiceComplianceSchema() {
  if (invoiceComplianceSchemaReady) return;
  await ensureSoftDeleteSchema();
  await addColumnIfMissing("invoices", "customer_address", "TEXT DEFAULT NULL");
  await addColumnIfMissing("invoices", "customer_vat_number", "VARCHAR(60) DEFAULT NULL");
  await addColumnIfMissing("invoices", "supplier_name", "VARCHAR(160) DEFAULT 'AstraFleet'");
  await addColumnIfMissing("invoices", "supplier_address", "TEXT DEFAULT NULL");
  await addColumnIfMissing("invoices", "supplier_vat_number", "VARCHAR(60) DEFAULT NULL");
  await addColumnIfMissing("invoices", "service_description", "TEXT DEFAULT NULL");
  await addColumnIfMissing("invoices", "supply_date", "DATE DEFAULT NULL");
  await addColumnIfMissing("invoices", "net_amount_gbp", "DECIMAL(12,2) DEFAULT NULL");
  await addColumnIfMissing("invoices", "vat_rate", "DECIMAL(5,2) NOT NULL DEFAULT 20.00");
  await addColumnIfMissing("invoices", "vat_amount_gbp", "DECIMAL(12,2) DEFAULT NULL");
  await addColumnIfMissing("invoices", "purchase_order_ref", "VARCHAR(80) DEFAULT NULL");
  await addColumnIfMissing("invoices", "payment_terms", "VARCHAR(160) DEFAULT NULL");
  await addColumnIfMissing("invoices", "bank_details", "TEXT DEFAULT NULL");
  await addColumnIfMissing("invoices", "sent_at", "DATETIME DEFAULT NULL");
  await addColumnIfMissing("invoices", "paid_at", "DATETIME DEFAULT NULL");
  // The status an invoice goes back to when its hold is released.
  await addColumnIfMissing("invoices", "held_from", "VARCHAR(20) DEFAULT NULL");
  // standard / reduced / zero (zero-rated) / exempt / outside_scope. Zero-rated, exempt and outside the
  // scope of VAT all charge 0% but must be shown differently on a UK VAT invoice.
  await addColumnIfMissing("invoices", "vat_treatment", "VARCHAR(20) DEFAULT NULL");
  await db.query(
    `CREATE TABLE IF NOT EXISTS invoice_payments (
      id INT AUTO_INCREMENT PRIMARY KEY,
      invoice_id INT NOT NULL,
      payment_date DATE NOT NULL,
      amount_gbp DECIMAL(12,2) NOT NULL,
      payment_method ENUM('bank_transfer','card','cash','cheque','direct_debit','other') NOT NULL DEFAULT 'bank_transfer',
      payment_reference VARCHAR(120) NOT NULL,
      notes TEXT DEFAULT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT fk_invoice_payments_invoice FOREIGN KEY (invoice_id) REFERENCES invoices (id) ON DELETE CASCADE,
      UNIQUE KEY uniq_invoice_payment_reference (invoice_id, payment_reference)
    ) ENGINE=InnoDB`
  );
  await ensureInvoiceTables();
  invoiceComplianceSchemaReady = true;
}

async function ensureAlertWorkflowSchema() {
  if (alertWorkflowSchemaReady) return;
  await addColumnIfMissing("control_room_alerts", "resolution_note", "TEXT DEFAULT NULL");
  await addColumnIfMissing("control_room_alerts", "acknowledged_at", "DATETIME DEFAULT NULL");
  await addColumnIfMissing("control_room_alerts", "resolved_at", "DATETIME DEFAULT NULL");
  await addColumnIfMissing("control_room_alerts", "updated_at", "DATETIME DEFAULT NULL");
  alertWorkflowSchemaReady = true;
}

async function ensureNotificationAckSchema() {
  if (notificationAckSchemaReady) return;
  await db.query(
    `CREATE TABLE IF NOT EXISTS notification_acknowledgements (
      id INT AUTO_INCREMENT PRIMARY KEY,
      notification_id VARCHAR(120) NOT NULL,
      user_id INT DEFAULT NULL,
      acknowledged_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uniq_notification_user (notification_id, user_id)
    ) ENGINE=InnoDB`
  );
  await addColumnIfMissing("notification_acknowledgements", "read_at", "DATETIME DEFAULT NULL");
  await addColumnIfMissing("notification_acknowledgements", "is_priority", "TINYINT(1) NOT NULL DEFAULT 0");
  await addColumnIfMissing("notification_acknowledgements", "dismissed_at", "DATETIME DEFAULT NULL");
  await db.query(
    "ALTER TABLE notification_acknowledgements MODIFY acknowledged_at DATETIME DEFAULT NULL"
  );
  notificationAckSchemaReady = true;
}

function mapChatMessage(row, driverName = "Driver") {
  return {
    id: row.id,
    driverId: row.driver_id,
    driverName,
    senderRole: row.sender_role,
    senderName: row.sender_name || (row.sender_role === "driver" ? driverName : "Admin"),
    body: row.body,
    tripId: row.trip_id,
    isRead: Boolean(row.is_read),
    at: fmtDateTime(row.sent_at),
    sentAt: isoDateTime(row.sent_at)
  };
}

function driverStatusDisplay(status) {
  const labels = {
    offered: "Offered",
    accepted: "Accepted",
    arrived_pickup: "Arrived pickup",
    loaded: "Loaded",
    in_transit: "In transit",
    arrived_drop: "Arrived drop",
    delivered: "Delivered",
    failed_delivery: "Failed delivery",
    declined: "Declined"
  };
  return labels[status] || status || "Accepted";
}

exports.getDrivers = async (req, res) => {
  try {
    const [[counts]] = await db.query(
      `SELECT COUNT(*) as total,
        SUM(onboarding_status IN ('new','docs_pending')) as pending,
        SUM(shift_status='ready') as ready,
        SUM(compliance_status='review') as review
       FROM drivers`
    );
    const [onboardingRows] = await db.query(
      `SELECT full_name, employee_code, phone, onboarding_status, shift_status, compliance_status
       FROM drivers WHERE onboarding_status IN ('new','docs_pending') OR compliance_status='review' LIMIT 10`
    );
    const [docRows] = await db.query(
      `SELECT d.full_name, dd.document_type, dd.document_number, dd.expiry_date, dd.verification_status
       FROM driver_documents dd JOIN drivers d ON dd.driver_id = d.id
       WHERE dd.verification_status IN ('expiring','expired','pending') LIMIT 10`
    );
    const [assignRows] = await db.query(
      `SELECT t.trip_code, d.full_name, v.registration_number, t.dispatch_status, t.priority_level
       FROM trips t
       JOIN drivers d ON t.driver_id = d.id
       JOIN vehicles v ON t.vehicle_id = v.id
       LIMIT 10`
    );

    const complianceTone = { clear: "success", review: "warning", blocked: "danger" };

    res.json({
      header: {
        badge: "Driver management",
        title: "Driver onboarding and compliance",
        description: "Handle onboarding, document expiry, shift readiness, and trip allocation approvals in one place."
      },
      highlights: [
        "The onboarding queue shows new drivers and pending documents.",
        "The document expiry watchlist proactively tracks compliance risk.",
        "Trip allocation approvals are wired into fleet sync."
      ],
      stats: [
        { label: "Total drivers", value: counts.total, description: "Registered drivers in system.", change: "Live from database", tone: "neutral" },
        { label: "Ready for dispatch", value: counts.ready, description: "Shift-ready, cleared drivers.", change: "Live from database", tone: "success" },
        { label: "Onboarding pending", value: counts.pending, description: "Docs or onboarding incomplete.", change: "Live from database", tone: "warning" },
        { label: "Compliance review", value: counts.review, description: "Drivers flagged for review.", change: "Live from database", tone: "danger" }
      ],
      onboarding: onboardingRows.map(r => ({
        name: r.full_name,
        identity: `${r.employee_code} · ${r.phone}`,
        stage: r.onboarding_status.replace("_", " "),
        note: `Compliance: ${r.compliance_status}`,
        status: r.shift_status.replace("_", " "),
        tone: complianceTone[r.compliance_status] || "neutral"
      })),
      documents: docRows.map(r => {
        const vt = { valid: "success", expiring: "warning", expired: "danger", pending: "neutral" };
        return {
          name: r.full_name,
          document: r.document_type,
          expiry: fmtDate(r.expiry_date),
          note: r.document_number,
          status: r.verification_status,
          tone: vt[r.verification_status] || "neutral"
        };
      }),
      assignments: assignRows.map(r => {
        const dt = { active: "success", loading: "warning", blocked: "danger", planned: "neutral", completed: "neutral" };
        return {
          trip: r.trip_code,
          driver: r.full_name,
          vehicle: r.registration_number,
          note: `Priority: ${r.priority_level}`,
          status: r.dispatch_status,
          tone: dt[r.dispatch_status] || "neutral"
        };
      })
    });
  } catch (error) {
    res.status(500).json({ message: "Drivers data error", error: error.message });
  }
};

exports.getDriverChats = async (_req, res) => {
  try {
    await ensureDriverChatSchema();
    const [rows] = await db.query(
      `SELECT d.id, d.employee_code, d.full_name, d.phone, d.shift_status, d.compliance_status,
              last_msg.id AS last_message_id,
              last_msg.sender_role AS last_sender_role,
              last_msg.sender_name AS last_sender_name,
              last_msg.body AS last_body,
              last_msg.sent_at AS last_sent_at,
              COALESCE(unread.unread_count, 0) AS unread_count
       FROM drivers d
       LEFT JOIN (
         SELECT m.*
         FROM driver_messages m
         JOIN (
           SELECT driver_id, MAX(id) AS id
           FROM driver_messages
           GROUP BY driver_id
         ) latest ON latest.id = m.id
       ) last_msg ON last_msg.driver_id = d.id
       LEFT JOIN (
         SELECT driver_id, COUNT(*) AS unread_count
         FROM driver_messages
         WHERE sender_role='driver' AND is_read=0
         GROUP BY driver_id
       ) unread ON unread.driver_id = d.id
       ORDER BY COALESCE(last_msg.sent_at, d.created_at) DESC, d.full_name ASC`
    );

    res.json({
      drivers: rows.map(r => ({
        id: r.id,
        employeeCode: r.employee_code,
        fullName: r.full_name,
        phone: r.phone || "—",
        shiftStatus: r.shift_status,
        complianceStatus: r.compliance_status,
        unreadCount: Number(r.unread_count) || 0,
        lastMessage: r.last_message_id ? {
          id: r.last_message_id,
          senderRole: r.last_sender_role,
          senderName: r.last_sender_name || (r.last_sender_role === "driver" ? r.full_name : "Admin"),
          body: r.last_body,
          at: fmtDateTime(r.last_sent_at),
          sentAt: isoDateTime(r.last_sent_at)
        } : null
      }))
    });
  } catch (error) {
    res.status(500).json({ message: "Driver chats error", error: error.message });
  }
};

exports.getDriverChatMessages = async (req, res) => {
  try {
    await ensureDriverChatSchema();
    const { id } = req.params;
    const [[driver]] = await db.query(`SELECT id, full_name FROM drivers WHERE id=?`, [id]);
    if (!driver) return res.status(404).json({ message: "Driver not found." });

    const [messages] = await db.query(
      `SELECT * FROM driver_messages WHERE driver_id=? ORDER BY sent_at DESC LIMIT 60`,
      [id]
    );
    await db.query(
      `UPDATE driver_messages SET is_read=1 WHERE driver_id=? AND sender_role='driver' AND is_read=0`,
      [id]
    );

    res.json({
      driver: { id: driver.id, name: driver.full_name },
      messages: messages.reverse().map(m => mapChatMessage(m, driver.full_name))
    });
  } catch (error) {
    res.status(500).json({ message: "Driver chat fetch error", error: error.message });
  }
};

exports.sendDriverChatMessage = async (req, res) => {
  try {
    await ensureDriverChatSchema();
    const { id } = req.params;
    const { body, senderName } = req.body;
    if (!body?.trim()) return res.status(400).json({ message: "Message body required." });

    const [[driver]] = await db.query(`SELECT id, full_name FROM drivers WHERE id=?`, [id]);
    if (!driver) return res.status(404).json({ message: "Driver not found." });

    const [result] = await db.query(
      `INSERT INTO driver_messages (driver_id, sender_role, sender_name, body, is_read) VALUES (?, 'admin', ?, ?, 0)`,
      [id, senderName || "Admin", body.trim().slice(0, 1000)]
    );
    const [[created]] = await db.query(`SELECT * FROM driver_messages WHERE id=?`, [result.insertId]);
    const message = mapChatMessage(created, driver.full_name);
    emitDriverChatMessage(message);

    res.status(201).json({ message: "Message sent to driver.", chatMessage: message });
  } catch (error) {
    res.status(500).json({ message: "Driver chat send error", error: error.message });
  }
};

exports.getFinance = async (req, res) => {
  try {
    await ensureSoftDeleteSchema();
    await ensureInvoiceComplianceSchema();
    await markOverdueInvoices();
    const [[counts]] = await db.query(
      `SELECT COUNT(*) as total,
        COALESCE(SUM(payment_status='overdue'), 0) as overdue,
        COALESCE(SUM(payment_status IN ('pending','sent')), 0) as pending,
        COALESCE(SUM(payment_status='paid'), 0) as paid
       FROM invoices
       WHERE deleted_at IS NULL`
    );
    // Same money rule as Billing and the role dashboards: what the customer still owes
    // (invoice minus payments received), on invoices that have gone out (drafts are not owed yet).
    const [[position]] = await db.query(
      `SELECT
        COALESCE(SUM(CASE WHEN i.payment_status NOT IN ('paid','draft') THEN GREATEST(i.amount_gbp - COALESCE(p.settled, 0), 0) ELSE 0 END), 0) as receivable,
        COALESCE(SUM(CASE WHEN i.payment_status = 'overdue' THEN GREATEST(i.amount_gbp - COALESCE(p.settled, 0), 0) ELSE 0 END), 0) as overdue_amount,
        COALESCE((SELECT SUM(amount_gbp) FROM vendor_payouts WHERE payout_status != 'paid' AND deleted_at IS NULL), 0) as payable,
        COALESCE((SELECT SUM(amount_gbp) FROM vendor_payouts WHERE payout_status = 'hold' AND deleted_at IS NULL), 0) as held_payouts
       FROM invoices i
       LEFT JOIN ${MONEY_SQL} p ON p.invoice_id = i.id
       WHERE i.deleted_at IS NULL`
    );
    // Every invoice and supplier payment: the page searches, filters and exports the full list.
    const [collectionRows] = await db.query(
      `SELECT i.id, i.invoice_no, i.client_name, i.amount_gbp, i.due_date, i.payment_status,
              COALESCE(p.paid, 0) AS paid, COALESCE(p.credited, 0) AS credited,
              CASE WHEN i.payment_status='paid' THEN 0 ELSE GREATEST(i.amount_gbp - COALESCE(p.settled, 0), 0) END AS balance_gbp
       FROM invoices i
       LEFT JOIN ${MONEY_SQL} p ON p.invoice_id=i.id
       WHERE i.deleted_at IS NULL ORDER BY i.payment_status='paid', i.due_date ASC, i.id ASC`
    );
    const [payoutRows] = await db.query(
      `SELECT id, payout_reference, vendor_name, lane_code, amount_gbp, due_date, payout_status, notes, paid_at, already_recorded,
              (payout_status <> 'paid' AND due_date IS NOT NULL AND due_date < CURDATE()) AS is_overdue
       FROM vendor_payouts WHERE deleted_at IS NULL
       ORDER BY payout_status='paid', due_date ASC, id ASC`
    );
    const profit = await profitSoFar(db);

    const payTone = { overdue: "danger", pending: "warning", sent: "warning", hold: "neutral", draft: "neutral", paid: "success" };
    const outTone = { hold: "warning", processing: "warning", scheduled: "neutral", paid: "success" };

    res.json({
      header: {
        badge: "Finance management",
        title: "Collections, payouts and cash position",
        description: "Track collections follow-up, vendor payouts, cash flow, and overdue controls in one place."
      },
      highlights: [
        "Overdue invoices and near-due collections are visible in one place.",
        "The vendor payout queue is sorted by settlement date.",
        "Profit so far is worked out without VAT."
      ],
      stats: [
        { label: "Total invoices", value: counts.total, description: "All invoices in system.", change: "Live from database", tone: "neutral" },
        { label: "Overdue", value: counts.overdue, description: "Invoices past due date.", change: "Live from database", tone: "danger" },
        { label: "Pending collection", value: counts.pending, description: "Sent or pending payment.", change: "Live from database", tone: "warning" },
        { label: "Settled", value: counts.paid, description: "Paid invoices this period.", change: "Live from database", tone: "success" }
      ],
      cashPosition: [
        { label: "Receivable open", value: fmtAmount(position.receivable), description: "Unpaid customer invoices.", tone: "warning" },
        { label: "Payable open", value: fmtAmount(position.payable), description: "Vendor payouts not yet paid.", tone: "neutral" },
        { label: "Net cash position", value: fmtAmount(Number(position.receivable) - Number(position.payable)), description: "Open receivables minus open payouts.", tone: Number(position.receivable) >= Number(position.payable) ? "success" : "danger" },
        { label: "Overdue exposure", value: fmtAmount(position.overdue_amount), description: "Past-due customer balance.", tone: "danger" }
      ],
      collections: collectionRows.map(r => ({
        id: r.id,
        reference: r.invoice_no,
        counterparty: r.client_name,
        amountValue: Number(r.amount_gbp || 0),
        amount: fmtAmount(r.amount_gbp),
        balanceValue: Number(r.balance_gbp || 0),
        balance: fmtAmount(r.balance_gbp),
        dueDate: rawDate(r.due_date),
        due: `Due ${fmtDate(r.due_date)}`,
        status: r.payment_status,
        statusLabel: invoiceStatusLabel(r.payment_status, { paid: Number(r.paid), credited: Number(r.credited), amount: Number(r.amount_gbp) }),
        tone: payTone[r.payment_status] || "neutral"
      })),
      debtors: await debtorList(collectionRows),
      payouts: payoutRows.map(r => ({
        id: r.id,
        reference: r.payout_reference,
        vendorName: r.vendor_name,
        laneCode: r.lane_code || "",
        counterparty: `${r.vendor_name}${r.lane_code ? ` · ${r.lane_code}` : ""}`,
        amountValue: Number(r.amount_gbp || 0),
        amount: fmtAmount(r.amount_gbp),
        dueDate: rawDate(r.due_date),
        due: r.payout_status === "paid" && r.paid_at ? `Paid ${fmtDate(r.paid_at)}` : `Due ${fmtDate(r.due_date)}`,
        alreadyRecorded: Boolean(Number(r.already_recorded)),
        status: r.payout_status,
        overdue: Boolean(Number(r.is_overdue)),
        notes: r.notes || "",
        tone: Number(r.is_overdue) ? "danger" : outTone[r.payout_status] || "neutral"
      })),
      profit: {
        received: fmtAmount(profit.received), drivers: fmtAmount(profit.drivers), repairs: fmtAmount(profit.repairs),
        suppliers: fmtAmount(profit.suppliers), total: fmtAmount(profit.profit), loss: profit.profit < 0
      }
    });
  } catch (error) {
    res.status(500).json({ message: "Finance data error", error: error.message });
  }
};

exports.createPayout = async (req, res) => {
  try {
    await ensureSoftDeleteSchema();
    const { payout_reference, vendor_name, lane_code, due_date, payout_status, notes } = req.body;
    const alreadyRecorded = req.body.already_recorded ? 1 : 0;
    const missingPayout = firstMissing(req.body, [
      ["payout_reference", "Enter the payment reference."],
      ["vendor_name", "Enter the supplier name."],
      ["amount_gbp", "Enter the amount in pounds."],
      ["due_date", "Enter the due date."]
    ]);
    if (missingPayout) return res.status(400).json(missingPayout);
    const issue = payoutIssue(req.body);
    if (issue) return res.status(400).json(issue);
    const amount_gbp = pounds(req.body.amount_gbp);

    const valid = ["scheduled", "processing", "paid", "hold"];
    const status = payout_status || "scheduled";
    if (!valid.includes(status)) return res.status(400).json({ message: "Invalid payout status." });

    const [result] = await db.query(
      `INSERT INTO vendor_payouts
        (payout_reference, vendor_name, lane_code, amount_gbp, due_date, payout_status, notes, already_recorded, paid_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, IF(?='paid', NOW(), NULL))`,
      [payout_reference, vendor_name, lane_code || null, amount_gbp, due_date, status, notes || null, alreadyRecorded, status]
    );

    await logActivity(req, {
      module: "finance",
      action: "create",
      entityType: "payout",
      entityId: result.insertId,
      entityLabel: payout_reference,
      details: { vendor_name, amount_gbp, due_date, payout_status: status }
    });

    res.status(201).json({ message: "Payout created.", id: result.insertId });
  } catch (error) {
    if (error.code === "ER_DUP_ENTRY") {
      return res.status(409).json({ message: "Payout reference already exists. If it was deleted, restore it from the activity report instead of creating a duplicate." });
    }
    res.status(500).json({ message: "Payout create error", error: error.message });
  }
};

exports.updatePayout = async (req, res) => {
  try {
    await ensureSoftDeleteSchema();
    const { id } = req.params;
    const { payout_reference, vendor_name, lane_code, due_date, payout_status, notes } = req.body;
    const alreadyRecorded = req.body.already_recorded ? 1 : 0;
    const missingPayout = firstMissing(req.body, [
      ["payout_reference", "Enter the payment reference."],
      ["vendor_name", "Enter the supplier name."],
      ["amount_gbp", "Enter the amount in pounds."],
      ["due_date", "Enter the due date."]
    ]);
    if (missingPayout) return res.status(400).json(missingPayout);
    const issue = payoutIssue(req.body);
    if (issue) return res.status(400).json(issue);
    const amount_gbp = pounds(req.body.amount_gbp);

    const valid = ["scheduled", "processing", "paid", "hold"];
    const status = payout_status || "scheduled";
    if (!valid.includes(status)) return res.status(400).json({ message: "Invalid payout status." });

    const [[before]] = await db.query("SELECT * FROM vendor_payouts WHERE id=? AND deleted_at IS NULL", [id]);
    if (!before) return res.status(404).json({ message: "Payout not found." });
    if (before.payout_status === "paid" && (status !== "paid" || payout_reference !== before.payout_reference || vendor_name !== before.vendor_name
      || amount_gbp !== Number(before.amount_gbp) || due_date !== rawDate(before.due_date))) {
      return res.status(409).json({ message: "This payment is already paid, so it is locked. Press Undo paid first if something was wrong." });
    }

    const [result] = await db.query(
      `UPDATE vendor_payouts SET
        payout_reference=?, vendor_name=?, lane_code=?, amount_gbp=?, due_date=?, payout_status=?, notes=?, already_recorded=?,
        paid_at=IF(payout_status='paid', COALESCE(paid_at, NOW()), NULL)
       WHERE id=? AND deleted_at IS NULL`,
      [payout_reference, vendor_name, lane_code || null, amount_gbp, due_date, status, notes || null, alreadyRecorded, id]
    );

    if (result.affectedRows === 0) return res.status(404).json({ message: "Payout not found." });
    const after = { ...before, payout_reference, vendor_name, lane_code: lane_code || null, amount_gbp, due_date, payout_status: status, notes: notes || null, already_recorded: alreadyRecorded };
    await logActivity(req, {
      module: "finance",
      action: "update",
      entityType: "payout",
      entityId: id,
      entityLabel: payout_reference,
      details: {
        vendor_name,
        amount_gbp,
        due_date,
        payout_status: status,
        changes: buildChangeSet(before, after, ["payout_reference", "vendor_name", "lane_code", "amount_gbp", "due_date", "payout_status", "notes", "already_recorded"])
      }
    });
    res.json({ message: "Payout updated." });
  } catch (error) {
    if (error.code === "ER_DUP_ENTRY") {
      return res.status(409).json({ message: "Payout reference already exists." });
    }
    res.status(500).json({ message: "Payout update error", error: error.message });
  }
};

exports.updatePayoutStatus = async (req, res) => {
  try {
    await ensureSoftDeleteSchema();
    const { id } = req.params;
    const { payout_status } = req.body;
    const valid = ["scheduled", "processing", "paid", "hold"];
    if (!valid.includes(payout_status)) return res.status(400).json({ message: "Invalid payout status." });

    const [[before]] = await db.query("SELECT id, payout_status FROM vendor_payouts WHERE id=? AND deleted_at IS NULL", [id]);
    if (!before) return res.status(404).json({ message: "Payout not found." });
    const [result] = await db.query("UPDATE vendor_payouts SET payout_status=?, paid_at=IF(?='paid', COALESCE(paid_at, NOW()), NULL) WHERE id=? AND deleted_at IS NULL", [payout_status, payout_status, id]);
    if (result.affectedRows === 0) return res.status(404).json({ message: "Payout not found." });

    await logActivity(req, {
      module: "finance",
      action: "status_update",
      entityType: "payout",
      entityId: id,
      details: { payout_status, changes: buildChangeSet(before, { ...before, payout_status }, ["payout_status"]) }
    });

    res.json({ message: "Payout status updated." });
  } catch (error) {
    res.status(500).json({ message: "Payout status update error", error: error.message });
  }
};

exports.deletePayout = async (req, res) => {
  try {
    await ensureSoftDeleteSchema();
    const { id } = req.params;
    const reasonCheck = requireDeleteReason(req);
    if (!reasonCheck.ok) return res.status(400).json({ message: reasonCheck.message });

    const [[payout]] = await db.query("SELECT id, payout_reference, vendor_name, amount_gbp, payout_status FROM vendor_payouts WHERE id=? AND deleted_at IS NULL", [id]);
    if (!payout) return res.status(404).json({ message: "Payout not found." });
    if (payout.payout_status === "paid") return res.status(409).json({ message: "This payment is already paid. Press Undo paid first, then delete it." });

    const actor = await getActor(req);
    const [result] = await db.query(
      "UPDATE vendor_payouts SET deleted_at=NOW(), deleted_by=?, delete_reason=? WHERE id=? AND deleted_at IS NULL",
      [actor.id, reasonCheck.reason, id]
    );
    if (result.affectedRows === 0) return res.status(404).json({ message: "Payout not found." });
    await logActivity(req, {
      module: "finance",
      action: "delete",
      entityType: "payout",
      entityId: id,
      entityLabel: payout.payout_reference,
      reason: reasonCheck.reason,
      reasonCategory: reasonCheck.reasonCategory,
      details: { vendor_name: payout.vendor_name, amount_gbp: payout.amount_gbp }
    });
    res.json({ message: "Payout deleted." });
  } catch (error) {
    res.status(500).json({ message: "Payout delete error", error: error.message });
  }
};

// Jobs that wait for an invoice, together per customer.
function readyGroups(waiting) {
  const groups = new Map();
  for (const row of waiting) {
    const key = row.customerId ? `c${row.customerId}` : `n${String(row.client || "").trim().toLowerCase()}`;
    if (!groups.has(key)) groups.set(key, { key, client: row.client || "No client name", jobs: [] });
    groups.get(key).jobs.push({
      key: `${row.tripId}:${row.client}`, tripId: row.tripId, client: row.client, code: row.code, amount: row.amount, amountLabel: row.amount == null ? "No price" : fmtAmount(row.amount),
      goods: row.clientsOnJob > 1 ? row.goods : "", deliveredOn: row.deliveredOn, delivered: fmtDate(row.deliveredOn), lane: row.lane, reference: row.reference, pod: row.podStatus !== "pending"
    });
  }
  return [...groups.values()].map(group => ({ ...group, jobs: group.jobs.sort((a, b) => a.deliveredOn.localeCompare(b.deliveredOn)) })).sort((a, b) => a.jobs[0].deliveredOn.localeCompare(b.jobs[0].deliveredOn));
}

exports.getBilling = async (req, res) => {
  try {
    await ensureInvoiceComplianceSchema();
    await markOverdueInvoices();
    const [[counts]] = await db.query(
      `SELECT COUNT(*) as total,
        COALESCE(SUM(pod_verified=1), 0) as pod_ok,
        COALESCE(SUM(pod_verified=0), 0) as pod_pending,
        COALESCE(SUM(payment_status='overdue'), 0) as overdue
       FROM invoices
       WHERE deleted_at IS NULL`
    );
    const [[totals]] = await db.query(
      `SELECT
        COALESCE(SUM(i.amount_gbp - COALESCE(p.credited, 0)), 0) AS billed,
        COALESCE(SUM(COALESCE(p.paid, 0)), 0) AS collected,
        COALESCE(SUM(CASE WHEN i.payment_status NOT IN ('draft','paid') THEN GREATEST(i.amount_gbp - COALESCE(p.settled, 0), 0) ELSE 0 END), 0) AS outstanding,
        COALESCE(SUM(CASE WHEN i.pod_verified=0 AND i.trip_id IS NOT NULL AND i.payment_status NOT IN ('draft','paid') THEN GREATEST(i.amount_gbp - COALESCE(p.settled, 0), 0) ELSE 0 END), 0) AS pod_risk
       FROM invoices i
       LEFT JOIN ${MONEY_SQL} p ON p.invoice_id=i.id
       WHERE i.deleted_at IS NULL`
    );
    const [invoiceRows] = await db.query(
      `SELECT i.id, i.invoice_no, i.client_name, i.amount_gbp, i.issued_at, i.due_date,
              i.payment_status, i.pod_verified, i.notes, i.currency,
              i.net_amount_gbp, i.vat_amount_gbp, i.vat_rate,
              COALESCE(p.paid, 0) AS paid_amount_gbp, COALESCE(p.credited, 0) AS credited_gbp, COALESCE(p.settled, 0) AS settled_gbp, i.held_from,
              (SELECT COUNT(*) FROM invoice_lines n WHERE n.invoice_id=i.id AND n.trip_id IS NOT NULL) AS job_count,
              (SELECT GROUP_CONCAT(lt.trip_code SEPARATOR ' ') FROM invoice_lines n JOIN trips lt ON lt.id=n.trip_id WHERE n.invoice_id=i.id) AS job_codes,
              t.trip_code, t.pod_status, t.pickup_address, t.drop_address,
              r.origin_hub, r.destination_hub
       FROM invoices i
       LEFT JOIN ${MONEY_SQL} p ON p.invoice_id=i.id
       LEFT JOIN trips t ON t.id = i.trip_id
       LEFT JOIN routes r ON r.id = t.route_id
       WHERE i.deleted_at IS NULL
       ORDER BY FIELD(i.payment_status,'overdue','hold','pending','sent','draft','paid'),
                i.due_date ASC, i.created_at DESC`
    );
    const [blockerRows] = await db.query(
      `SELECT title, description, severity FROM control_room_alerts
       WHERE module_name='billing' AND alert_status='open' LIMIT 6`
    );
    // Delivered work with no invoice yet, for the "Ready to invoice" list.
    const waiting = await jobsToInvoice();
    const byJob = new Map();
    for (const row of waiting) byJob.set(row.tripId, [...(byJob.get(row.tripId) || []), row]);
    const uninvoiced = [...byJob.values()].map(rows => ({ trip_code: rows[0].clientsOnJob > 1 ? `${rows[0].code} (${rows.map(row => row.client).join(", ")})` : rows[0].code }));
    if (uninvoiced.length) {
      const codes = uninvoiced.slice(0, 5).map(row => row.trip_code).join(", ");
      blockerRows.unshift({
        title: `${uninvoiced.length} completed job${uninvoiced.length === 1 ? "" : "s"} not invoiced: ${codes}${uninvoiced.length > 5 ? "…" : ""}`,
        description: "Delivered work that has not been billed yet.",
        severity: "high",
        uninvoiced: true
      });
    }

    const payTone = { overdue: "danger", pending: "warning", sent: "warning", hold: "neutral", draft: "neutral", paid: "success" };

    res.json({
      header: {
        badge: "Invoicing & billing",
        title: "Freight invoices and POD billing",
        description: "Manage invoice generation, POD-linked billing, and payment status tracking in one place."
      },
      highlights: [
        "All freight invoices are listed with POD verification status.",
        "Billing blockers, including missing POD and payment exceptions, are visible in real time.",
        "The invoice register is synced with dispatch and settlement cycles."
      ],
      stats: [
        { label: "Total invoices", value: counts.total, description: "All invoices on record.", change: "Live from database", tone: "neutral" },
        { label: "POD verified", value: counts.pod_ok, description: "Invoices with POD confirmed.", change: "Live from database", tone: "success" },
        { label: "POD pending", value: counts.pod_pending, description: "Waiting for POD upload.", change: "Live from database", tone: "warning" },
        { label: "Overdue", value: counts.overdue, description: "Past due date, unpaid.", change: "Live from database", tone: "danger" }
      ],
      amountSummary: [
        { label: "Total billed", value: fmtAmount(totals.billed), description: "Gross invoice value.", change: "Calculated live", tone: "neutral" },
        { label: "Collected", value: fmtAmount(totals.collected), description: "Invoices marked paid.", change: "Calculated live", tone: "success" },
        { label: "Outstanding", value: fmtAmount(totals.outstanding), description: "Open customer balance.", change: "Calculated live", tone: "warning" },
        { label: "POD risk", value: fmtAmount(totals.pod_risk), description: "Value waiting for POD.", change: "Calculated live", tone: "danger" }
      ],
      invoices: invoiceRows.map(r => ({
        id: r.id,
        invoice: r.invoice_no,
        client: r.client_name,
        amountValue: Number(r.amount_gbp || 0),
        amount: fmtAmount(r.amount_gbp),
        netAmountValue: Number(r.net_amount_gbp == null ? r.amount_gbp : r.net_amount_gbp),
        netAmount: fmtAmount(r.net_amount_gbp == null ? r.amount_gbp : r.net_amount_gbp),
        vatAmountValue: Number(r.vat_amount_gbp || 0),
        vatAmount: fmtAmount(r.vat_amount_gbp || 0),
        vatRate: Number(r.vat_rate || 0),
        paidAmountValue: Number(r.paid_amount_gbp || 0),
        paidAmount: fmtAmount(r.paid_amount_gbp),
        creditedValue: Number(r.credited_gbp || 0),
        balanceAmountValue: r.payment_status === "paid" ? 0 : Math.max(Number(r.amount_gbp || 0) - Number(r.settled_gbp || 0), 0),
        balanceAmount: fmtAmount(r.payment_status === "paid" ? 0 : Math.max(Number(r.amount_gbp || 0) - Number(r.settled_gbp || 0), 0)),
        issuedAt: rawDate(r.issued_at),
        issued: fmtDate(r.issued_at),
        dueDate: rawDate(r.due_date),
        dueLabel: fmtDate(r.due_date),
        status: r.payment_status,
        statusLabel: invoiceStatusLabel(r.payment_status, { paid: Number(r.paid_amount_gbp), credited: Number(r.credited_gbp), amount: Number(r.amount_gbp) }),
        locked: isLocked(r),
        tone: payTone[r.payment_status] || "neutral",
        podVerified: Boolean(r.pod_verified),
        tripCode: Number(r.job_count) > 1 ? `${r.job_count} jobs` : r.trip_code || "",
        jobCodes: r.job_codes || "",
        lane: Number(r.job_count) > 1 || !r.trip_code ? "" : laneLabel(r),
        notes: r.notes || ""
      })),
      blockers: blockerRows.map(r => ({
        title: r.title,
        description: r.description,
        uninvoiced: Boolean(r.uninvoiced),
        tone: severityTone(r.severity)
      })),
      readyToInvoice: readyGroups(waiting)
    });
  } catch (error) {
    res.status(500).json({ message: "Billing data error", error: error.message });
  }
};

exports.getBillingFormData = async (_req, res) => {
  try {
    await ensureInvoiceComplianceSchema();
    const trips = await completedJobs();
    const parties = await billingByTrip(trips);
    const [customerRows] = await db.query("SELECT id, billing_address, address, vat_number, payment_terms_days FROM customers");
    const customers = new Map(customerRows.map(row => [Number(row.id), row]));
    const [[lastSupplier]] = await db.query(
      `SELECT supplier_name, supplier_address, supplier_vat_number, bank_details FROM invoices
       WHERE supplier_vat_number IS NOT NULL AND supplier_vat_number <> '' ORDER BY id DESC LIMIT 1`
    );

    res.json({
      nextInvoiceNo: await nextInvoiceNumber(),
      supplierDefaults: lastSupplier ? {
        supplierName: lastSupplier.supplier_name || "",
        supplierAddress: lastSupplier.supplier_address || "",
        supplierVatNumber: lastSupplier.supplier_vat_number || "",
        bankDetails: lastSupplier.bank_details || ""
      } : null,
      // Only completed jobs can be billed, once per client; those that already have an invoice are marked.
      trips: trips.flatMap(t => parties.get(Number(t.id)).map((party, index, all) => {
        const customer = customers.get(Number(party.customerId)) || {};
        return {
          key: `${t.id}:${index}`,
          invoiced: Boolean(party.invoiceNo),
          invoiceNo: party.invoiceNo,
          id: t.id,
          tripCode: t.trip_code,
          clientName: party.client,
          clientsOnJob: all.length,
          freightAmountGbp: party.amount,
          goods: party.goods.join(", "),
          notDelivered: party.notDelivered.join(", "),
          podStatus: t.pod_status,
          deliveredOn: deliveredOn(t),
          reference: t.reference || "",
          billingAddress: customer.billing_address || customer.address || "",
          vatNumber: customer.vat_number || "",
          paymentTermsDays: Number(customer.payment_terms_days || 30),
          lane: t.origin_hub && t.destination_hub ? `${t.origin_hub} → ${t.destination_hub}` : "Custom route"
        };
      }))
    });
  } catch (error) {
    res.status(500).json({ message: "Billing form data error", error: error.message });
  }
};

exports.getInvoiceById = async (req, res) => {
  try {
    await ensureInvoiceComplianceSchema();
    const { id } = req.params;
    const [[invoice]] = await db.query(
      `SELECT i.*, t.trip_code, t.dispatch_status, t.pod_status, t.pickup_address, t.drop_address,
              r.origin_hub, r.destination_hub
       FROM invoices i
       LEFT JOIN trips t ON t.id = i.trip_id
       LEFT JOIN routes r ON r.id = t.route_id
       WHERE i.id = ? AND i.deleted_at IS NULL`,
      [id]
    );

    if (!invoice) return res.status(404).json({ message: "Invoice not found." });

    const [payments] = await db.query(
      `SELECT id, payment_date, amount_gbp, payment_method, payment_reference, notes, created_at
       FROM invoice_payments WHERE invoice_id=? ORDER BY payment_date DESC, id DESC`,
      [id]
    );
    const paidAmount = payments.reduce((sum, payment) => sum + Number(payment.amount_gbp || 0), 0);
    const [credits] = await db.query("SELECT * FROM invoice_credits WHERE invoice_id=? AND removed_at IS NULL ORDER BY id", [id]);
    const creditedAmount = credits.reduce((sum, credit) => sum + Number(credit.amount_gbp), 0);
    const balance = invoice.payment_status === "paid" ? 0 : Math.max(pounds(invoice.amount_gbp - paidAmount - creditedAmount), 0);
    const [lines] = await db.query("SELECT n.*, t.trip_code, t.pod_status FROM invoice_lines n LEFT JOIN trips t ON t.id=n.trip_id WHERE n.invoice_id=? ORDER BY n.line_no, n.id", [id]);
    const netAmount = Number(invoice.net_amount_gbp == null ? invoice.amount_gbp : invoice.net_amount_gbp);
    await getSettingsMap();

    const payTone = { overdue: "danger", pending: "warning", sent: "warning", hold: "danger", draft: "neutral", paid: "success" };

    res.json({
      id: invoice.id,
      invoiceNo: invoice.invoice_no,
      tripId: invoice.trip_id,
      tripCode: invoice.trip_code,
      lane: invoice.trip_id ? laneLabel(invoice) : "No linked job",
      jobs: lines.filter(line => line.trip_id).map(line => ({ tripId: line.trip_id, code: line.trip_code, podStatus: line.pod_status })),
      // What the customer reads on the printed invoice: one row per job, or the invoice's own description.
      lines: (lines.length ? lines : [{ id: 0, description: invoice.service_description || "Road freight transport service", supply_date: invoice.supply_date, net_amount_gbp: netAmount }])
        .map(line => ({ id: line.id, description: line.description, date: line.supply_date ? fmtDate(line.supply_date) : "", net: fmtAmount(line.net_amount_gbp) })),
      companyContact: settingText("company_contact"),
      locked: isLocked(invoice),
      clientName: invoice.client_name,
      amountGbp: invoice.amount_gbp,
      amountFormatted: fmtAmount(invoice.amount_gbp),
      netAmountFormatted: fmtAmount(invoice.net_amount_gbp == null ? invoice.amount_gbp : invoice.net_amount_gbp),
      vatAmountFormatted: fmtAmount(invoice.vat_amount_gbp || 0),
      vatRate: Number(invoice.vat_rate || 0),
      vatShort: { exempt: "Exempt", outside_scope: "Outside scope" }[invoice.vat_treatment] || `${Number(invoice.vat_rate || 0)}%`,
      vatLabel: VAT_TREATMENTS[invoice.vat_treatment]?.label || `VAT ${Number(invoice.vat_rate || 0)}%`,
      paidAmountFormatted: fmtAmount(paidAmount),
      paidValue: pounds(paidAmount),
      creditedAmountFormatted: fmtAmount(creditedAmount),
      creditedValue: pounds(creditedAmount),
      balanceFormatted: fmtAmount(balance),
      balanceValue: balance,
      credits: credits.map(credit => ({
        id: credit.id, number: credit.credit_no, date: fmtDate(credit.credit_date), reason: credit.reason, by: credit.created_by || "",
        amount: fmtAmount(credit.amount_gbp), net: fmtAmount(credit.net_amount_gbp), vat: fmtAmount(credit.vat_amount_gbp)
      })),
      issuedAt: fmtDate(invoice.issued_at),
      issuedAtRaw: rawDate(invoice.issued_at),
      dueDate: fmtDate(invoice.due_date),
      dueDateRaw: rawDate(invoice.due_date),
      paymentStatus: invoice.payment_status,
      statusLabel: invoiceStatusLabel(invoice.payment_status, { paid: paidAmount, credited: creditedAmount, amount: Number(invoice.amount_gbp) }),
      tone: payTone[invoice.payment_status] || "neutral",
      podVerified: Boolean(invoice.pod_verified),
      tripPodStatus: invoice.pod_status,
      notes: invoice.notes || "",
      currency: invoice.currency || "GBP",
      customerAddress: invoice.customer_address || "",
      customerVatNumber: invoice.customer_vat_number || "",
      supplierName: invoice.supplier_name || "AstraFleet",
      supplierAddress: invoice.supplier_address || "",
      supplierVatNumber: invoice.supplier_vat_number || "",
      serviceDescription: invoice.service_description || "",
      supplyDate: fmtDate(invoice.supply_date),
      purchaseOrderRef: invoice.purchase_order_ref || "",
      paymentTerms: invoice.payment_terms || "",
      bankDetails: invoice.bank_details || "",
      sentAt: fmtDateTime(invoice.sent_at),
      paidAt: fmtDateTime(invoice.paid_at),
      payments: payments.map(payment => ({
        id: payment.id,
        date: fmtDate(payment.payment_date),
        dateRaw: rawDate(payment.payment_date),
        amount: fmtAmount(payment.amount_gbp),
        amountValue: Number(payment.amount_gbp),
        method: payment.payment_method,
        reference: payment.payment_reference,
        notes: payment.notes || ""
      })),
      form: {
        lines: lines.map(line => ({ trip_id: line.trip_id, trip_code: line.trip_code || "", description: line.description, net_amount_gbp: Number(line.net_amount_gbp) })),
        invoice_no: invoice.invoice_no,
        trip_id: invoice.trip_id || "",
        client_name: invoice.client_name || "",
        amount_gbp: invoice.amount_gbp || "",
        net_amount_gbp: invoice.net_amount_gbp == null ? invoice.amount_gbp : invoice.net_amount_gbp,
        vat_rate: invoice.vat_rate == null ? 20 : invoice.vat_rate,
        vat_treatment: invoice.vat_treatment || resolveVat(null, invoice.vat_rate == null ? 20 : invoice.vat_rate)?.treatment || "",
        trip_code: invoice.trip_code || "",
        vat_amount_gbp: invoice.vat_amount_gbp || 0,
        customer_address: invoice.customer_address || "",
        customer_vat_number: invoice.customer_vat_number || "",
        supplier_name: invoice.supplier_name || "AstraFleet",
        supplier_address: invoice.supplier_address || "",
        supplier_vat_number: invoice.supplier_vat_number || "",
        service_description: invoice.service_description || "",
        supply_date: rawDate(invoice.supply_date),
        purchase_order_ref: invoice.purchase_order_ref || "",
        payment_terms: invoice.payment_terms || "",
        bank_details: invoice.bank_details || "",
        issued_at: rawDate(invoice.issued_at),
        due_date: rawDate(invoice.due_date),
        payment_status: invoice.payment_status || "draft",
        pod_verified: Boolean(invoice.pod_verified),
        notes: invoice.notes || ""
      }
    });
  } catch (error) {
    res.status(500).json({ message: "Invoice detail error", error: error.message });
  }
};

// The first thing wrong with an invoice, as { field, message } so the form can point at that box.
function invoiceFieldIssue(v) {
  if (!v.invoiceNo) return { field: "invoice_no", message: "Enter the invoice number, e.g. INV-5001." };
  if (!series(v.invoiceNo)) return { field: "invoice_no", message: "The invoice number must end with a number, e.g. INV-5001, so the next one can follow it." };
  if (!v.client_name?.trim()) return { field: "client_name", message: "Enter the client name." };
  if (!Number.isFinite(v.netAmount) || v.netAmount <= 0) return { field: "net_amount_gbp", message: "Enter the net amount in pounds. It must be more than £0." };
  if (!v.issued_at) return { field: "issued_at", message: "Enter the issued date." };
  if (!v.due_date) return { field: "due_date", message: "Enter the due date." };
  if (!v.validStatuses.includes(v.status)) return { field: "payment_status", message: "Choose a payment status from the list." };
  if (!Number.isFinite(v.vatRate) || v.vatRate < 0 || v.vatRate > 100) return { field: "vat_treatment", message: "Choose a VAT option from the list." };
  const dateIssue = invoiceDateIssue(v, v.dateChanged);
  if (dateIssue) return dateIssue;
  if (v.status === "overdue" && v.due_date >= ukDateKey()) return { field: "payment_status", message: "This invoice is not overdue yet: its due date has not passed. It turns overdue by itself." };
  if (v.due_date < v.issued_at) return { field: "due_date", message: "The due date is before the issued date. It must be on or after it." };
  if (v.supply_date && v.supply_date > v.issued_at) return { field: "supply_date", message: "The supply date is after the issued date. It must be on or before it." };
  if (v.status !== "draft") {
    const needed = [
      ["customer_address", v.customer_address, "Enter the customer billing address."],
      ["supplier_name", v.supplier_name, "Enter the supplier legal name."],
      ["supplier_address", v.supplier_address, "Enter the supplier address."],
      ["service_description", v.service_description, "Describe the service being invoiced."],
      ["supply_date", v.supply_date, "Enter the supply / tax point date."]
    ];
    for (const [field, value, message] of needed) {
      if (!String(value || "").trim()) return { field, message: `${message} A sent invoice needs it (save as Draft to fill it in later).` };
    }
    if (v.vatRate > 0 && !v.supplier_vat_number?.trim()) {
      return { field: "supplier_vat_number", message: "Enter the supplier VAT number. It is required when VAT is charged." };
    }
  }
  for (const [field, value, whose] of [["supplier_vat_number", v.supplier_vat_number, "supplier"], ["customer_vat_number", v.customer_vat_number, "customer"]]) {
    if (value?.trim() && !UK_VAT_NUMBER.test(value.toUpperCase().replace(/\s+/g, ""))) {
      return { field, message: `"${value.trim()}" is not a UK VAT number. Enter the ${whose} VAT number as GB followed by 9 digits, e.g. GB123456789.` };
    }
  }
  return null;
}

// Same format as Settings and Customers: GB + 9 or 12 digits, or a government (GD) / health (HA) number.
const UK_VAT_NUMBER = /^(GB)?(\d{9}|\d{12}|GD\d{3}|HA\d{3})$/;

// One invoice per client of a job: a second one would bill them twice. Returns { status, body } or null.
async function jobBillingBlock(tripId, clientName, exceptInvoiceId = 0) {
  const [[trip]] = await db.query(`SELECT ${JOB_FIELDS} FROM trips t WHERE t.id=? AND t.deleted_at IS NULL`, [tripId]);
  if (!trip) return { status: 404, body: { message: "Linked job not found." } };
  if (trip.dispatch_status !== "completed") return { status: 409, body: { message: `Only completed jobs can be invoiced. This job is ${trip.dispatch_status}.` } };
  const parties = (await billingByTrip([trip], exceptInvoiceId)).get(Number(trip.id));
  const party = parties.length === 1 ? parties[0] : parties.find(item => sameName(item.client, clientName));
  if (!party) {
    return { status: 400, body: { field: "client_name", message: `This job carried goods for ${parties.map(item => item.client).join(" and ")}. Make one invoice for each of them, with exactly that client name.` } };
  }
  if (!party.invoiceNo) return null;
  const whose = parties.length > 1 ? `${party.client}'s part of this job` : "This job";
  return { status: 409, body: { field: "trip_id", message: `${whose} is already billed on invoice ${party.invoiceNo}. ${exceptInvoiceId ? "Choose another job." : "Open that invoice instead of creating a second one."}` } };
}

// The client this job is billed to (on a job for several clients: the one with this name).
async function clientOfJob(tripId, clientName) {
  const [[trip]] = await db.query(`SELECT ${JOB_FIELDS} FROM trips t WHERE t.id=?`, [tripId]);
  if (!trip) return "";
  const parties = (await billingByTrip([trip])).get(Number(trip.id));
  return parties.length === 1 ? parties[0].client : parties.find(item => sameName(item.client, clientName))?.client || "";
}

exports.createInvoice = async (req, res) => {
  try {
    await ensureInvoiceComplianceSchema();
    const {
      invoice_no,
      trip_id,
      client_name,
      amount_gbp,
      issued_at,
      due_date,
      payment_status,
      pod_verified,
      notes, customer_address, customer_vat_number, supplier_name, supplier_address,
      supplier_vat_number, service_description, supply_date, net_amount_gbp,
      vat_rate, purchase_order_ref, payment_terms, bank_details
    } = req.body;

    const validStatuses = ["draft", "sent", "pending", "overdue", "paid", "hold"];
    const status = payment_status || "draft";
    const netAmount = roundMoney(Number(net_amount_gbp ?? amount_gbp));
    const vat = resolveVat(req.body.vat_treatment, vat_rate);
    if (!vat) return res.status(400).json({ field: "vat_treatment", message: "Choose a VAT option from the list." });
    const vatRate = vat.rate;
    const vatAmount = roundMoney(netAmount * vatRate / 100);
    const grossAmount = roundMoney(netAmount + vatAmount);
    const invoiceNo = String(invoice_no || "").trim() || await nextInvoiceNumber();
    if (trip_id) {
      const block = await jobBillingBlock(trip_id, client_name);
      if (block) return res.status(block.status).json(block.body);
    }
    const invoiceIssue = invoiceFieldIssue({ invoiceNo, client_name, netAmount, issued_at, due_date, validStatuses, status, vatRate, supply_date, customer_address, supplier_name, supplier_address, service_description, supplier_vat_number, customer_vat_number });
    if (invoiceIssue) return res.status(400).json(invoiceIssue);
    if (req.body.confirmed !== true) {
      const jobClient = trip_id ? await clientOfJob(trip_id, client_name) : "";
      const warnings = await invoiceWarnings(db, { invoiceNo: invoiceNo.toUpperCase(), nextNumber: await nextInvoiceNumber(), clientName: client_name, tripId: trip_id, jobClient, amount: grossAmount, issuedAt: issued_at });
      if (warnings.length) return res.status(409).json({ code: "CHECK_FIRST", warnings, message: warnings.join(" ") });
    }
    if (status === "paid") {
      return res.status(400).json({ field: "payment_status", message: "Create the invoice first, then record its payment with a date and reference." });
    }

    const [result] = await db.query(
      `INSERT INTO invoices
         (invoice_no, trip_id, client_name, amount_gbp, issued_at, due_date, payment_status, pod_verified, notes, currency,
          customer_address, customer_vat_number, supplier_name, supplier_address, supplier_vat_number,
          service_description, supply_date, net_amount_gbp, vat_rate, vat_amount_gbp,
          purchase_order_ref, payment_terms, bank_details, sent_at, vat_treatment)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'GBP', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        invoiceNo.toUpperCase(),
        trip_id || null,
        client_name.trim(),
        grossAmount,
        issued_at,
        due_date,
        status,
        pod_verified ? 1 : 0,
        notes || null,
        customer_address || null, customer_vat_number || null, supplier_name || "AstraFleet",
        supplier_address || null, supplier_vat_number || null, service_description || null,
        supply_date || issued_at, netAmount, vatRate, vatAmount, purchase_order_ref || null,
        payment_terms || null, bank_details || null, ["sent", "pending", "overdue"].includes(status) ? new Date() : null, vat.treatment
      ]
    );

    if (trip_id && pod_verified) {
      await markPodVerified(req, trip_id);
    }

    await logActivity(req, {
      module: "billing",
      action: "create",
      entityType: "invoice",
      entityId: result.insertId,
      entityLabel: invoiceNo,
      details: { client_name, net_amount_gbp: netAmount, vat_amount_gbp: vatAmount, vat_treatment: vat.treatment, amount_gbp: grossAmount, due_date, payment_status: status }
    });

    res.status(201).json({ message: "Invoice created.", id: result.insertId });
  } catch (error) {
    if (error.code === "ER_DUP_ENTRY") {
      return res.status(409).json({ field: "invoice_no", message: `Invoice number ${String(req.body?.invoice_no || "").trim() || "that"} is already used. Use the next number, or restore the deleted invoice from the activity report.` });
    }
    res.status(500).json({ message: "Invoice create error", error: error.message });
  }
};

// The lines typed on a draft: jobs can be taken off and prices changed, extra charges added, but a job is added only
// from "Ready to invoice". Returns { lines } or { error }.
function readInvoiceLines(typed, saved) {
  const lines = [];
  for (const [index, item] of typed.entries()) {
    const old = item.trip_id ? saved.find(line => String(line.trip_id) === String(item.trip_id) && !lines.includes(line) && !lines.some(done => done.from === line.id)) : null;
    const description = String(item.description || "").trim().slice(0, 500), net = roundMoney(Number(item.net_amount_gbp));
    if (item.trip_id && !old) return { error: { field: "lines", message: "A job can only be added from Ready to invoice on the Billing page." } };
    if (!description) return { error: { field: "lines", message: `Line ${index + 1}: write what it is for.` } };
    if (!Number.isFinite(net) || net <= 0) return { error: { field: "lines", message: `Line ${index + 1}: enter an amount of more than £0, or remove the line.` } };
    lines.push({ from: old?.id, trip_id: old?.trip_id || null, client_name: old?.client_name || null, supply_date: old ? rawDate(old.supply_date) : null, description, net_amount_gbp: net });
  }
  return lines.length ? { lines } : { error: { field: "lines", message: "An invoice needs at least one line. To drop the whole invoice, delete the draft." } };
}

async function saveInvoiceLines(invoiceId, lines) {
  await db.query("INSERT INTO invoice_lines (invoice_id, line_no, trip_id, client_name, supply_date, description, net_amount_gbp) VALUES ?",
    [lines.map((line, index) => [invoiceId, index + 1, line.trip_id || null, line.client_name || null, line.supply_date || null, line.description, line.net_amount_gbp])]);
}

const jobsOnInvoice = (invoice, lines) => (lines.length ? lines.map(line => line.trip_id) : [invoice.trip_id]).filter(Boolean);

exports.updateInvoice = async (req, res) => {
  try {
    await ensureInvoiceComplianceSchema();
    const { id } = req.params;
    const {
      invoice_no,
      client_name,
      amount_gbp,
      issued_at,
      due_date,
      payment_status,
      pod_verified,
      notes, customer_address, customer_vat_number, supplier_name, supplier_address,
      supplier_vat_number, service_description, supply_date, net_amount_gbp,
      vat_rate, purchase_order_ref, payment_terms, bank_details
    } = req.body;
    let trip_id = req.body.trip_id;

    const [[existing]] = await db.query("SELECT * FROM invoices WHERE id = ? AND deleted_at IS NULL", [id]);
    if (!existing) return res.status(404).json({ message: "Invoice not found." });

    const validStatuses = ["draft", "sent", "pending", "overdue", "paid", "hold"];
    const locked = isLocked(existing);
    const [savedLines] = await db.query("SELECT * FROM invoice_lines WHERE invoice_id=? ORDER BY line_no, id", [id]);
    let lines = savedLines;
    if (savedLines.length && !locked && Array.isArray(req.body.lines)) {
      const read = readInvoiceLines(req.body.lines, savedLines);
      if (read.error) return res.status(400).json(read.error);
      lines = read.lines;
    }
    if (savedLines.length) trip_id = lines.find(line => line.trip_id)?.trip_id || null;
    let status = payment_status || "draft";
    const storedNet = Number(existing.net_amount_gbp ?? existing.amount_gbp);
    const netAmount = savedLines.length ? roundMoney(lines.reduce((sum, line) => sum + Number(line.net_amount_gbp), 0)) : roundMoney(Number(net_amount_gbp ?? amount_gbp));
    const vat = resolveVat(req.body.vat_treatment, vat_rate ?? existing.vat_rate ?? 20);
    if (!vat) return res.status(400).json({ field: "vat_treatment", message: "Choose a VAT option from the list." });
    const vatRate = vat.rate;
    // A sent invoice keeps the amounts it was sent with (an old one may have no VAT split saved).
    const vatAmount = locked ? existing.vat_amount_gbp : roundMoney(netAmount * vatRate / 100);
    const grossAmount = locked ? Number(existing.amount_gbp) : roundMoney(netAmount + vatAmount);
    if (locked) {
      const oldTreatment = existing.vat_treatment || resolveVat(null, existing.vat_rate ?? 20)?.treatment;
      const blocked = lockedChange(
        { ...existing, net_amount_gbp: storedNet, vat_treatment: oldTreatment, issued_at: rawDate(existing.issued_at), supply_date: rawDate(existing.supply_date) },
        { ...req.body, trip_id, net_amount_gbp: savedLines.length ? storedNet : netAmount, vat_treatment: vat.treatment || oldTreatment });
      if (blocked) return res.status(409).json(blocked);
      // Only holding, releasing and money change the status of a sent invoice.
      if (status === "draft") return res.status(409).json({ field: "payment_status", message: "This invoice has been sent, so it cannot go back to draft. To correct it, give a credit note and make a new invoice." });
      if (status === "overdue" && existing.payment_status === "overdue" && due_date >= ukDateKey()) status = "pending";
    }
    // A newly linked job must be completed (the job already on this invoice is kept as it is).
    if (trip_id && !savedLines.length && (String(trip_id) !== String(existing.trip_id || "") || !sameName(client_name, existing.client_name))) {
      const block = await jobBillingBlock(trip_id, client_name, id);
      if (block) return res.status(block.status).json(block.body);
    }
    const invoiceIssue = invoiceFieldIssue({ invoiceNo: invoice_no?.trim(), client_name, netAmount, issued_at, due_date, validStatuses, status, vatRate, supply_date, customer_address, supplier_name, supplier_address, service_description, supplier_vat_number, customer_vat_number,
      dateChanged: key => rawDate(existing[key]) !== req.body[key] });
    if (invoiceIssue) return res.status(400).json(invoiceIssue);
    if (!locked && req.body.confirmed !== true) {
      const warnings = await invoiceWarnings(db, {
        invoiceNo: invoice_no.trim().toUpperCase(), nextNumber: await nextInvoiceNumber(), clientName: client_name, tripId: trip_id, amount: grossAmount, issuedAt: issued_at, exceptId: id,
        jobClient: trip_id && !savedLines.length ? await clientOfJob(trip_id, client_name) : "",
        checkNumber: invoice_no.trim().toUpperCase() !== existing.invoice_no, checkClient: !sameName(client_name, existing.client_name) || String(trip_id || "") !== String(existing.trip_id || "")
      });
      if (warnings.length) return res.status(409).json({ code: "CHECK_FIRST", warnings, message: warnings.join(" ") });
    }
    const received = (await moneyOn(db, id)).settled;
    const checked = invoiceStatusWithMoney(existing, status, grossAmount, received);
    if (checked.error) return res.status(400).json(checked.error);
    status = checked.status;
    if (status === "paid" && existing.payment_status !== "paid") {
      if (received + 0.009 < grossAmount) {
        return res.status(400).json({ field: "payment_status", message: "Record the full payment with its date and reference before marking this invoice paid." });
      }
    }

    await db.query(
      `UPDATE invoices SET
         invoice_no=?, trip_id=?, client_name=?, amount_gbp=?, issued_at=?, due_date=?,
         payment_status=?, pod_verified=?, notes=?, customer_address=?, customer_vat_number=?,
         supplier_name=?, supplier_address=?, supplier_vat_number=?, service_description=?, supply_date=?,
         net_amount_gbp=?, vat_rate=?, vat_amount_gbp=?, purchase_order_ref=?, payment_terms=?, bank_details=?,
         vat_treatment=?,
         sent_at=CASE WHEN ? IN ('sent','pending','overdue') AND sent_at IS NULL THEN NOW() ELSE sent_at END,
         held_from=?, paid_at=IF(?='paid', COALESCE(paid_at, NOW()), NULL)
       WHERE id=? AND deleted_at IS NULL`,
      [
        invoice_no.trim().toUpperCase(),
        trip_id || null,
        client_name.trim(),
        grossAmount,
        issued_at,
        due_date,
        status,
        pod_verified ? 1 : 0,
        notes || null,
        customer_address || null, customer_vat_number || null, supplier_name || "AstraFleet",
        supplier_address || null, supplier_vat_number || null, service_description || null,
        supply_date || issued_at, locked ? existing.net_amount_gbp : netAmount, locked ? existing.vat_rate : vatRate, vatAmount, purchase_order_ref || null,
        payment_terms || null, bank_details || null, locked ? existing.vat_treatment : vat.treatment, status,
        heldFrom(existing, status), status,
        id
      ]
    );

    if (lines !== savedLines) {
      await db.query("DELETE FROM invoice_lines WHERE invoice_id=?", [id]);
      await saveInvoiceLines(id, lines);
    }
    if (pod_verified) for (const jobId of jobsOnInvoice({ trip_id }, lines)) await markPodVerified(req, jobId);

    const after = {
      ...existing,
      invoice_no,
      trip_id: trip_id || null,
      client_name,
      amount_gbp: grossAmount,
      issued_at,
      due_date,
      payment_status: status,
      pod_verified: pod_verified ? 1 : 0,
      notes: notes || null
    };
    await logActivity(req, {
      module: "billing",
      action: "update",
      entityType: "invoice",
      entityId: id,
      entityLabel: invoice_no,
      details: {
        client_name,
        amount_gbp: grossAmount,
        due_date,
        payment_status: status,
        changes: buildChangeSet(existing, after, ["invoice_no", "trip_id", "client_name", "amount_gbp", "issued_at", "due_date", "payment_status", "pod_verified", "notes"])
      }
    });

    res.json({ message: checked.reopened ? `Invoice updated. ${fmtAmount(grossAmount - received)} is still owed, so it is open again.` : "Invoice updated.", status });
  } catch (error) {
    if (error.code === "ER_DUP_ENTRY") {
      return res.status(409).json({ field: "invoice_no", message: `Invoice number ${String(req.body?.invoice_no || "").trim() || "that"} is already used. Use the next number, or restore the deleted invoice from the activity report.` });
    }
    res.status(500).json({ message: "Invoice update error", error: error.message });
  }
};

// Remembered while an invoice is on hold, forgotten when the hold ends.
function heldFrom(invoice, nextStatus) {
  if (nextStatus !== "hold") return null;
  return invoice.payment_status === "hold" ? invoice.held_from : invoice.payment_status;
}

exports.updateInvoiceStatus = async (req, res) => {
  try {
    await ensureInvoiceComplianceSchema();
    const { id } = req.params;
    const { pod_verified } = req.body;
    let { payment_status } = req.body;
    const valid = ["draft", "sent", "pending", "overdue", "paid", "hold"];
    // "release" ends a hold: the invoice goes back to what it was before.
    if (payment_status && payment_status !== "release" && !valid.includes(payment_status)) {
      return res.status(400).json({ message: "Invalid payment status." });
    }

    const [[invoice]] = await db.query(
      `SELECT id, invoice_no, trip_id, payment_status, held_from, sent_at, amount_gbp, due_date, pod_verified, customer_address, supplier_name,
              supplier_address, supplier_vat_number, service_description, supply_date, vat_rate
       FROM invoices WHERE id = ? AND deleted_at IS NULL`,
      [id]
    );
    if (!invoice) return res.status(404).json({ message: "Invoice not found." });

    const { settled: received } = await moneyOn(db, id);
    const released = payment_status === "release";
    if (released) {
      if (invoice.payment_status !== "hold") return res.status(409).json({ message: "This invoice is not on hold." });
      payment_status = received > 0 ? "pending" : invoice.held_from || (invoice.sent_at ? "sent" : "pending");
    }
    if (payment_status) {
      const checked = invoiceStatusWithMoney(invoice, payment_status, Number(invoice.amount_gbp), received);
      if (checked.error) return res.status(409).json(checked.error);
      payment_status = checked.status;
    }
    const nextStatus = payment_status || invoice.payment_status;
    const nextPod = typeof pod_verified === "boolean" ? pod_verified : Boolean(invoice.pod_verified);
    const goingOut = ["sent", "pending", "overdue"].includes(nextStatus) && payment_status && !released;
    if (nextStatus === "draft" && payment_status && isLocked(invoice)) {
      return res.status(409).json({ message: `${invoice.invoice_no} has been sent, so it cannot go back to draft. To correct it, give a credit note and make a new invoice.` });
    }
    if (goingOut && nextStatus === "overdue" && rawDate(invoice.due_date) >= ukDateKey()) {
      return res.status(409).json({ message: `This invoice is due on ${fmtDate(invoice.due_date)}, so it is not overdue yet. It turns overdue by itself.` });
    }
    if (goingOut) {
      const missing = [["customer_address", "the customer's billing address"], ["supplier_name", "your company name"], ["supplier_address", "your company address"], ["service_description", "a description of the work"], ["supply_date", "the supply date"]]
        .filter(([key]) => !String(invoice[key] || "").trim()).map(([, label]) => label);
      if (Number(invoice.vat_rate || 0) > 0 && !invoice.supplier_vat_number) missing.push("your VAT number");
      if (missing.length) return res.status(400).json({ code: "INCOMPLETE", message: `Before this invoice can go out, open Edit invoice and add ${missing.join(", ")}.` });
    }
    if (nextStatus === "paid") {
      if (invoice.payment_status !== "paid" && Number(invoice.amount_gbp) - received > 0.009) {
        return res.status(400).json({ field: "payment_status", message: "Record the full payment with its date and reference before marking this invoice paid." });
      }
    }

    await db.query(
      `UPDATE invoices SET payment_status=?, pod_verified=?,
         sent_at=CASE WHEN ? IN ('sent','pending','overdue') AND sent_at IS NULL THEN NOW() ELSE sent_at END,
         paid_at=CASE WHEN ?='paid' THEN COALESCE(paid_at, NOW()) ELSE NULL END, held_from=?
       WHERE id=? AND deleted_at IS NULL`,
      [nextStatus, nextPod ? 1 : 0, nextStatus, nextStatus, heldFrom(invoice, nextStatus), id]
    );

    if (nextPod) {
      const [lines] = await db.query("SELECT trip_id FROM invoice_lines WHERE invoice_id=?", [id]);
      for (const jobId of jobsOnInvoice(invoice, lines)) await markPodVerified(req, jobId);
    }

    await logActivity(req, {
      module: "billing",
      action: "status_update",
      entityType: "invoice",
      entityId: id,
      entityLabel: invoice.invoice_no,
      details: { payment_status: nextStatus, pod_verified: nextPod, changes: buildChangeSet(invoice, { ...invoice, payment_status: nextStatus, pod_verified: nextPod ? 1 : 0 }, ["payment_status", "pod_verified"]) }
    });

    res.json({ message: "Invoice status updated." });
  } catch (error) {
    res.status(500).json({ message: "Invoice status update error", error: error.message });
  }
};

exports.recordInvoicePayment = async (req, res) => {
  try {
    await ensureInvoiceComplianceSchema();
    const { id } = req.params;
    const { payment_date, amount_gbp, payment_method, payment_reference, notes } = req.body;
    const amount = pounds(amount_gbp);
    const validMethods = ["bank_transfer", "card", "cash", "cheque", "direct_debit", "other"];
    if (!payment_date) return res.status(400).json({ field: "payment_date", message: "Enter the date the payment was received." });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(payment_date)) || Number.isNaN(Date.parse(`${payment_date}T12:00:00Z`))) {
      return res.status(400).json({ field: "payment_date", message: "Enter the payment date as a real date." });
    }
    if (String(payment_date) > ukDateKey()) {
      return res.status(400).json({ field: "payment_date", message: "The payment date is in the future. Record a payment on or after the day the money arrives." });
    }
    if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ field: "amount_gbp", message: "Enter the amount received in pounds. It must be more than £0." });
    if (!String(payment_reference || "").trim()) return res.status(400).json({ field: "payment_reference", message: "Enter the payment reference from the bank statement." });
    if (!validMethods.includes(payment_method || "bank_transfer")) {
      return res.status(400).json({ message: "Invalid payment method." });
    }
    const [[invoice]] = await db.query(
      `SELECT i.id, i.invoice_no, i.amount_gbp, i.payment_status, i.issued_at, COALESCE(m.settled, 0) AS paid_amount
       FROM invoices i LEFT JOIN ${MONEY_SQL} m ON m.invoice_id=i.id
       WHERE i.id=? AND i.deleted_at IS NULL`,
      [id]
    );
    if (!invoice) return res.status(404).json({ message: "Invoice not found." });
    if (invoice.payment_status === "draft") return res.status(409).json({ message: "This invoice is still a draft. Send it first, then record its payment." });
    const issued = rawDate(invoice.issued_at);
    if (issued && payment_date < yearsFrom(issued, -1)) {
      return res.status(400).json({ field: "payment_date", message: `The payment date is more than a year before the invoice (${fmtDate(invoice.issued_at)}). Check the year.` });
    }
    const balance = invoice.payment_status === "paid" ? 0 : pounds(Number(invoice.amount_gbp) - Number(invoice.paid_amount || 0));
    if (amount - balance > 0.009) {
      return res.status(400).json({ message: `Payment exceeds the outstanding balance of ${fmtAmount(balance)}.` });
    }
    await db.query(
      `INSERT INTO invoice_payments
       (invoice_id, payment_date, amount_gbp, payment_method, payment_reference, notes)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [id, payment_date, amount, payment_method || "bank_transfer", String(payment_reference).trim(), notes || null]
    );
    const paidInFull = Math.abs(balance - amount) < 0.01;
    await db.query(
      `UPDATE invoices SET payment_status=?, paid_at=CASE WHEN ? THEN NOW() ELSE NULL END
       WHERE id=?`,
      // A part payment does not end a hold.
      [paidInFull ? "paid" : invoice.payment_status === "hold" ? "hold" : "pending", paidInFull ? 1 : 0, id]
    );
    await logActivity(req, {
      module: "billing",
      action: "payment_recorded",
      entityType: "invoice",
      entityId: id,
      entityLabel: invoice.invoice_no,
      details: { amount_gbp: amount, payment_date, payment_method: payment_method || "bank_transfer", payment_reference, paid_in_full: paidInFull }
    });
    res.status(201).json({ message: paidInFull ? "Payment recorded. Invoice is paid." : "Part payment recorded.", paidInFull });
  } catch (error) {
    if (error.code === "ER_DUP_ENTRY") {
      return res.status(409).json({ message: "This payment reference is already recorded for the invoice." });
    }
    res.status(500).json({ message: "Invoice payment error", error: error.message });
  }
};

// Takes a wrongly recorded payment off again. What was removed, by whom and why stays in the activity report.
exports.removeInvoicePayment = async (req, res) => {
  try {
    await ensureInvoiceComplianceSchema();
    const { id, paymentId } = req.params;
    const reasonCheck = requireDeleteReason(req);
    if (!reasonCheck.ok) return res.status(400).json({ message: reasonCheck.message });
    const [[payment]] = await db.query(
      `SELECT p.*, i.invoice_no, i.payment_status FROM invoice_payments p
       JOIN invoices i ON i.id=p.invoice_id AND i.deleted_at IS NULL
       WHERE p.id=? AND p.invoice_id=?`,
      [paymentId, id]
    );
    if (!payment) return res.status(404).json({ message: "Payment not found. It may already be removed." });
    await db.query("DELETE FROM invoice_payments WHERE id=?", [payment.id]);
    await db.query("UPDATE invoices SET payment_status=IF(payment_status='paid', 'pending', payment_status), paid_at=NULL WHERE id=?", [id]);
    await markOverdueInvoices();
    await logActivity(req, {
      module: "billing",
      action: "payment_removed",
      entityType: "invoice",
      entityId: id,
      entityLabel: payment.invoice_no,
      reason: reasonCheck.reason,
      reasonCategory: reasonCheck.reasonCategory,
      details: {
        amount_gbp: Number(payment.amount_gbp), payment_date: rawDate(payment.payment_date),
        payment_method: payment.payment_method, payment_reference: payment.payment_reference
      }
    });
    res.json({ message: `Payment of ${fmtAmount(payment.amount_gbp)} removed.` });
  } catch (error) {
    res.status(500).json({ message: "Payment remove error", error: error.message });
  }
};

exports.deleteInvoice = async (req, res) => {
  try {
    await ensureInvoiceComplianceSchema();
    const { id } = req.params;
    const reasonCheck = requireDeleteReason(req);
    if (!reasonCheck.ok) return res.status(400).json({ message: reasonCheck.message });

    const [[invoice]] = await db.query(
      "SELECT id, invoice_no, client_name, amount_gbp, payment_status, held_from FROM invoices WHERE id = ? AND deleted_at IS NULL",
      [id]
    );
    if (!invoice) return res.status(404).json({ message: "Invoice not found." });
    if (isLocked(invoice)) {
      return res.status(409).json({ message: `${invoice.invoice_no} has been sent, so it stays in your records. Use Credit note to cancel what is owed on it. (Test invoices: Settings, Clean database.)` });
    }

    const actor = await getActor(req);
    await db.query(
      "UPDATE invoices SET deleted_at=NOW(), deleted_by=?, delete_reason=? WHERE id = ? AND deleted_at IS NULL",
      [actor.id, reasonCheck.reason, id]
    );
    await logActivity(req, {
      module: "billing",
      action: "delete",
      entityType: "invoice",
      entityId: id,
      entityLabel: invoice.invoice_no,
      reason: reasonCheck.reason,
      reasonCategory: reasonCheck.reasonCategory,
      details: { client_name: invoice.client_name, amount_gbp: invoice.amount_gbp, payment_status: invoice.payment_status }
    });
    res.json({ message: "Invoice deleted." });
  } catch (error) {
    res.status(500).json({ message: "Invoice delete error", error: error.message });
  }
};

// "236206 minutes ago" is unreadable; round to the largest sensible unit.
function humanMinutesAgo(minutes) {
  const m = Math.max(0, Number(minutes) || 0);
  if (m < 60) return `${m} ${m === 1 ? "minute" : "minutes"} ago`;
  if (m < 1440) { const h = Math.floor(m / 60); return `${h} ${h === 1 ? "hour" : "hours"} ago`; }
  const d = Math.floor(m / 1440);
  return `${d} ${d === 1 ? "day" : "days"} ago`;
}

exports.getTracking = async (req, res) => {
  try {
    await ensureDriverOpsSchema();
    await ensureVehicleGpsSchema();

    const [truckRows] = await db.query(
      `SELECT v.id, v.registration_number, v.fleet_code, v.model_name, v.current_location, v.speed_kph, v.status, v.last_ping_at,
              v.gps_latitude, v.gps_longitude, v.gps_accuracy_m,
              t.id AS trip_id, t.trip_code, t.eta, t.planned_departure, t.dispatch_status, t.driver_job_status, t.failed_delivery_reason,
              d.full_name as driver_name,
              tr.trailer_code, tr.registration_number AS trailer_reg,
              EXISTS (SELECT 1 FROM trips f INNER JOIN driver_job_status_events e ON e.trip_id = f.id AND e.status = 'delivered'
                      WHERE f.vehicle_id = v.id AND f.dispatch_status = 'completed' AND e.created_at >= NOW() - INTERVAL 12 HOUR) AS just_finished
       FROM vehicles v
       LEFT JOIN trips t ON t.id = ${JOB_OF_TRUCK_SQL}
       LEFT JOIN drivers d ON t.driver_id = d.id
       LEFT JOIN trailers tr ON t.trailer_id = tr.id
       ORDER BY FIELD(v.status, 'in_transit','planned','available','stopped','maintenance'),
                v.last_ping_at DESC, v.registration_number ASC`
    );
    const [exceptionRows] = await db.query(
      `SELECT title, description, severity FROM control_room_alerts
       WHERE module_name='tracking' AND alert_status='open' LIMIT 6`
    );

    const vTone = { in_transit: "success", available: "success", planned: "neutral", maintenance: "danger", stopped: "danger" };
    // The next place each truck is going to, not always Drop 1.
    const arrivals = await require("./jobController").nextArrivals(truckRows.map(r => r.trip_id));
    // Asked for all trucks together; what is not known within a moment shows at the next refresh.
    const gpsTimes = new Map();
    await within(Promise.all(truckRows.map(async r => {
      const truck = describeTruck(r), next = arrivals.get(Number(r.trip_id));
      const [arrival, place] = await Promise.all([
        next?.address && (truck.onDuty || (truck.dueToday && truck.speed >= 5)) ? gpsArrival(r, truck, next.address) : null,
        nameTruckPlace(r).catch(() => null)
      ]);
      if (arrival) gpsTimes.set(r.id, arrival);
      if (place) r.current_location = place;
    })), 1500).catch(() => null);
    const trackingRows = truckRows.map(r => {
      const planned = arrivals.get(Number(r.trip_id));
      const next = planned && chooseArrival(planned, gpsTimes.get(r.id));
      const etaRisk = Boolean(next?.passed && ["active", "loading"].includes(r.dispatch_status));
      const truck = describeTruck(r);
      return {
        ...r,
        eta: next ? next.eta : r.eta,
        eta_label: next?.label || "",
        eta_basis: next?.basis || "",
        eta_miles: next?.miles ?? null,
        eta_planned: next?.planned || null,
        eta_late_mins: next?.lateMins > 0 ? next.lateMins : null,
        ping_minutes: truck.mins,
        stale_ping: truck.stale,
        eta_risk: etaRisk,
        has_gps: truck.hasGps,
        speed_now: truck.speed,
        overspeed: truck.overspeed,
        on_duty: truck.onDuty,
        // Its position matters now: on a job, or the collection time of today's job has come.
        gps_needed: truck.onDuty || (truck.dueToday && r.planned_departure && new Date(r.planned_departure) <= new Date()),
        movement_state: truck.state
      };
    });
    const trackingFleet = await fleetCounts(db);
    const counts = {
      total: trackingRows.length,
      on_duty: trackingRows.filter(r => r.on_duty).length,
      moving: trackingRows.filter(r => r.movement_state === "Moving").length,
      moving_without_duty: trackingRows.filter(r => r.movement_state === "Moving Without Duty").length,
      stopped_on_duty: trackingRows.filter(r => r.movement_state === "Stopped On Duty").length,
      assigned: trackingRows.filter(r => r.movement_state === "Assigned").length,
      // Same numbers as Overview and Vehicles (utils/fleetCounts.js): free = available, road-legal, no open job.
      available: trackingFleet.free,
      off_road: trackingFleet.offRoad,
      tracking_offline: trackingRows.filter(r => r.movement_state === "Tracking Offline").length
    };

    res.json({
      header: {
        badge: "GPS / live tracking",
        title: "Truck positions, ETA and last ping",
        description: "Give admins visibility into every active truck's location, speed, ETA, and last ping."
      },
      highlights: [
        "Live status for all vehicles, including location, speed, and last ping, is shown on one board.",
        "Stale ping and ETA risk exceptions instantly alert the tracking desk.",
        "Stopped and maintenance trucks are tracked in the offline count."
      ],
      operationalSummary: [
        { key: "all", label: "Total Fleet", value: counts.total, detail: "Registered Trucks", tone: "neutral" },
        { key: "duty", label: "On Duty", value: counts.on_duty, detail: "Active Or Loading", tone: "primary" },
        { key: "moving", label: "Moving", value: counts.moving, detail: "Fresh GPS, Driving", tone: "success" },
        { key: "unauthorised", label: "Moving Without Duty", value: counts.moving_without_duty, detail: "Movement Without Active Job", tone: "danger" },
        { key: "stopped", label: "Stopped On Duty", value: counts.stopped_on_duty, detail: "Active Duty At Low Speed", tone: "warning" },
        { key: "assigned", label: "Assigned", value: counts.assigned, detail: "Planned Duty", tone: "neutral" },
        { key: "available", label: "Available", value: counts.available, detail: "Ready For Dispatch", tone: "success" },
        { key: "offroad", label: "Off Road", value: counts.off_road, detail: "Stopped Or Maintenance", tone: "danger" },
        { key: "offline", label: "Tracking Offline", value: counts.tracking_offline, detail: "Missing Or Stale GPS", tone: "danger" }
      ],
      gpsHealth: [
        { label: "GPS Online", value: trackingRows.filter(r => r.has_gps && !r.stale_ping).length, description: "Fresh Location Markers.", change: "15 Min Window", tone: "success" },
        { label: "Stale Pings", value: trackingRows.filter(r => r.stale_ping).length, description: "No Fresh Driver Update.", change: "Needs Check", tone: "warning" },
        { label: "No GPS Marker", value: trackingRows.filter(r => !r.has_gps).length, description: "Location Permission Or Device Missing.", change: "GPS Gap", tone: "danger" },
        { label: "ETA / Speed Risk", value: trackingRows.filter(r => r.eta_risk || r.overspeed).length, description: "Late ETA Or Speed Above 56 mph.", change: "Ops Review", tone: "danger" }
      ],
      trucks: trackingRows.map(r => {
        return {
          id: r.id,
          truck: r.registration_number,
          fleetCode: r.fleet_code,
          model: r.model_name,
          trailerCode: r.trailer_code || null,
          trailerReg: r.trailer_reg || null,
          driver: r.driver_name || "Unassigned",
          location: r.current_location || "Location unknown",
          latitude: r.gps_latitude != null ? Number(r.gps_latitude) : null,
          longitude: r.gps_longitude != null ? Number(r.gps_longitude) : null,
          accuracy: r.gps_accuracy_m != null ? Number(r.gps_accuracy_m) : null,
          accuracyLabel: r.gps_accuracy_m != null ? `±${Math.round(Number(r.gps_accuracy_m))} m` : "Accuracy unknown",
          speedMph: r.speed_now == null ? null : toMph(r.speed_now),
          speed: r.speed_now == null ? "—" : `${toMph(r.speed_now)} mph`,
          free: trackingFleet.freeIds.has(Number(r.id)),
          note: r.ping_minutes != null ? `Last ping ${r.ping_minutes} min ago` : "No ping data",
          lastPingMinutes: r.ping_minutes,
          stale: r.stale_ping,
          hasGps: r.has_gps,
          overspeed: r.overspeed,
          tripId: r.trip_id,
          tripCode: r.trip_code,
          eta: fmtDayTime(r.eta),
          etaRaw: rawDateTime(r.eta),
          etaLabel: r.eta_label,
          plannedDeparture: r.planned_departure ? fmtDateTime(r.planned_departure) : "—",
          etaRisk: r.eta_risk,
          etaBasis: r.eta_basis,
          etaMiles: r.eta_miles,
          onDuty: r.on_duty,
          movementState: r.movement_state,
          driverJobStatus: r.driver_name ? driverStatusDisplay(r.driver_job_status) : "No driver",
          failedDeliveryReason: r.failed_delivery_reason || "",
          status: r.status.replace("_", " "),
          rawStatus: r.status,
          tone: vTone[r.status] || "neutral"
        };
      }),
      exceptions: [
        ...trackingRows
          .filter(r => r.movement_state === "Moving Without Duty")
          .map(r => ({
            title: `${r.registration_number} is moving without a job`,
            description: `${toMph(r.speed_now)} mph now, but it is on no job. Check who is driving it.`,
            tone: "danger",
            vehicleId: r.id
          })),
        ...trackingRows
          .filter(r => r.driver_job_status === "failed_delivery" || r.driver_job_status === "declined")
          .map(r => ({
            title: r.driver_job_status === "declined"
              ? `${r.registration_number}: driver declined the job`
              : `${r.registration_number}: delivery failed`,
            description: [r.trip_code, r.failed_delivery_reason || "No reason given"].filter(Boolean).join(" · "),
            tone: "danger",
            vehicleId: r.id
          })),
        // Late and speeding are separate alerts: a late truck that is also speeding shows both.
        ...trackingRows
          .filter(r => r.eta_risk)
          .map(r => ({
            title: `${r.registration_number} is late${r.eta_label ? ` for ${r.eta_label}` : ""}`,
            description: `${r.eta_late_mins != null ? `Planned ${fmtDayTime(r.eta_planned)}, ${r.eta_basis === "gps" ? "by GPS it arrives" : "the driver says"} ${fmtDayTime(r.eta)}` : `Was due ${fmtDayTime(r.eta)}`} · ${r.driver_name || "No driver"}`,
            tone: "danger",
            vehicleId: r.id
          })),
        ...trackingRows
          .filter(r => r.overspeed)
          .map(r => ({
            title: `${r.registration_number} is over 56 mph`,
            description: `${toMph(r.speed_now)} mph now · ${r.driver_name || "No driver"}`,
            tone: "danger",
            vehicleId: r.id
          })),
        // Only trucks whose position matters now; a parked truck without GPS is not a problem.
        ...trackingRows
          .filter(r => r.stale_ping && r.gps_needed)
          .map(r => ({
            title: `${r.registration_number}: no live GPS`,
            description: `${r.last_ping_at ? `Last position ${humanMinutesAgo(r.ping_minutes)}` : "No position yet"} · ${r.driver_name || "No driver"}`,
            tone: "warning",
            vehicleId: r.id
          })),
        ...exceptionRows.map(r => ({
        title: r.title,
        description: r.description,
        tone: severityTone(r.severity)
        }))
      ]
    });
  } catch (error) {
    res.status(500).json({ message: "Tracking data error", error: error.message });
  }
};

exports.getTrackingVehicleById = async (req, res) => {
  try {
    await ensureVehicleGpsSchema();

    const { id } = req.params;
    const [[vehicle]] = await db.query(
      `SELECT v.*,
              t.id AS trip_id, t.trip_code, t.dispatch_status, t.planned_departure, t.eta, t.dock_window, t.pickup_address, t.drop_address,
              r.origin_hub, r.destination_hub,
              d.full_name AS driver_name, d.phone AS driver_phone
       FROM vehicles v
       LEFT JOIN trips t ON t.id = ${JOB_OF_TRUCK_SQL}
       LEFT JOIN routes r ON r.id = t.route_id
       LEFT JOIN drivers d ON d.id = t.driver_id
       WHERE v.id = ?`,
      [id]
    );

    if (!vehicle) return res.status(404).json({ message: "Vehicle not found." });

    const truck = describeTruck(vehicle);
    const mins = truck.mins;
    const planned = (await require("./jobController").nextArrivals([vehicle.trip_id])).get(Number(vehicle.trip_id));
    const [arrival, place] = await Promise.all([
      planned?.address && (truck.onDuty || (truck.dueToday && truck.speed >= 5)) ? within(gpsArrival(vehicle, truck, planned.address), 4000) : null,
      within(nameTruckPlace(vehicle).catch(() => null), 4000)
    ]);
    const next = planned && chooseArrival(planned, arrival);
    if (place) vehicle.current_location = place;
    const from = vehicle.pickup_address || vehicle.origin_hub, to = vehicle.drop_address || vehicle.destination_hub;
    const tone = { available: "success", planned: "neutral", in_transit: "success", maintenance: "danger", stopped: "danger" };

    res.json({
      id: vehicle.id,
      registrationNumber: vehicle.registration_number,
      fleetCode: vehicle.fleet_code,
      modelName: vehicle.model_name,
      truckType: vehicle.truck_type,
      status: vehicle.status,
      statusLabel: vehicle.status.replace("_", " "),
      tone: tone[vehicle.status] || "neutral",
      currentLocation: vehicle.current_location || "",
      latitude: vehicle.gps_latitude != null ? Number(vehicle.gps_latitude) : null,
      longitude: vehicle.gps_longitude != null ? Number(vehicle.gps_longitude) : null,
      accuracy: vehicle.gps_accuracy_m != null ? Number(vehicle.gps_accuracy_m) : null,
      accuracyLabel: vehicle.gps_accuracy_m != null ? `±${Math.round(Number(vehicle.gps_accuracy_m))} m` : "Accuracy unknown",
      speed: truck.speed == null ? "—" : `${toMph(truck.speed)} mph`,
      lastPingAt: vehicle.last_ping_at ? fmtDateTime(vehicle.last_ping_at) : "Never",
      lastPingAtRaw: rawDateTime(vehicle.last_ping_at),
      lastPingMinutes: mins,
      stale: truck.stale,
      trip: vehicle.trip_id ? {
        id: vehicle.trip_id,
        code: vehicle.trip_code,
        status: vehicle.dispatch_status,
        lane: from && to ? `${from} → ${to}` : "No addresses yet",
        departure: fmtDateTime(vehicle.planned_departure),
        eta: fmtDayTime(next ? next.eta : vehicle.eta),
        etaLabel: next?.label || "",
        etaBasis: next?.basis || "",
        etaMiles: next?.miles ?? null,
        etaLate: Boolean(next?.lateMins != null && next.passed),
        dockWindow: vehicle.dock_window || "—"
      } : null,
      driver: vehicle.driver_name ? {
        name: vehicle.driver_name,
        phone: vehicle.driver_phone
      } : null,
      form: {
        current_location: vehicle.current_location || "",
        speed_kph: vehicle.speed_kph || 0,
        status: vehicle.status,
        gps_latitude: vehicle.gps_latitude || "",
        gps_longitude: vehicle.gps_longitude || "",
        gps_accuracy_m: vehicle.gps_accuracy_m || ""
      }
    });
  } catch (error) {
    res.status(500).json({ message: "Tracking vehicle detail error", error: error.message });
  }
};

// GET /api/admin/tracking/vehicles/:id/route: the stops of the job this truck is on, for the map.
exports.getTrackingVehicleRoute = async (req, res) => {
  try {
    const [[truck]] = await db.query(`SELECT v.id, ${JOB_OF_TRUCK_SQL} AS trip_id FROM vehicles v WHERE v.id = ?`, [req.params.id]);
    if (!truck) return res.status(404).json({ message: "Vehicle not found." });
    const route = truck.trip_id ? await require("./jobController").routeMapFor(truck.trip_id) : null;
    res.json({ jobId: truck.trip_id || null, points: route?.points || [], legs: route?.legs || [] });
  } catch {
    res.status(500).json({ message: "The stops could not be loaded." });
  }
};

// GET /api/admin/tracking/vehicles/:id/path: the road already driven on that job, by GPS.
exports.getTrackingVehiclePath = async (req, res) => {
  try {
    const [[truck]] = await db.query(`SELECT v.id, ${JOB_OF_TRUCK_SQL} AS trip_id FROM vehicles v WHERE v.id = ?`, [req.params.id]);
    if (!truck) return res.status(404).json({ message: "Vehicle not found." });
    res.json({ jobId: truck.trip_id || null, path: await drivenPath(truck.trip_id) });
  } catch {
    res.status(500).json({ message: "The road driven could not be loaded." });
  }
};

// Partial update: only fields present in the body change. Quick status buttons used to resend the page's
// cached location/speed/GPS, overwriting a fresher driver ping that arrived after the page loaded.
// last_ping_at moves only when a new position (not only a place name) is supplied with mark_ping_now, so a status change can
// no longer make a stale truck look live.
exports.updateTrackingVehicle = async (req, res) => {
  try {
    const { id } = req.params;
    const body = req.body || {};
    const has = key => Object.prototype.hasOwnProperty.call(body, key);
    const valid = ["available", "planned", "in_transit", "maintenance", "stopped"];
    if (has("status") && !valid.includes(body.status)) {
      return res.status(400).json({ message: "Invalid vehicle status." });
    }
    const toNumber = value => (value !== "" && value != null ? Number(value) : null);
    const speed = has("speed_kph") ? Number(body.speed_kph ?? 0) : null;
    const latitude = has("gps_latitude") ? toNumber(body.gps_latitude) : null;
    const longitude = has("gps_longitude") ? toNumber(body.gps_longitude) : null;
    const accuracy = has("gps_accuracy_m") ? toNumber(body.gps_accuracy_m) : null;
    if (has("speed_kph") && (!Number.isFinite(speed) || speed < 0 || speed > 200)) {
      return res.status(400).json({ message: "Speed must be between 0 and 200 km/h." });
    }
    if ((latitude != null && (!Number.isFinite(latitude) || latitude < -90 || latitude > 90))
      || (longitude != null && (!Number.isFinite(longitude) || longitude < -180 || longitude > 180))) {
      return res.status(400).json({ message: "GPS latitude or longitude is invalid." });
    }
    if ((latitude == null) !== (longitude == null) && (has("gps_latitude") || has("gps_longitude"))) {
      return res.status(400).json({ message: "Enter both latitude and longitude, or leave both empty." });
    }
    if (accuracy != null && (!Number.isFinite(accuracy) || accuracy < 0)) {
      return res.status(400).json({ message: "GPS accuracy cannot be negative." });
    }

    const [[vehicle]] = await db.query(
      `SELECT id, registration_number, current_location, speed_kph, status,
              gps_latitude, gps_longitude, gps_accuracy_m, last_ping_at
       FROM vehicles WHERE id = ?`,
      [id]
    );
    if (!vehicle) return res.status(404).json({ message: "Vehicle not found." });

    if (has("status")) {
      const blocked = await manualVehicleStatusBlock(db, id, body.status);
      if (blocked) return res.status(409).json({ message: blocked });
    }

    const next = { ...vehicle };
    if (has("current_location")) next.current_location = String(body.current_location || "").trim() || null;
    if (has("speed_kph")) next.speed_kph = speed;
    if (has("status")) next.status = body.status;
    if (has("gps_latitude") || has("gps_longitude")) {
      next.gps_latitude = latitude;
      next.gps_longitude = longitude;
    }
    if (has("gps_accuracy_m")) next.gps_accuracy_m = accuracy;
    const positionSupplied = next.gps_latitude != null
      && (Number(next.gps_latitude) !== Number(vehicle.gps_latitude ?? NaN) || Number(next.gps_longitude) !== Number(vehicle.gps_longitude ?? NaN));
    const markPing = Boolean(body.mark_ping_now) && positionSupplied;
    // The place of the old position does not belong to the new one.
    if (positionSupplied && !has("current_location")) next.current_location = gpsLabel({ latitude: Number(next.gps_latitude), longitude: Number(next.gps_longitude) }, next.gps_accuracy_m);

    await db.query(
      `UPDATE vehicles SET current_location=?, speed_kph=?, status=?, gps_latitude=?, gps_longitude=?,
         gps_accuracy_m=?, last_ping_at=${markPing ? "NOW()" : "last_ping_at"}
       WHERE id=?`,
      [next.current_location, next.speed_kph, next.status, next.gps_latitude, next.gps_longitude, next.gps_accuracy_m, id]
    );

    await logActivity(req, {
      module: "tracking",
      action: "update",
      entityType: "vehicle_tracking",
      entityId: id,
      entityLabel: vehicle.registration_number,
      details: {
        changes: buildChangeSet(vehicle, next, ["current_location", "speed_kph", "status", "gps_latitude", "gps_longitude", "gps_accuracy_m"]),
        manualPing: markPing
      }
    });
    await within(nameTruckPlace({ ...next, id: Number(id) }).catch(() => null), 2000);
    emitDriverLocationUpdate({ vehicleId: Number(id), source: "admin-manual-update" });
    res.json({ message: "Tracking updated." });
  } catch (error) {
    res.status(500).json({ message: "Tracking update error", error: error.message });
  }
};

exports.getAlerts = async (req, res) => {
  try {
    await ensureDriverOpsSchema();
    await ensureAlertWorkflowSchema();

    const [[counts]] = await db.query(
      `SELECT COUNT(*) as total,
        COALESCE(SUM(severity='critical'), 0) as critical,
        COALESCE(SUM(severity='high'), 0) as high,
        COALESCE(SUM(alert_status='open'), 0) as open,
        COALESCE(SUM(alert_status='watch'), 0) as watch,
        COALESCE(SUM(alert_status='resolved'), 0) as resolved
       FROM control_room_alerts`
    );
    const [alertRows] = await db.query(
      `SELECT id, alert_code, module_name, title, description, severity, alert_status,
              owner_name, trip_id, driver_id, vehicle_id, resolution_note,
              acknowledged_at, resolved_at, updated_at, created_at
       FROM control_room_alerts
       ORDER BY alert_status='resolved' ASC,
                FIELD(severity,'critical','high','medium','low'),
                created_at DESC
       LIMIT 40`
    );
    const persistedAlerts = alertRows.map(r => ({
      id: r.id,
      code: r.alert_code,
      module: r.module_name,
      title: r.title,
      description: cleanAlertCopy(r.description),
      status: r.alert_status,
      owner: r.owner_name || "Unassigned",
      tone: severityTone(r.severity),
      severity: r.severity,
      tripId: r.trip_id,
      driverId: r.driver_id,
      vehicleId: r.vehicle_id,
      created: fmtDateTime(r.created_at),
      updated: fmtDateTime(r.updated_at || r.created_at),
      acknowledgedAt: fmtDateTime(r.acknowledged_at),
      resolvedAt: fmtDateTime(r.resolved_at),
      resolutionNote: r.resolution_note || "",
      source: "Control room"
    }));
    // Live alerts are the same red (and defect) items the notification banner counts: an item is
    // open until someone acknowledges it in Notifications, then it shows as being handled.
    const notifications = await notificationsForUser(req);
    const moduleBySource = {
      "Delivery exception": "trips", "Fleet defect": "vehicles", "Live tracking": "tracking",
      Billing: "billing", "Employee access": "employees", "Audit log": "audit"
    };
    const liveAlerts = notifications
      .filter(item => item.type === "danger" || item.source === "Fleet defect")
      .map(item => ({
        id: null,
        notificationId: item.id,
        code: String(item.id).toUpperCase(),
        module: moduleBySource[item.source] || "compliance",
        title: item.title,
        description: item.body,
        tone: item.type === "danger" ? "danger" : "warning",
        severity: item.type === "danger" ? "critical" : "medium",
        status: item.acknowledged ? "watch" : "open",
        owner: item.acknowledged ? "Acknowledged" : "Unassigned",
        link: item.link || "",
        created: item.createdAt ? fmtDateTime(item.createdAt) : "Live",
        source: item.source || "Live feed"
      }));
    const allAlerts = [...liveAlerts, ...persistedAlerts];
    const openAlerts = allAlerts.filter(item => item.status === "open");
    const resolutionRows = persistedAlerts.filter(item => item.status === "watch");
    const resolvedRows = persistedAlerts.filter(item => item.status === "resolved").slice(0, 6);
    const openCritical = openAlerts.filter(item => item.severity === "critical").length;

    res.json({
      header: {
        badge: "Control room alerts",
        title: "Delay, breakdown and compliance escalations",
        description: "Monitor live exceptions, assign ownership, and close the loop on operational escalations."
      },
      highlights: [
        "Critical driver, vehicle, billing, finance, and tracking exceptions are prioritized automatically.",
        "Watch items stay assigned to an owner until the desk marks them resolved.",
        "Every alert keeps context links so admins can jump back to the affected job or vehicle."
      ],
      // Four plain boxes. "Critical" counts exactly what the red banner counts.
      stats: [
        { label: "Critical", value: openCritical, description: "Not acknowledged yet. Act now.", tone: openCritical ? "danger" : "success", filter: { severity: "critical", status: "open" } },
        { label: "Open", value: openAlerts.length, description: "Nobody has picked these up.", tone: openAlerts.length ? "warning" : "success", filter: { status: "open" } },
        { label: "Being handled", value: allAlerts.filter(item => item.status === "watch").length, description: "Someone owns these.", tone: "neutral", filter: { status: "watch" } },
        { label: "Resolved", value: Number(counts.resolved), description: "Closed with a note.", tone: "success", filter: { status: "resolved" } }
      ],
      operations: [],
      alerts: openAlerts.slice(0, 14),
      resolutions: resolutionRows.map(r => ({
        id: r.id,
        reference: r.code,
        owner: r.owner,
        action: r.title,
        note: r.description,
        status: r.status,
        module: r.module,
        severity: r.severity,
        tripId: r.tripId,
        vehicleId: r.vehicleId,
        tone: r.tone
      })),
      resolved: resolvedRows,
      allAlerts
    });
  } catch (error) {
    res.status(500).json({ message: "Alerts data error", error: error.message });
  }
};

exports.updateAlertStatus = async (req, res) => {
  try {
    await ensureAlertWorkflowSchema();
    const { id } = req.params;
    const { alert_status, owner_name, resolution_note } = req.body;
    const validStatuses = ["open", "watch", "resolved"];
    if (!validStatuses.includes(alert_status)) {
      return res.status(400).json({ message: "Invalid alert status." });
    }

    const [[before]] = await db.query("SELECT * FROM control_room_alerts WHERE id=?", [id]);
    if (!before) return res.status(404).json({ message: "Alert not found." });
    const nextOwner = String(owner_name ?? before.owner_name ?? "").trim() || null;
    const nextResolutionNote = String(resolution_note ?? before.resolution_note ?? "").trim() || null;
    if (alert_status === "watch" && !nextOwner) {
      return res.status(400).json({ message: "Assign an owner before moving an alert to Watch." });
    }
    if (alert_status === "resolved" && (!nextResolutionNote || nextResolutionNote.length < 5)) {
      return res.status(400).json({ message: "Add a resolution note of at least 5 characters before resolving the alert." });
    }

    const [result] = await db.query(
      `UPDATE control_room_alerts
       SET alert_status=?, owner_name=?, resolution_note=?,
           acknowledged_at=CASE WHEN ?='watch' THEN COALESCE(acknowledged_at, NOW()) ELSE acknowledged_at END,
           resolved_at=CASE WHEN ?='resolved' THEN NOW() ELSE NULL END,
           updated_at=NOW()
       WHERE id = ?`,
      [alert_status, nextOwner, nextResolutionNote, alert_status, alert_status, id]
    );
    if (result.affectedRows === 0) return res.status(404).json({ message: "Alert not found." });

    await logActivity(req, {
      module: "alerts",
      action: "status_update",
      entityType: "control_room_alert",
      entityId: id,
      entityLabel: before.alert_code,
      details: {
        alert_status,
        owner_name: nextOwner,
        resolution_note: nextResolutionNote,
        changes: buildChangeSet(before, { ...before, alert_status, owner_name: nextOwner, resolution_note: nextResolutionNote }, ["alert_status", "owner_name", "resolution_note"])
      }
    });
    res.json({ message: "Alert workflow updated.", alert_status });
  } catch (error) {
    res.status(500).json({ message: "Alert update error", error: error.message });
  }
};

exports.getTrips = async (req, res) => {
  try {
    await ensureDriverOpsSchema();
    await ensureTrailerSchema();
    await ensureSoftDeleteSchema();

    const [[counts]] = await db.query(
      `SELECT COUNT(*) as total,
        COALESCE(SUM(dispatch_status IN ('loading','active')), 0) as active,
        COALESCE(SUM(dispatch_status='planned'), 0) as planned,
        COALESCE(SUM(dispatch_status='blocked'), 0) as blocked,
        COALESCE(SUM((driver_id IS NULL OR vehicle_id IS NULL) AND dispatch_status IN ('planned','loading','active')), 0) as assignment_gaps,
        COALESCE(SUM(freight_amount_gbp), 0) as freight_value
       FROM trips
       WHERE deleted_at IS NULL`
    );
    // Same definitions as the Jobs page: a gap is an open job with no driver or no truck; "late" is the
    // Jobs page "Running late" rule.
    const lateIds = await require("./jobController").openJobsRunningLateIds(db);
    counts.eta_risk = lateIds.size;
    const [tripRows] = await db.query(
      `SELECT t.id, t.trip_code, t.client_name, t.dispatch_status, t.dock_window, t.eta, t.planned_departure,
              t.freight_amount_gbp, t.priority_level, t.driver_job_status, t.pickup_address, t.drop_address,
              t.estimated_distance_km, t.vehicle_id, t.trailer_id, t.driver_id,
              r.origin_hub, r.destination_hub, r.distance_km, r.standard_eta_hours,
              v.registration_number,
              tr.trailer_code, tr.registration_number AS trailer_registration,
              d.full_name as driver_name
       FROM trips t
       LEFT JOIN routes r ON t.route_id = r.id
       LEFT JOIN vehicles v ON t.vehicle_id = v.id
       LEFT JOIN trailers tr ON t.trailer_id = tr.id
       LEFT JOIN drivers d ON t.driver_id = d.id
       WHERE t.deleted_at IS NULL
       ORDER BY t.created_at DESC LIMIT 20`
    );
    // Same rules as assignment: an open trip whose truck, trailer or driver is no longer legal is flagged.
    const complianceByTrip = await jobComplianceIssues(db, tripRows.filter(r => ["planned", "loading", "active"].includes(r.dispatch_status)));
    const isLate = r => lateIds.has(Number(r.id));

    const dispatchTone = { active: "success", loading: "warning", blocked: "danger", planned: "neutral", completed: "neutral" };

    const routes = tripRows.map(r => ({
      id: r.id,
      trip: r.trip_code,
      clientName: r.client_name || "Internal dispatch",
      lane: laneLabel(r),
      schedule: r.planned_departure ? `Departure ${fmtDate(r.planned_departure)}` : "Schedule pending",
      departureRaw: rawDateTime(r.planned_departure),
      eta: r.eta ? fmtTime(r.eta) : "—",
      etaRaw: rawDateTime(r.eta),
      etaRisk: isLate(r),
      complianceIssues: complianceByTrip.get(Number(r.id)) || [],
      vehicle: r.registration_number || "Unassigned",
      trailer: r.trailer_registration || r.trailer_code || "No trailer assigned",
      driver: r.driver_name || "Unassigned",
      assignmentGap: isAssignmentGap(r),
      freight: fmtAmount(r.freight_amount_gbp),
      freightValue: Number(r.freight_amount_gbp || 0),
      priority: r.priority_level || "standard",
      driverJobStatus: r.driver_name ? driverStatusDisplay(r.driver_job_status) : "No driver",
      status: r.dispatch_status,
      tone: dispatchTone[r.dispatch_status] || "neutral"
    }));

    const docks = tripRows.filter(r => r.dock_window).map(r => ({
      id: r.id,
      trip: r.trip_code,
      warehouse: r.destination_hub || "TBD",
      window: r.dock_window,
      note: r.eta ? `ETA ${fmtTime(r.eta)}` : "ETA pending",
      etaRisk: isLate(r),
      status: r.dispatch_status === "active" ? "Slot confirmed" : r.dispatch_status === "blocked" ? "On hold" : "Pre-booked",
      tone: dispatchTone[r.dispatch_status] || "neutral"
    }));

    const allocations = tripRows.map(r => ({
      id: r.id,
      vehicle: r.registration_number || "Unassigned",
      trailer: r.trailer_registration || r.trailer_code || "No trailer assigned",
      trip: r.trip_code,
      driver: r.driver_name || "Unassigned",
      note: r.standard_eta_hours ? `${r.trailer_registration || r.trailer_code || "No trailer"} · Est. ${r.standard_eta_hours}h · ${r.distance_km || "—"} km` : r.trailer_registration || r.trailer_code || "Details TBD",
      assignmentGap: isAssignmentGap(r),
      etaRisk: isLate(r),
      status: r.dispatch_status,
      tone: dispatchTone[r.dispatch_status] || "neutral"
    }));

    res.json({
      header: {
        badge: "Trip / route planning",
        title: "Dispatch routes and dock scheduling",
        description: "Run lane planning, dispatch scheduling, dock windows, and vehicle assignments from one workspace."
      },
      highlights: [
        "A full lane-wise view of active and planned trips is available in one place.",
        "Dock windows and warehouse slot conflicts are visible in real time.",
        "The vehicle allocation queue auto-updates with fleet sync."
      ],
      stats: [
        { label: "Total trips", value: counts.total, description: "All trips in system.", change: "Live from database", tone: "neutral" },
        { label: "Active", value: counts.active, description: "Currently on road.", change: "Live from database", tone: "success" },
        { label: "Planned", value: counts.planned, description: "Scheduled, not dispatched.", change: "Live from database", tone: "warning" },
        { label: "Blocked", value: counts.blocked, description: "Trips needing resolution.", change: "Live from database", tone: "danger" }
      ],
      dispatchHealth: [
        { label: "Freight value", value: fmtAmount(counts.freight_value), description: "Total trip value.", change: "GBP", tone: "neutral" },
        { label: "Assignment gaps", value: counts.assignment_gaps, description: "Missing driver, truck, or trailer.", change: "Fleet desk", tone: counts.assignment_gaps ? "danger" : "success" },
        { label: "ETA risk", value: counts.eta_risk, description: "ETA passed on open trips.", change: "Timing watch", tone: counts.eta_risk ? "danger" : "success" },
        { label: "Blocked queue", value: counts.blocked, description: "Trips needing resolution.", change: "Dispatch action", tone: counts.blocked ? "danger" : "success" }
      ],
      routes,
      docks,
      allocations
    });
  } catch (error) {
    res.status(500).json({ message: "Trips data error", error: error.message });
  }
};

exports.getTripFormData = async (req, res) => {
  try {
    await ensureTrailerSchema();
    await ensureSoftDeleteSchema();

    const [drivers] = await db.query(
      `SELECT id, full_name, employee_code, phone, shift_status, compliance_status
       FROM drivers
       WHERE archived_at IS NULL
       ORDER BY shift_status='ready' DESC, full_name ASC`
    );
    const [vehicles] = await db.query(
      `SELECT id, registration_number, fleet_code, model_name, truck_type, status
       FROM vehicles
       ORDER BY status='available' DESC, registration_number ASC`
    );
    const [routes] = await db.query(
      `SELECT id, route_code, origin_hub, destination_hub, distance_km, standard_eta_hours, toll_estimate_gbp
       FROM routes
       WHERE status IN ('planned','approved','active','blocked')
       ORDER BY origin_hub ASC`
    );
    const [trailers] = await db.query(
      `SELECT id, trailer_code, registration_number, trailer_type, capacity_tonnes, status
       FROM trailers
       ORDER BY status='available' DESC, trailer_code ASC`
    );

    // booked_windows: when each one is already booked (forward planning), same as the Jobs form.
    const { openWindows } = require("../utils/scheduleConflicts");
    const withWindows = async (kind, rows) => {
      const windows = await openWindows(db, kind, rows.map((row) => row.id));
      return rows.map((row) => ({ ...row, booked_windows: windows.get(Number(row.id)) || [] }));
    };
    res.json({
      drivers: await withWindows("driver", await annotateDriverBlockers(db, drivers)),
      vehicles: await withWindows("vehicle", await annotateDispatchBlockers(db, "vehicle", vehicles)),
      routes,
      trailers: await withWindows("trailer", await annotateDispatchBlockers(db, "trailer", trailers))
    });
  } catch (error) {
    res.status(500).json({ message: "Form data error", error: error.message });
  }
};

exports.listRoutes = async (_req, res) => {
  try {
    await ensureSoftDeleteSchema();
    const [[counts]] = await db.query(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(status='active'), 0) AS active,
              COALESCE(SUM(status='planned'), 0) AS planned,
              COALESCE(SUM(status='blocked'), 0) AS blocked
       FROM routes`
    );
    const [rows] = await db.query(
      `SELECT r.*, COUNT(t.id) AS trip_count
       FROM routes r
       LEFT JOIN trips t ON t.route_id = r.id AND t.deleted_at IS NULL
       GROUP BY r.id
       ORDER BY r.created_at DESC`
    );

    const statusTone = { draft: "neutral", planned: "warning", approved: "success", active: "success", blocked: "danger" };

    res.json({
      stats: [
        { label: "Total routes", value: counts.total, tone: "neutral" },
        { label: "Active", value: counts.active, tone: "success" },
        { label: "Planned", value: counts.planned, tone: "warning" },
        { label: "Blocked", value: counts.blocked, tone: "danger" }
      ],
      routes: rows.map(r => ({
        id: r.id,
        routeCode: r.route_code,
        originHub: r.origin_hub,
        destinationHub: r.destination_hub,
        distanceKm: r.distance_km,
        tollEstimateGbp: r.toll_estimate_gbp,
        standardEtaHours: r.standard_eta_hours,
        status: r.status,
        tone: statusTone[r.status] || "neutral",
        tripCount: r.trip_count
      }))
    });
  } catch (error) {
    res.status(500).json({ message: "Routes data error", error: error.message });
  }
};

exports.createRoute = async (req, res) => {
  try {
    const {
      route_code,
      origin_hub,
      destination_hub,
      distance_km,
      toll_estimate_gbp,
      standard_eta_hours,
      status
    } = req.body;

    const missingRoute = firstMissing(req.body, [
      ["route_code", "Enter a route code, e.g. MAN-BHX."],
      ["origin_hub", "Enter where the route starts."],
      ["destination_hub", "Enter where the route ends."],
      ["distance_km", "Enter the route distance in km."]
    ]);
    if (missingRoute) return res.status(400).json(missingRoute);

    const [result] = await db.query(
      `INSERT INTO routes
         (route_code, origin_hub, destination_hub, distance_km, toll_estimate_gbp, standard_eta_hours, status)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        route_code,
        origin_hub,
        destination_hub,
        distance_km,
        toll_estimate_gbp || 0,
        standard_eta_hours || 0,
        status || "planned"
      ]
    );

    res.status(201).json({ message: "Route created.", id: result.insertId });
  } catch (error) {
    if (error.code === "ER_DUP_ENTRY") {
      return res.status(409).json({ message: "Route code already exists." });
    }
    res.status(500).json({ message: "Route create error", error: error.message });
  }
};

exports.updateRoute = async (req, res) => {
  try {
    const { id } = req.params;
    const {
      route_code,
      origin_hub,
      destination_hub,
      distance_km,
      toll_estimate_gbp,
      standard_eta_hours,
      status
    } = req.body;

    const [[existing]] = await db.query("SELECT id FROM routes WHERE id = ?", [id]);
    if (!existing) return res.status(404).json({ message: "Route not found." });

    await db.query(
      `UPDATE routes SET
         route_code=?, origin_hub=?, destination_hub=?, distance_km=?,
         toll_estimate_gbp=?, standard_eta_hours=?, status=?
       WHERE id=?`,
      [
        route_code,
        origin_hub,
        destination_hub,
        distance_km,
        toll_estimate_gbp || 0,
        standard_eta_hours || 0,
        status || "planned",
        id
      ]
    );

    res.json({ message: "Route updated." });
  } catch (error) {
    if (error.code === "ER_DUP_ENTRY") {
      return res.status(409).json({ message: "Route code already exists." });
    }
    res.status(500).json({ message: "Route update error", error: error.message });
  }
};

exports.deleteRoute = async (req, res) => {
  try {
    const { id } = req.params;
    await ensureSoftDeleteSchema();
    const [[usage]] = await db.query("SELECT COUNT(*) AS total FROM trips WHERE route_id = ? AND deleted_at IS NULL", [id]);
    if (usage.total > 0) {
      return res.status(409).json({ message: "Route is assigned to trips. Block it instead of deleting." });
    }

    await db.query("DELETE FROM routes WHERE id = ?", [id]);
    res.json({ message: "Route deleted." });
  } catch (error) {
    res.status(500).json({ message: "Route delete error", error: error.message });
  }
};

exports.createTrip = async (req, res) => {
  try {
    await ensureDriverOpsSchema();
    await ensureTrailerSchema();
    await ensureSoftDeleteSchema();
    const {
      route_id,
      vehicle_id,
      trailer_id: rawTrailerId,
      driver_id,
      client_name,
      planned_departure,
      dock_window,
      freight_amount,
      priority_level,
      dispatcher_notes
    } = req.body;
    // No trailer (rigid truck) is stored as NULL; an empty pick-list sends "" or 0.
    const trailer_id = Number(rawTrailerId) || null;
    const pickupAddress = String(req.body.pickup_address || "").trim();
    const dropAddress = String(req.body.drop_address || "").trim();

    // A saved route is optional: without one the trip uses its own collection / delivery addresses
    // (as jobs created on the Jobs page do), and distance and ETA come from their postcodes.
    if (!driver_id) return res.status(400).json({ field: "driver_id", message: "Choose the driver." });
    if (!vehicle_id) return res.status(400).json({ field: "vehicle_id", message: "Choose the truck." });
    const [[pickedTruck]] = await db.query("SELECT registration_number, truck_type FROM vehicles WHERE id = ?", [vehicle_id]);
    if (!pickedTruck) return res.status(404).json({ field: "vehicle_id", message: "That truck no longer exists. Reload the page and choose again." });
    if (!trailer_id && vehicleNeedsTrailer(pickedTruck.truck_type)) {
      return res.status(400).json({ field: "trailer_id", message: `${pickedTruck.registration_number} is an articulated truck, so it needs a trailer. Choose the trailer.` });
    }
    if (!planned_departure) return res.status(400).json({ field: "planned_departure", message: "Enter the planned departure date and time (UK time)." });
    if (!route_id && (!pickupAddress || !dropAddress)) {
      return res.status(400).json({ message: "Choose a saved route, or enter the collection and delivery addresses." });
    }

    let route = null;
    if (route_id) {
      [[route]] = await db.query("SELECT * FROM routes WHERE id = ?", [route_id]);
      if (!route) return res.status(404).json({ message: "Route not found." });
    }
    if (trailer_id) {
      const [[trailer]] = await db.query("SELECT id FROM trailers WHERE id = ?", [trailer_id]);
      if (!trailer) return res.status(404).json({ field: "trailer_id", message: "That trailer no longer exists. Reload the page and choose again." });
    }
    const complianceBlock = await checkAssetsDispatchable(db, req, { vehicleId: vehicle_id, trailerId: trailer_id, driverId: driver_id });
    if (complianceBlock) return res.status(complianceBlock.status).json(complianceBlock.body);
    const accountBlock = await bookingBlock(db, [(await findCustomerByName(db, client_name))?.id]);
    if (accountBlock) return res.status(accountBlock.status).json(accountBlock.body);

    const eta = route ? new Date(new Date(planned_departure).getTime() + route.standard_eta_hours * 3600 * 1000) : null;
    // Forward planning: the driver / truck / trailer may have other jobs, but not at overlapping times.
    // (Dispatch used to accept a truck that was already booked at the same time.)
    const scheduleClash = await checkScheduleClashes(db, { driver: driver_id, vehicle: vehicle_id, trailer: trailer_id },
      { planned_departure, eta });
    if (scheduleClash) return res.status(scheduleClash.status).json(scheduleClash.body);
    const tripCode = route
      ? `${route.route_code}-${Date.now().toString().slice(-5)}`
      : `DSP-${Date.now().toString().slice(-7)}`;

    const [result] = await db.query(
      `INSERT INTO trips
         (trip_code, route_id, vehicle_id, trailer_id, driver_id, client_name, dispatch_status,
          priority_level, planned_departure, eta, dock_window, pod_status, freight_amount_gbp, dispatcher_notes, driver_job_status,
          pickup_address, drop_address)
       VALUES (?, ?, ?, ?, ?, ?, 'planned', ?, ?, ?, ?, 'pending', ?, ?, 'accepted', ?, ?)`,
      [
        tripCode, route_id || null, vehicle_id, trailer_id, driver_id,
        client_name || "Internal dispatch",
        priority_level || "standard",
        planned_departure,
        eta,
        dock_window || null,
        freight_amount || null,
        dispatcher_notes || null,
        route ? null : pickupAddress,
        route ? null : dropAddress
      ]
    );
    if (!route) {
      // Distance, travel time and delivery arrival from the postcodes; never blocks the save.
      await require("./jobController").refreshJobRouteEstimate(db, result.insertId)
        .catch(error => console.error("[Dispatch] Route estimate failed:", error.message));
    }

    await bookVehicle(db, vehicle_id, "planned", result.insertId);
    await bookTrailer(db, trailer_id, "planned", result.insertId);

    const [[newTrip]] = await db.query(
      `SELECT t.*, r.origin_hub, r.destination_hub, r.distance_km, r.standard_eta_hours,
              v.registration_number, d.full_name as driver_name
       FROM trips t
       LEFT JOIN routes r ON t.route_id = r.id
       LEFT JOIN vehicles v ON t.vehicle_id = v.id
       LEFT JOIN drivers d ON t.driver_id = d.id
       WHERE t.id = ?`,
      [result.insertId]
    );

    if (canOverride(req) && String(req.body.compliance_override_reason || "").trim().length >= 5) {
      await recordOverride(db, result.insertId, String(req.body.compliance_override_reason).trim());
    }
    await logActivity(req, {
      module: "trips",
      action: "create",
      entityType: "trip",
      entityId: result.insertId,
      entityLabel: tripCode,
      details: { client_name: client_name || "Internal dispatch", route_id, vehicle_id, trailer_id, driver_id }
    });

    res.status(201).json({ message: "Trip assigned successfully.", trip: newTrip });
  } catch (error) {
    res.status(500).json({ message: "Trip create error", error: error.message });
  }
};

exports.updateTrip = async (req, res) => {
  const conn = await db.getConnection();
  try {
    await ensureDriverOpsSchema();
    await ensureTrailerSchema();
    await ensureSoftDeleteSchema();
    await ensureJobGoodsSchema();
    const { id } = req.params;
    const {
      route_id,
      vehicle_id,
      trailer_id: rawTrailerId,
      driver_id,
      client_name,
      planned_departure,
      dock_window,
      freight_amount,
      priority_level,
      dispatcher_notes
    } = req.body;
    // No trailer (rigid truck) is stored as NULL; an empty pick-list sends "" or 0.
    const trailer_id = Number(rawTrailerId) || null;

    if (!driver_id) return res.status(400).json({ field: "driver_id", message: "Choose the driver." });
    if (!vehicle_id) return res.status(400).json({ field: "vehicle_id", message: "Choose the truck." });
    const [[pickedTruck]] = await db.query("SELECT registration_number, truck_type FROM vehicles WHERE id = ?", [vehicle_id]);
    if (!pickedTruck) return res.status(404).json({ field: "vehicle_id", message: "That truck no longer exists. Reload the page and choose again." });
    if (!trailer_id && vehicleNeedsTrailer(pickedTruck.truck_type)) {
      return res.status(400).json({ field: "trailer_id", message: `${pickedTruck.registration_number} is an articulated truck, so it needs a trailer. Choose the trailer.` });
    }
    if (!planned_departure) return res.status(400).json({ field: "planned_departure", message: "Enter the planned departure date and time (UK time)." });

    const [[existing]] = await conn.query("SELECT * FROM trips WHERE id = ? AND deleted_at IS NULL", [id]);
    if (!existing) return res.status(404).json({ message: "Trip not found." });

    if (["completed", "cancelled", "failed"].includes(existing.dispatch_status)) {
      return res.status(409).json({ message: `This job is ${existing.dispatch_status}, so its details are locked.` });
    }
    if (jobHasStarted(existing) && [[vehicle_id, existing.vehicle_id], [trailer_id, existing.trailer_id], [driver_id, existing.driver_id]].some(([next, now]) => String(next || "") !== String(now || ""))) {
      return res.status(409).json({ message: "This job has already started. Change its driver, truck or trailer from Quick Dispatch on the Jobs page, where the reason is recorded." });
    }

    // Jobs created on the Jobs page have their own addresses and no saved route: keep using those.
    let route = null;
    if (route_id) {
      [[route]] = await conn.query("SELECT * FROM routes WHERE id = ?", [route_id]);
      if (!route) return res.status(404).json({ message: "Route not found." });
    } else if (!existing.pickup_address && !existing.drop_address && !existing.route_id) {
      return res.status(400).json({ message: "This trip has no route or addresses. Choose a saved route or edit the job on the Jobs page." });
    }
    if (trailer_id) {
      const [[trailer]] = await conn.query("SELECT id FROM trailers WHERE id = ?", [trailer_id]);
      if (!trailer) return res.status(404).json({ field: "trailer_id", message: "That trailer no longer exists. Reload the page and choose again." });
    }
    // Only a newly chosen truck / trailer is checked, so other edits to an existing trip still save.
    const complianceBlock = await checkAssetsDispatchable(conn, req, {
      vehicleId: String(vehicle_id) !== String(existing.vehicle_id || "") ? vehicle_id : null,
      trailerId: String(trailer_id) !== String(existing.trailer_id || "") ? trailer_id : null,
      driverId: String(driver_id) !== String(existing.driver_id || "") ? driver_id : null,
      jobId: existing.id
    });
    if (complianceBlock) return res.status(complianceBlock.status).json(complianceBlock.body);

    // With a route the ETA comes from it; without one the existing ETA moves with the departure time.
    let eta = existing.eta || null;
    if (route) {
      eta = new Date(new Date(planned_departure).getTime() + route.standard_eta_hours * 3600 * 1000);
    } else if (existing.eta && existing.planned_departure) {
      const shiftMins = wallMinutesBetween(dateTimeKey(existing.planned_departure), dateTimeKey(planned_departure));
      if (shiftMins) eta = addWallMinutes(dateTimeKey(existing.eta), shiftMins);
    }
    // Forward planning: no overlapping jobs for the driver / truck / trailer (Dispatch did not check this before).
    const scheduleClash = await checkScheduleClashes(conn, { driver: driver_id, vehicle: vehicle_id, trailer: trailer_id },
      { planned_departure, eta, calculated_unload_end: route ? null : existing.calculated_unload_end && dateTimeKey(planned_departure) === dateTimeKey(existing.planned_departure) ? existing.calculated_unload_end : null, total_job_duration_mins: existing.total_job_duration_mins }, id);
    if (scheduleClash) return res.status(scheduleClash.status).json(scheduleClash.body);

    // Freight added up from goods lines is changed there, not here.
    const [[priced]] = await conn.query("SELECT COUNT(*) AS n FROM job_goods WHERE trip_id=? AND price_gbp IS NOT NULL", [id]);
    await conn.beginTransaction();

    if (existing.vehicle_id && String(existing.vehicle_id) !== String(vehicle_id)) {
      await releaseVehicle(conn, existing.vehicle_id, id);
    }
    if (existing.trailer_id && String(existing.trailer_id) !== String(trailer_id)) {
      await releaseTrailer(conn, existing.trailer_id, id);
    }

    await conn.query(
      `UPDATE trips SET
         route_id=?, vehicle_id=?, trailer_id=?, driver_id=?, client_name=?, priority_level=?,
         planned_departure=?, eta=?, dock_window=?, freight_amount_gbp=?, dispatcher_notes=?,
         driver_job_status=IF(? = 1, 'accepted', driver_job_status)
       WHERE id=? AND deleted_at IS NULL`,
      [
        route ? route_id : existing.route_id || null,
        vehicle_id,
        trailer_id,
        driver_id,
        client_name || existing.client_name || "Internal dispatch",
        priority_level || existing.priority_level || "standard",
        planned_departure,
        eta,
        dock_window || null,
        Number(priced.n) ? existing.freight_amount_gbp : freight_amount === "" || freight_amount == null ? null : freight_amount,
        dispatcher_notes || null,
        String(existing.driver_id || "") !== String(driver_id || "") && driver_id ? 1 : 0,
        id
      ]
    );

    await bookVehicle(conn, vehicle_id, existing.dispatch_status, id);
    await bookTrailer(conn, trailer_id, existing.dispatch_status, id);

    await conn.commit();
    const after = {
      ...existing,
      route_id,
      vehicle_id,
      trailer_id,
      driver_id,
      client_name: client_name || "Internal dispatch",
      priority_level: priority_level || "standard",
      planned_departure,
      dock_window: dock_window || null,
      freight_amount_gbp: freight_amount || 0,
      dispatcher_notes: dispatcher_notes || null
    };
    await logActivity(req, {
      module: "trips",
      action: "update",
      entityType: "trip",
      entityId: id,
      details: {
        route_id,
        vehicle_id,
        trailer_id,
        driver_id,
        client_name: client_name || "Internal dispatch",
        changes: buildChangeSet(existing, after, ["route_id", "vehicle_id", "trailer_id", "driver_id", "client_name", "priority_level", "planned_departure", "dock_window", "freight_amount_gbp"])
      }
    });
    res.json({ message: "Trip updated." });
  } catch (error) {
    await conn.rollback();
    res.status(500).json({ message: "Trip update error", error: error.message });
  } finally {
    conn.release();
  }
};

// Dispatch uses the same checked status change as the Jobs pages (POD, driver, truck, actual times,
// no reopening completed jobs), so neither page can skip the rules.
exports.updateTripStatus = async (req, res) => {
  const valid = ["planned", "loading", "active", "blocked", "completed"];
  if (!valid.includes(req.body?.status)) {
    return res.status(400).json({ message: "Invalid trip status." });
  }
  req.statusSource = "dispatch";
  return require("./jobController").updateJobStatus(req, res);
};

// Dispatch delete uses the Jobs delete rules: no deleting jobs on the road or completed jobs,
// and invoices are never removed without the admin confirming them.
exports.deleteTrip = (req, res) => require("./jobController").deleteJob(req, res);

exports.getTripById = async (req, res) => {
  try {
    await ensureTrailerSchema();
    await ensureSoftDeleteSchema();

    const { id } = req.params;
    const [[trip]] = await db.query(
      `SELECT t.*, r.origin_hub, r.destination_hub, r.distance_km, r.standard_eta_hours,
              r.toll_estimate_gbp, r.route_code,
              v.registration_number, v.model_name, v.truck_type, v.fleet_code,
              tr.trailer_code, tr.registration_number AS trailer_registration,
              tr.trailer_type, tr.capacity_tonnes AS trailer_capacity_tonnes,
              d.full_name as driver_name, d.phone as driver_phone,
              d.employee_code, d.license_number, d.compliance_status
       FROM trips t
       LEFT JOIN routes r ON t.route_id = r.id
       LEFT JOIN vehicles v ON t.vehicle_id = v.id
       LEFT JOIN trailers tr ON t.trailer_id = tr.id
       LEFT JOIN drivers d ON t.driver_id = d.id
       WHERE t.id = ? AND t.deleted_at IS NULL`,
      [id]
    );

    if (!trip) return res.status(404).json({ message: "Trip not found." });

    const dispatchTone = { active: "success", loading: "warning", blocked: "danger", planned: "neutral", completed: "neutral" };

    res.json({
      id: trip.id,
      tripCode: trip.trip_code,
      status: trip.dispatch_status,
      tone: dispatchTone[trip.dispatch_status] || "neutral",
      priority: trip.priority_level,
      clientName: trip.client_name,
      form: {
        route_id: trip.route_id,
        vehicle_id: trip.vehicle_id,
        trailer_id: trip.trailer_id,
        driver_id: trip.driver_id,
        planned_departure: rawDateTime(trip.planned_departure),
        dock_window: trip.dock_window || "",
        freight_amount: trip.freight_amount_gbp,
        priority_level: trip.priority_level,
        client_name: trip.client_name || "",
        pickup_address: trip.pickup_address || "",
        drop_address: trip.drop_address || ""
      },
      dispatcherNotes: trip.dispatcher_notes || "—",
      route: {
        code: trip.route_code,
        // Jobs with their own addresses have no saved route: use the job's addresses and road estimate.
        from: trip.origin_hub || trip.pickup_address || null,
        to: trip.destination_hub || trip.drop_address || null,
        distanceKm: trip.distance_km ?? trip.estimated_distance_km ?? null,
        etaHours: trip.standard_eta_hours ?? (trip.estimated_eta_mins ? Math.round(Number(trip.estimated_eta_mins) / 6) / 10 : null),
        tollEstimate: fmtAmount(trip.toll_estimate_gbp)
      },
      vehicle: {
        registration: trip.registration_number,
        model: trip.model_name,
        type: trip.truck_type,
        fleetCode: trip.fleet_code
      },
      trailer: {
        code: trip.trailer_code,
        registration: trip.trailer_registration,
        type: trip.trailer_type,
        capacityTonnes: trip.trailer_capacity_tonnes
      },
      driver: {
        name: trip.driver_name,
        phone: trip.driver_phone,
        employeeCode: trip.employee_code,
        license: trip.license_number,
        compliance: trip.compliance_status
      },
      schedule: {
        departure: fmtDate(trip.planned_departure),
        eta: fmtDate(trip.eta),
        dockWindow: trip.dock_window || "—"
      },
      freight: {
        amount: fmtAmount(trip.freight_amount_gbp),
        podStatus: trip.pod_status
      }
    });
  } catch (error) {
    res.status(500).json({ message: "Trip detail error", error: error.message });
  }
};

// The notification list for the logged-in user (with read / acknowledged state). Shared by the bell,
// the Notifications page and the Alerts page, so the red banner and the Alerts count agree.
async function notificationsForUser(req) {
  {
    await ensureDriverOpsSchema();
    await ensureEmployeeAuthSchema();
    await ensureActivitySchema();
    await ensureSessionSchema();
    await ensureSoftDeleteSchema();
    await ensureNotificationAckSchema();

    const [employeeRows] = await db.query(
      `SELECT id, name, department, job_title, created_at
       FROM users
       WHERE role='employee' AND approval_status='pending'
       ORDER BY created_at DESC LIMIT 5`
    );
    const [failedRows] = await db.query(
      `SELECT t.id, t.trip_code, t.failed_delivery_reason, t.created_at, d.full_name
       FROM trips t
       LEFT JOIN drivers d ON d.id = t.driver_id
       WHERE t.driver_job_status = 'failed_delivery'
         AND t.deleted_at IS NULL
       ORDER BY t.created_at DESC LIMIT 5`
    );
    const [defectRows] = await db.query(
      `SELECT dr.id, dr.defect_type, dr.severity, dr.reported_by, dr.reported_at,
              dr.vehicle_id, dr.trailer_id,
              COALESCE(v.registration_number, tr.registration_number, tr.trailer_code) AS registration_number
       FROM defect_reports dr
       LEFT JOIN vehicles v ON v.id = dr.vehicle_id
       LEFT JOIN trailers tr ON tr.id = dr.trailer_id
       WHERE dr.status != 'resolved'
       ORDER BY FIELD(dr.severity,'critical','high','medium','low'), dr.reported_at DESC LIMIT 5`
    );
    const [overdueRows] = await db.query(
      `SELECT id, invoice_no, client_name, amount_gbp, due_date
       FROM invoices WHERE payment_status = 'overdue' AND deleted_at IS NULL
       ORDER BY due_date ASC LIMIT 4`
    );
    const [staleRows] = await db.query(
      `SELECT v.id, v.registration_number, v.last_ping_at
       FROM vehicles v
       WHERE v.status = 'in_transit'
         AND (v.last_ping_at IS NULL OR v.last_ping_at < NOW() - INTERVAL 15 MINUTE)
       LIMIT 4`
    );
    const [etaRows] = await db.query(
      `SELECT t.id, t.trip_code, t.eta, t.eta_updated_at, d.full_name
       FROM trips t
       LEFT JOIN drivers d ON d.id = t.driver_id
       WHERE t.eta_updated_at IS NOT NULL
         AND t.deleted_at IS NULL
         AND t.dispatch_status IN ('planned','loading','active')
       ORDER BY t.eta_updated_at DESC LIMIT 5`
    );
    const [auditRows] = await db.query(
      `SELECT id, actor_name, module_key, entity_type, entity_label, reason, created_at
       FROM activity_logs
       WHERE action_key='delete' AND ${NOT_CORRECTED_DELETE}
       ORDER BY created_at DESC LIMIT 6`
    );

    // Compliance: trucks / trailers that may not go out, and drivers who may not be dispatched
    // (same rules as dispatch). Covers MOT, insurance, road tax, PMI and serious defects.
    const [fleetIdRows] = await db.query("SELECT id FROM vehicles");
    const [trailerIdRows] = await db.query("SELECT id FROM trailers");
    const vehicleProblems = [...(await assetBlockers(db, "vehicle", fleetIdRows.map(r => r.id))).entries()];
    const trailerProblems = [...(await assetBlockers(db, "trailer", trailerIdRows.map(r => r.id))).entries()];
    const [openJobRows] = await db.query(
      `SELECT id, trip_code, vehicle_id, trailer_id, driver_id, planned_departure, dispatch_status, actual_departure
       FROM trips WHERE deleted_at IS NULL AND dispatch_status IN ('planned','loading','active')`
    );
    const jobProblems = await jobComplianceIssues(db, openJobRows);
    const todayKey = ukNowDateTimeKey().slice(0, 10);
    const missedJobs = openJobRows.filter(r => ["planned", "loading"].includes(r.dispatch_status) && !r.actual_departure
      && r.planned_departure && String(r.planned_departure).slice(0, 10) < todayKey);
    await ensureInvoiceTables();
    const [uninvoicedRows] = await db.query(
      `SELECT t.id, t.trip_code FROM trips t
       WHERE t.deleted_at IS NULL AND t.dispatch_status='completed'
         AND NOT EXISTS (SELECT 1 FROM ${BILLED_JOBS_SQL} b WHERE b.trip_id=t.id)
       ORDER BY t.id DESC`
    );
    const reasonKey = reasons => reasons.join("|").replace(/[^a-z0-9|]/gi, "").slice(0, 80);
    const complianceNotifications = [
      ...vehicleProblems.map(([id, item]) => ({
        id: `legal-vehicle-${id}-${reasonKey(item.all)}`,
        type: "danger",
        title: `Not road-legal: ${item.registration}`,
        body: `${item.all.join(", ")}. Do not dispatch until fixed.`,
        link: `/admin/maintenance?vehicle=${id}`,
        source: "Fleet compliance",
        createdAt: null
      })),
      ...trailerProblems.map(([id, item]) => ({
        id: `legal-trailer-${id}-${reasonKey(item.all)}`,
        type: "danger",
        title: `Trailer not road-legal: ${item.registration}`,
        body: `${item.all.join(", ")}. Do not dispatch until fixed.`,
        link: `/admin/maintenance?trailer=${id}`,
        source: "Fleet compliance",
        createdAt: null
      })),
      ...openJobRows.filter(r => jobProblems.has(Number(r.id))).slice(0, 10).map(r => ({
        id: `job-compliance-${r.id}-${reasonKey(jobProblems.get(Number(r.id)))}`,
        type: "danger",
        title: `Do not dispatch: ${r.trip_code}`,
        body: jobProblems.get(Number(r.id)).join(" · "),
        link: `/admin/jobs/${r.id}`,
        source: "Dispatch compliance",
        createdAt: null
      })),
      ...(missedJobs.length ? [{
        id: `missed-jobs-${missedJobs.map(r => r.id).join("-").slice(0, 80)}`,
        type: "warning",
        title: `${missedJobs.length} job${missedJobs.length === 1 ? "" : "s"} missed the collection day`,
        body: `${missedJobs.slice(0, 5).map(r => r.trip_code).join(", ")}${missedJobs.length > 5 ? "…" : ""} — still planned. Reschedule or cancel.`,
        link: "/admin/jobs?tab=overdue",
        source: "Dispatch",
        createdAt: null
      }] : []),
      ...(uninvoicedRows.length ? [{
        id: `uninvoiced-${uninvoicedRows.map(r => r.id).join("-").slice(0, 80)}`,
        type: "warning",
        title: `${uninvoicedRows.length} completed job${uninvoicedRows.length === 1 ? "" : "s"} not invoiced`,
        body: `${uninvoicedRows.slice(0, 5).map(r => r.trip_code).join(", ")}${uninvoicedRows.length > 5 ? "…" : ""}`,
        link: "/admin/billing",
        source: "Billing",
        createdAt: null
      }] : [])
    ];

    const notifications = [
      ...complianceNotifications,
      ...employeeRows.map(r => ({
        id: `employee-${r.id}`,
        type: "info",
        title: `Employee access request: ${r.name}`,
        body: `${r.job_title || "Employee"} requested ${r.department || "TMS"} access.`,
        link: "/admin/employees",
        source: "Employee access",
        createdAt: isoDateTime(r.created_at)
      })),
      ...failedRows.map(r => ({
        id: `failed-${r.id}`,
        type: "danger",
        title: `Failed delivery: ${r.trip_code}`,
        body: r.failed_delivery_reason || `Driver ${r.full_name || ""} reported a failed delivery.`,
        link: `/admin/jobs/${r.id}`,
        source: "Delivery exception",
        createdAt: isoDateTime(r.created_at)
      })),
      ...defectRows.map(r => ({
        id: `defect-${r.id}`,
        type: r.severity === "critical" || r.severity === "high" ? "danger" : "warning",
        title: `Defect report: ${r.trailer_id && !r.vehicle_id ? "Trailer " : ""}${r.registration_number || (r.trailer_id ? "Trailer" : "Vehicle")}`,
        body: `${r.defect_type} — ${r.severity} severity. Reported by ${r.reported_by || "driver"}.`,
        // Opens Maintenance on this defect (driver defects awaiting repair), not the live map.
        link: `/admin/maintenance?defect=${r.id}`,
        source: "Fleet defect",
        createdAt: isoDateTime(r.reported_at)
      })),
      ...overdueRows.map(r => ({
        id: `inv-${r.id}`,
        type: "warning",
        title: `Overdue invoice: ${r.invoice_no}`,
        body: `${r.client_name} owes £${Number(r.amount_gbp).toLocaleString("en-GB", { minimumFractionDigits: 2 })}`,
        link: `/admin/billing/${r.id}`,
        source: "Billing",
        createdAt: isoDateTime(r.due_date)
      })),
      ...staleRows.map(r => ({
        id: `stale-${r.id}`,
        type: "warning",
        title: `Stale GPS: ${r.registration_number}`,
        body: "No GPS ping for over 15 minutes while in transit.",
        link: `/admin/tracking/vehicles/${r.id}`,
        source: "Live tracking",
        createdAt: isoDateTime(r.last_ping_at)
      })),
      ...etaRows.map(r => ({
        id: `eta-${r.id}-${rawDateTime(r.eta_updated_at)}`,
        type: "info",
        title: `Driver ETA updated: ${r.trip_code}`,
        body: `${r.full_name || "Driver"} set ETA ${fmtTime(r.eta)}.`,
        link: `/admin/jobs/${r.id}`,
        source: "Driver ETA",
        createdAt: isoDateTime(r.eta_updated_at)
      })),
      ...auditRows.map(r => ({
        id: `audit-${r.id}`,
        // A delete is a normal, reasoned action (it is in the audit log): tell people, don't alarm them.
        type: "info",
        title: `${r.actor_name || "Employee"} deleted ${r.entity_type || "record"}`,
        body: `${r.entity_label || r.module_key} removed from ${r.module_key}. Reason: ${r.reason || "No reason recorded"}.`,
        link: `/admin/activity?event=${r.id}`,
        source: "Audit log",
        createdAt: isoDateTime(r.created_at)
      }))
    ];

    const actor = await getActor(req);
    const ids = notifications.map(item => item.id);
    const stateById = new Map();
    if (ids.length) {
      const [ackRows] = await db.query(
        `SELECT notification_id, acknowledged_at, read_at, is_priority, dismissed_at
         FROM notification_acknowledgements
         WHERE user_id <=> ? AND notification_id IN (${ids.map(() => "?").join(",")})`,
        [actor.id, ...ids]
      );
      ackRows.forEach(row => stateById.set(row.notification_id, row));
    }
    const enriched = notifications
      .filter(item => !stateById.get(item.id)?.dismissed_at)
      .map(item => {
        const state = stateById.get(item.id);
        return {
          ...item,
          acknowledged: Boolean(state?.acknowledged_at),
          isRead: Boolean(state?.read_at || state?.acknowledged_at),
          isPriority: Boolean(state?.is_priority)
        };
      })
      .sort((a, b) => Number(b.isPriority) - Number(a.isPriority));

    return enriched;
  }
}

exports.getNotifications = async (req, res) => {
  try {
    const enriched = await notificationsForUser(req);
    res.json({ count: enriched.filter(item => !item.isRead).length, notifications: enriched });
  } catch (error) {
    res.status(500).json({ message: "Notifications error", error: error.message });
  }
};

exports.acknowledgeNotification = async (req, res) => {
  try {
    await ensureNotificationAckSchema();
    const notificationId = String(req.params.id || "").trim();
    if (!notificationId) return res.status(400).json({ message: "Notification id is required." });
    const actor = await getActor(req);
    await db.query(
      `INSERT INTO notification_acknowledgements (notification_id, user_id, acknowledged_at, read_at)
       VALUES (?, ?, NOW(), NOW())
       ON DUPLICATE KEY UPDATE acknowledged_at=NOW(), read_at=NOW(), dismissed_at=NULL`,
      [notificationId, actor.id]
    );
    res.json({ message: "Notification acknowledged." });
  } catch (error) {
    res.status(500).json({ message: "Notification acknowledge error", error: error.message });
  }
};

async function updateNotificationState(req, res, updates, message) {
  try {
    await ensureNotificationAckSchema();
    const notificationId = String(req.params.id || "").trim();
    if (!notificationId) return res.status(400).json({ message: "Notification id is required." });
    const actor = await getActor(req);
    await db.query(
      `INSERT IGNORE INTO notification_acknowledgements (notification_id, user_id) VALUES (?, ?)`,
      [notificationId, actor.id]
    );
    const fields = [];
    const values = [];
    if (typeof updates.readState === "boolean") {
      fields.push(updates.readState ? "read_at=NOW()" : "read_at=NULL");
    }
    if (typeof updates.priority === "boolean") {
      fields.push("is_priority=?");
      values.push(updates.priority ? 1 : 0);
    }
    if (updates.dismiss) fields.push("dismissed_at=NOW()");
    if (fields.length) {
      await db.query(
        `UPDATE notification_acknowledgements SET ${fields.join(", ")}
         WHERE notification_id=? AND user_id <=> ?`,
        [...values, notificationId, actor.id]
      );
    }
    res.json({ message });
  } catch (error) {
    res.status(500).json({ message: "Notification state update error", error: error.message });
  }
}

exports.markNotificationRead = (req, res) =>
  updateNotificationState(
    req,
    res,
    { readState: req.body?.isRead !== false },
    req.body?.isRead === false ? "Notification marked as unread." : "Notification marked as read."
  );

exports.setNotificationPriority = (req, res) =>
  updateNotificationState(req, res, { priority: Boolean(req.body?.isPriority) }, "Notification priority updated.");

exports.deleteNotification = (req, res) =>
  updateNotificationState(req, res, { dismiss: true }, "Notification removed.");

exports.markAllNotificationsRead = async (req, res) => {
  try {
    await ensureNotificationAckSchema();
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String).filter(Boolean).slice(0, 100) : [];
    if (!ids.length) return res.json({ message: "No notifications to update." });
    const actor = await getActor(req);
    for (const notificationId of ids) {
      await db.query(
        `INSERT INTO notification_acknowledgements (notification_id, user_id, read_at)
         VALUES (?, ?, NOW())
         ON DUPLICATE KEY UPDATE read_at=NOW(), dismissed_at=NULL`,
        [notificationId, actor.id]
      );
    }
    res.json({ message: "All notifications marked as read." });
  } catch (error) {
    res.status(500).json({ message: "Notification bulk update error", error: error.message });
  }
};

exports.getActivityReport = async (req, res) => {
  try {
    await ensureActivitySchema();
    await ensureSessionSchema();
    const { employeeId, module, action, from, to, eventId } = req.query;
    const where = [];
    const params = [];

    // Opened from a notification: show exactly that event, whatever its date.
    if (eventId) {
      where.push("id = ?");
      params.push(eventId);
    }

    if (employeeId) {
      where.push("actor_user_id = ?");
      params.push(employeeId);
    }
    if (module) {
      where.push("module_key = ?");
      params.push(module);
    }
    if (action) {
      where.push("action_key = ?");
      params.push(action);
    } else if (!eventId && req.query.views !== "1") {
      // Page views are many; left out unless asked for, so they never push real changes past the limit.
      where.push("action_key <> 'view'");
    }
    if (from) {
      where.push("created_at >= ?");
      params.push(`${from} 00:00:00`);
    }
    if (to) {
      where.push("created_at <= ?");
      params.push(`${to} 23:59:59`);
    }

    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const [rows] = await db.query(
      `SELECT id, actor_user_id, actor_name, actor_role, module_key, action_key,
              entity_type, entity_id, entity_label, reason, reason_category, details,
              previous_hash, entry_hash, ip_address, created_at
       FROM activity_logs
       ${clause}
       ORDER BY id DESC
       LIMIT 300`,
      params
    );
    const [employees] = await db.query(
      `SELECT id, name, email FROM users WHERE role='employee' ORDER BY name ASC`
    );
    const correctedDeletes = await correctedDeleteLogIds();
    const [[summary]] = await db.query(
      `SELECT
        COUNT(*) AS total,
        COALESCE(SUM(action_key='login'), 0) AS logins,
        COALESCE(SUM(action_key='create'), 0) AS created,
        COALESCE(SUM(action_key='delete'), 0) AS deleted
       FROM activity_logs`
    );
    const [sessions] = await db.query(
      `SELECT s.id, s.user_id, u.name, u.email, s.role, s.login_at, s.logout_at, s.last_activity_at,
              TIMESTAMPDIFF(MINUTE, s.login_at, COALESCE(s.logout_at, s.last_activity_at, NOW())) AS duration_minutes
       FROM user_sessions s
       LEFT JOIN users u ON u.id = s.user_id
       ORDER BY s.login_at DESC LIMIT 80`
    );

    res.json({
      summary: [
        { label: "Total events", value: summary.total, description: "All tracked portal activity.", change: "Audit trail", tone: "neutral" },
        { label: "Logins", value: summary.logins, description: "Successful portal login events.", change: "Session trail", tone: "success" },
        { label: "Records added", value: summary.created, description: "Create actions across panels.", change: "Additions", tone: "neutral" },
        { label: "Records deleted", value: Math.max(0, Number(summary.deleted) - correctedDeletes.size), description: "Delete actions with reasons.", change: "Reason required", tone: Number(summary.deleted) - correctedDeletes.size > 0 ? "danger" : "success" }
      ],
      employees,
      modules: ["employee_portal", "jobs", "trips", "finance", "billing", "employees"],
      actions: ["login", "logout", "view", "create", "update", "status_update", "payment_recorded", "payment_removed", "credit_note", "credit_removed", "delete", "restore", "access_update"],
      reasonCategories: ["duplicate", "client_request", "incorrect_amount", "wrong_assignment", "compliance_issue", "data_correction", "other"],
      sessions: sessions.map(s => ({
        id: s.id,
        userId: s.user_id,
        name: s.name || "Unknown user",
        email: s.email || "",
        role: s.role || "user",
        loginAt: fmtDateTime(s.login_at),
        logoutAt: fmtDateTime(s.logout_at),
        lastActivityAt: fmtDateTime(s.last_activity_at),
        durationMinutes: Number(s.duration_minutes || 0),
        active: !s.logout_at
      })),
      logs: rows.map(row => ({
        id: row.id,
        employeeId: row.actor_user_id,
        actorName: row.actor_name || "System",
        actorRole: row.actor_role || "system",
        module: row.module_key,
        action: row.action_key,
        entityType: row.entity_type || "record",
        entityId: row.entity_id,
        entityLabel: row.entity_label || row.entity_id || "—",
        reason: row.reason || "",
        reasonCategory: row.reason_category || "",
        details: parseJsonValue(row.details),
        hashVerified: Boolean(row.entry_hash),
        entryHash: row.entry_hash || "",
        previousHash: row.previous_hash || "",
        canRestore: row.action_key === "delete" && ["invoice", "payout", "trip", "job"].includes(row.entity_type) && !correctedDeletes.has(String(row.id)),
        ipAddress: row.ip_address || "—",
        at: fmtDateTime(row.created_at),
        atRaw: row.created_at
      }))
    });
  } catch (error) {
    res.status(500).json({ message: "Activity report error", error: error.message });
  }
};

// Before 27 Dec 2026 "Cancel job" (and the Jobs list Block) were logged as "delete" while the job stayed.
// scripts/fixOldCancelledJobs.js adds a correcting status_update row ({ correctsLogId }) for each of them;
// the log is a hash chain, so the old row is never edited. A corrected "delete" is not a delete:
// no "deleted" notification, no Restore.
const NOT_CORRECTED_DELETE = `NOT EXISTS (
  SELECT 1 FROM activity_logs fix
  WHERE fix.action_key='status_update' AND fix.entity_id = activity_logs.entity_id
    AND CAST(JSON_UNQUOTE(JSON_EXTRACT(fix.details, '$.correctsLogId')) AS UNSIGNED) = activity_logs.id)`;

async function correctedDeleteLogIds() {
  const [rows] = await db.query(
    `SELECT JSON_UNQUOTE(JSON_EXTRACT(details, '$.correctsLogId')) AS id FROM activity_logs
     WHERE action_key='status_update' AND JSON_EXTRACT(details, '$.correctsLogId') IS NOT NULL`
  );
  return new Set(rows.map(row => String(row.id)));
}

exports.restoreActivityRecord = async (req, res) => {
  try {
    await ensureActivitySchema();
    await ensureSoftDeleteSchema();
    const { id } = req.params;
    const [[log]] = await db.query(
      `SELECT id, action_key, entity_type, entity_id, entity_label
       FROM activity_logs WHERE id = ?`,
      [id]
    );

    if (!log || log.action_key !== "delete") {
      return res.status(404).json({ message: "Restorable delete event not found." });
    }
    if ((await correctedDeleteLogIds()).has(String(log.id))) {
      return res.status(409).json({ message: "This job was cancelled, not deleted. Open the job to reopen it." });
    }

    const tableByType = {
      invoice: "invoices",
      payout: "vendor_payouts",
      trip: "trips",
      job: "trips"
    };
    const table = tableByType[log.entity_type];
    if (!table) return res.status(400).json({ message: "This record type cannot be restored." });

    if (log.entity_type === "trip" || log.entity_type === "job") {
      const [[trip]] = await db.query(
        `SELECT id, vehicle_id, trailer_id, driver_id, dispatch_status, planned_departure, calculated_unload_end, eta, total_job_duration_mins
         FROM trips WHERE id=? AND deleted_at IS NOT NULL`,
        [log.entity_id]
      );
      if (!trip) return res.status(409).json({ message: "Trip is already active or no longer exists." });
      // A restored open job must not clash with what its driver / truck / trailer were booked for meanwhile.
      if (["planned", "loading", "active"].includes(trip.dispatch_status)) {
        const clash = await checkScheduleClashes(db, { driver: trip.driver_id, vehicle: trip.vehicle_id, trailer: trip.trailer_id }, trip, trip.id);
        if (clash) return res.status(409).json({ message: `Cannot restore: ${clash.body.message}` });
      }
    }

    if (log.entity_type === "invoice") {
      await ensureInvoiceComplianceSchema();
      const [clash] = await billedElsewhere(db, [log.entity_id]);
      if (clash) return res.status(409).json({ message: `Cannot restore ${log.entity_label}: job ${clash.code} is now billed on invoice ${clash.invoiceNo}, so the customer would be billed twice.` });
    }

    const [result] = await db.query(
      `UPDATE ${table}
       SET deleted_at=NULL, deleted_by=NULL, delete_reason=NULL
       WHERE id=? AND deleted_at IS NOT NULL`,
      [log.entity_id]
    );

    if (result.affectedRows === 0) {
      return res.status(409).json({ message: "Record is already active or no longer exists." });
    }

    // A job deleted from the Jobs page took its invoices with it; bring those back together with the job.
    let restoredInvoices = [];
    if (log.entity_type === "job") {
      const marker = `%(deleted with job ${log.entity_label})`;
      await ensureInvoiceComplianceSchema();
      const [found] = await db.query("SELECT id, invoice_no FROM invoices WHERE trip_id=? AND deleted_at IS NOT NULL AND delete_reason LIKE ?", [log.entity_id, marker]);
      const billedNow = new Set((await billedElsewhere(db, found.map(row => row.id))).map(item => item.invoiceId));
      const invoiceRows = found.filter(row => !billedNow.has(row.id));
      if (invoiceRows.length) {
        await db.query("UPDATE invoices SET deleted_at=NULL, deleted_by=NULL, delete_reason=NULL WHERE id IN (?)", [invoiceRows.map(row => row.id)]);
        restoredInvoices = invoiceRows.map(row => row.invoice_no);
      }
      const [[trip]] = await db.query("SELECT dispatch_status, vehicle_id, trailer_id FROM trips WHERE id=?", [log.entity_id]);
      if (trip?.dispatch_status === "planned") {
        if (trip.vehicle_id) await db.query("UPDATE vehicles SET status='planned' WHERE id=? AND status='available'", [trip.vehicle_id]);
        if (trip.trailer_id) await db.query("UPDATE trailers SET status='planned' WHERE id=? AND status='available'", [trip.trailer_id]);
      }
    }

    if (table === "trips") await addHistory(db, Number(log.entity_id), { kind: "status", tone: "info", label: "Deleted job brought back" }, { actorName: req.sessionUser?.name });

    await logActivity(req, {
      module: "activity",
      action: "restore",
      entityType: log.entity_type,
      entityId: log.entity_id,
      entityLabel: log.entity_label,
      details: { restoredFromLogId: log.id, ...(restoredInvoices.length ? { restoredInvoices } : {}) }
    });

    res.json({ message: restoredInvoices.length ? `Job restored with invoice ${restoredInvoices.join(", ")}.` : "Record restored." });
  } catch (error) {
    res.status(500).json({ message: "Restore error", error: error.message });
  }
};

exports.getOverview = async (req, res) => {
  try {
    await ensureInvoiceTables();
    await ensureTrailerSchema();
    await ensureDriverOpsSchema();
    await ensureEmployeeAuthSchema();
    await ensureInvoiceComplianceSchema();

    // "Available" means it can be put on a job right now: the shared dispatch rules
    // (utils/dispatchCompliance.js), so Overview, Drivers, Vehicles and Dispatch show the same numbers.
    const [driverRows] = await db.query(
      `SELECT id, shift_status,
              EXISTS (SELECT 1 FROM trips t WHERE t.driver_id=drivers.id AND t.deleted_at IS NULL
                AND t.dispatch_status IN ('planned','loading','active')) AS busy
       FROM drivers WHERE archived_at IS NULL`
    );
    const drivers = {
      total: driverRows.length,
      available: driverRows.filter(row => row.shift_status === "ready" && !Number(row.busy)).length
    };
    // Truck counts: the same function as Vehicles and Live tracking (utils/fleetCounts.js).
    const fleet = await fleetCounts(db);
    const vehicles = { total: fleet.total, available: fleet.free };
    const [[trips]] = await db.query(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(dispatch_status IN ('loading','active')),0) AS active,
              COALESCE(SUM(dispatch_status='planned'),0) AS pending,
              COALESCE(SUM(dispatch_status='completed'),0) AS completed,
              COALESCE(SUM(dispatch_status IN ('blocked','cancelled','failed')),0) AS cancelled
       FROM trips WHERE deleted_at IS NULL`
    );
    trips.delayed_count = await require("./jobController").countOpenJobsRunningLate(db);
    const [[invoices]] = await db.query(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(payment_status!='paid'),0) AS pending,
              COALESCE(SUM(CASE WHEN DATE(created_at)=CURDATE() AND amount_gbp > 0 THEN COALESCE(net_amount_gbp, amount_gbp) * (1 - COALESCE(m.credited, 0) / amount_gbp) ELSE 0 END),0) AS today_revenue
       FROM invoices LEFT JOIN ${MONEY_SQL} m ON m.invoice_id=invoices.id WHERE deleted_at IS NULL`
    );
    const [[expenses]] = await db.query(
      `SELECT COALESCE(SUM(CASE WHEN expense_type='fuel' THEN amount_gbp ELSE 0 END),0) AS fuel_expense
       FROM driver_expenses`
    );
    // The same figure as "Profit so far" on Finance (utils/financeMoney.js).
    const profit = await profitSoFar(db);
    const profitLoss = profit.profit;
    const [employeeRows] = await db.query(
      `SELECT id, name, email, employee_code, department, job_title, approval_status, access_modules
       FROM users
       WHERE role='employee'
       ORDER BY approval_status='pending' DESC, created_at DESC
       LIMIT 6`
    );
    const [tripPlanRows] = await db.query(
      `SELECT t.id, t.trip_code, t.dispatch_status, t.planned_departure, t.priority_level,
              r.origin_hub, r.destination_hub,
              v.registration_number,
              tr.trailer_code, tr.registration_number AS trailer_registration,
              d.full_name AS driver_name
       FROM trips t
       LEFT JOIN routes r ON t.route_id = r.id
       LEFT JOIN vehicles v ON t.vehicle_id = v.id
       LEFT JOIN trailers tr ON t.trailer_id = tr.id
       LEFT JOIN drivers d ON t.driver_id = d.id
       WHERE t.deleted_at IS NULL
         AND (t.dispatch_status IN ('planned','loading','active')
              OR (t.dispatch_status = 'blocked' AND t.planned_departure >= DATE_SUB(CURDATE(), INTERVAL 7 DAY)))
       ORDER BY t.dispatch_status IN ('loading','active') DESC, t.planned_departure ASC,
                FIELD(t.priority_level, 'critical', 'priority', 'standard')
       LIMIT 6`
    );
    const [financeRows] = await db.query(
      `SELECT invoice_no, client_name, GREATEST(amount_gbp - COALESCE(m.settled, 0), 0) AS amount_gbp, due_date, payment_status
       FROM invoices LEFT JOIN ${MONEY_SQL} m ON m.invoice_id=invoices.id
       WHERE payment_status != 'paid' AND deleted_at IS NULL
       ORDER BY due_date ASC
       LIMIT 6`
    );
    const [trackingRows] = await db.query(
      `SELECT v.id, v.registration_number, v.current_location, v.speed_kph, v.last_ping_at, v.status,
              v.gps_latitude, v.gps_longitude,
              d.full_name AS driver_name,
              t.eta
       FROM vehicles v
       LEFT JOIN trips t ON t.id = ${JOB_OF_TRUCK_SQL}
       LEFT JOIN drivers d ON d.id = t.driver_id
       ORDER BY v.status IN ('in_transit','planned') DESC, v.last_ping_at DESC
       LIMIT 12`
    );
    const trackingBlockers = await assetBlockers(db, "vehicle", trackingRows.map(v => v.id));
    const [alertRows] = await db.query(
      `SELECT title, description, severity
       FROM control_room_alerts
       WHERE alert_status != 'resolved'
       ORDER BY FIELD(severity, 'critical', 'high', 'medium', 'low'), created_at DESC
       LIMIT 6`
    );

    // Last 12 UK calendar months (DB sessions run on UK time), oldest first, with empty months kept.
    const ukMonth = ukNowDateTimeKey().slice(0, 7);
    const trendMonths = Array.from({ length: 12 }, (_, i) => {
      const [y, m] = ukMonth.split("-").map(Number);
      const d = new Date(Date.UTC(y, m - 1 - (11 - i), 1));
      return d.toISOString().slice(0, 7);
    });
    const [jobTrendRows] = await db.query(
      `SELECT DATE_FORMAT(planned_departure, '%Y-%m') AS month,
              COUNT(*) AS jobs,
              COALESCE(SUM(dispatch_status = 'completed'), 0) AS completed
       FROM trips
       WHERE deleted_at IS NULL AND planned_departure >= ?
       GROUP BY month`,
      [`${trendMonths[0]}-01`]
    );
    const [revenueTrendRows] = await db.query(
      `SELECT DATE_FORMAT(COALESCE(issued_at, created_at), '%Y-%m') AS month,
              COALESCE(SUM(amount_gbp - COALESCE(m.credited, 0)), 0) AS invoiced
       FROM invoices LEFT JOIN ${MONEY_SQL} m ON m.invoice_id=invoices.id
       WHERE deleted_at IS NULL AND COALESCE(issued_at, created_at) >= ?
       GROUP BY month`,
      [`${trendMonths[0]}-01`]
    );
    const jobsByMonth = new Map(jobTrendRows.map(r => [r.month, r]));
    const revenueByMonth = new Map(revenueTrendRows.map(r => [r.month, Number(r.invoiced || 0)]));
    const monthlyTrend = trendMonths.map(month => ({
      month,
      label: new Date(`${month}-01T12:00:00Z`).toLocaleDateString("en-GB", { month: "short", timeZone: "UTC" }),
      year: Number(month.slice(0, 4)),
      jobs: Number(jobsByMonth.get(month)?.jobs || 0),
      completed: Number(jobsByMonth.get(month)?.completed || 0),
      invoiced: Math.round((revenueByMonth.get(month) || 0) * 100) / 100
    }));

    const complianceTone = { clear: "success", review: "warning", blocked: "danger" };
    const dispatchTone = { active: "success", loading: "warning", blocked: "danger", planned: "neutral", completed: "neutral" };
    const invoiceTone = { paid: "success", overdue: "danger", pending: "warning", sent: "warning", hold: "danger", draft: "neutral" };
    const vehicleTone = { available: "success", planned: "neutral", in_transit: "success", maintenance: "danger", stopped: "danger" };

    res.json({
      header: {
        badge: "Admin control tower",
        title: "Transport management system admin panel",
        description: "Manage fleet, drivers, routes, billing, and live truck movement from one admin workspace."
      },
      highlights: [
        "Admins get a consolidated view of dispatch, compliance, finance, and live tracking.",
        "Driver approvals, trip planning, and truck availability are visible in one control layer.",
        "Live dashboard data is coming from the database."
      ],
      stats: [
        { label: "Total bookings / jobs", value: trips.total, description: "All transport jobs.", change: "Live from database", tone: "neutral" },
        { label: "Active trips", value: trips.active, description: "Loading or on road.", change: "Execution", tone: "success" },
        { label: "Pending trips", value: trips.pending, description: "Planned dispatch queue.", change: "Dispatch", tone: "warning" },
        { label: "Completed trips", value: trips.completed, description: "Delivered and closed.", change: "Closed loop", tone: "neutral" },
        { label: "Blocked / cancelled / failed", value: trips.cancelled, description: "Trips that did not go ahead or need review.", change: "Needs review", tone: trips.cancelled ? "danger" : "success" },
        { label: "Available drivers", value: drivers.available, description: "Ready and compliant.", change: "Assignable", tone: "success" },
        { label: "Available vehicles", value: vehicles.available, description: "Free and road-legal (MOT, tax, insurance, inspection).", change: "Assignable", tone: "success" },
        { label: "Delayed deliveries", value: trips.delayed_count, description: "Open jobs behind plan (same as Jobs page).", change: "Timing watch", tone: trips.delayed_count ? "danger" : "success" },
        { label: "Today's revenue", value: fmtAmount(invoices.today_revenue), description: "Invoices raised today, without VAT.", change: "Today", tone: "success" },
        { label: "Pending invoices", value: invoices.pending, description: "Invoices not marked paid.", change: "Collections", tone: invoices.pending ? "warning" : "success" },
        { label: "Fuel expense", value: fmtAmount(expenses.fuel_expense), description: "Driver fuel expense logs.", change: "Cost control", tone: "warning" },
        { label: "Profit / loss", value: fmtAmount(profitLoss), description: `${fmtAmount(profit.received)} received without VAT, minus ${fmtAmount(profit.drivers)} driver expenses, ${fmtAmount(profit.repairs)} repairs and ${fmtAmount(profit.suppliers)} supplier bills. Wages are not included.`, change: profitLoss >= 0 ? "Profit" : "Loss", tone: profitLoss >= 0 ? "success" : "danger" }
      ],
      modules: [
        {
          title: "Employee Access Control",
          description: "Approve employee registrations and assign finance, dispatch, jobs, tracking, or billing access.",
          path: "/admin/employees"
        },
        {
          title: "Driver Management",
          description: "Add drivers, create their app login, and message them.",
          path: "/admin/drivers"
        },
        {
          title: "Finance Management",
          description: "Collections follow-up, vendor payouts, cash flow view, and overdue control.",
          path: "/admin/finance"
        },
        {
          title: "Trip / Route Planning",
          description: "Lane planning, dispatch scheduling, dock windows, and vehicle assignment.",
          path: "/admin/trips"
        },
        {
          title: "Vehicle Management",
          description: "Fleet registration, compliance dates, maintenance logs, and defect reporting.",
          path: "/admin/vehicles"
        },
        {
          title: "Maintenance Planner",
          description: "Workshop schedule, 6-week inspections, service due dates, and open defects.",
          path: "/admin/maintenance"
        },
        {
          title: "Invoicing & Billing",
          description: "Freight invoice generation, POD-linked billing, and payment status tracking.",
          path: "/admin/billing"
        },
        {
          title: "GPS / Live Tracking",
          description: "Current location, speed, ETA, and last ping visibility for every active truck.",
          path: "/admin/tracking"
        },
        {
          title: "Control Room Alerts",
          description: "Delay, breakdown, compliance breach, and reassignment escalations.",
          path: "/admin/alerts"
        }
      ],
      employeeRequests: employeeRows.map(e => ({
        id: e.id,
        name: e.name,
        email: e.email,
        identity: `${e.employee_code || "No code"} · ${e.job_title || "Role pending"}`,
        department: e.department || "Not selected",
        status: e.approval_status,
        access: parseAccessModules(e.access_modules),
        tone: e.approval_status === "active" ? "success" : e.approval_status === "rejected" ? "danger" : "warning"
      })),
      fleetSummary: { total: fleet.total, free: fleet.free, onRoad: fleet.onRoad, booked: fleet.booked, offRoad: fleet.offRoad, notLegal: fleet.notLegal },
      tripPlans: tripPlanRows.map(t => ({
        id: t.id,
        route: t.origin_hub && t.destination_hub ? `${t.origin_hub} → ${t.destination_hub}` : t.trip_code,
        vehicle: `${t.registration_number || "Unassigned truck"} · ${t.trailer_registration || t.trailer_code || "No trailer"} · ${t.driver_name || "No driver"}`,
        schedule: t.planned_departure ? fmtDate(t.planned_departure) : "Not scheduled",
        status: t.dispatch_status,
        tone: dispatchTone[t.dispatch_status] || "neutral"
      })),
      finance: financeRows.map(i => ({
        invoice: i.invoice_no,
        client: i.client_name,
        amount: fmtAmount(i.amount_gbp),
        due: fmtDate(i.due_date),
        status: i.payment_status,
        tone: invoiceTone[i.payment_status] || "neutral"
      })),
      monthlyTrend,
      fleetMap: trackingRows
        .filter(v => v.gps_latitude != null && v.gps_longitude != null)
        .map(v => ({
          id: v.id,
          truck: v.registration_number,
          lat: Number(v.gps_latitude),
          lng: Number(v.gps_longitude),
          status: v.status,
          driver: v.driver_name || "Unassigned",
          speed: describeTruck(v).speed == null ? null : toMph(describeTruck(v).speed),
          lastPing: v.last_ping_at ? fmtDateTime(v.last_ping_at) : null
        })),
      // A truck marked "available" that fails the legal check (expired MOT, insurance, tax, VOR…) is shown
      // as not road-legal, the same rule Dispatch uses, never as a green "available".
      trackingBoard: trackingRows.map(v => {
        const problem = trackingBlockers.get(Number(v.id));
        const notLegal = problem && !["in_transit", "loading"].includes(v.status);
        return {
          truck: v.registration_number,
          driver: v.driver_name || "Unassigned",
          location: v.current_location || "No ping",
          status: notLegal ? "not road-legal" : v.status.replace("_", " "),
          note: notLegal ? problem.all.join(", ") : describeTruck(v).speed == null ? "No live GPS" : `${toMph(describeTruck(v).speed)} mph`,
          eta: fmtDayTime(v.eta),
          tone: notLegal ? "danger" : problem ? "warning" : vehicleTone[v.status] || "neutral"
        };
      }),
      alerts: alertRows.map(a => ({
        title: a.title,
        description: a.description,
        tone: severityTone(a.severity)
      }))
    });
  } catch (error) {
    res.status(500).json({
      message: "Dashboard data error",
      error: error.message
    });
  }
};

exports.getEmployees = async (_req, res) => {
  try {
    await ensureEmployeeAuthSchema();

    const [rows] = await db.query(
      `SELECT id, name, email, employee_code, phone, department, job_title,
              approval_status, access_modules, workspace_role, created_at
       FROM users
       WHERE role='employee'
       ORDER BY approval_status='pending' DESC, created_at DESC`
    );

    const employees = rows.map(e => ({
      id: e.id,
      name: e.name,
      email: e.email,
      employeeCode: e.employee_code,
      phone: e.phone,
      department: e.department,
      jobTitle: e.job_title,
      approvalStatus: e.approval_status,
      accessModules: parseAccessModules(e.access_modules),
      workspaceRole: isWorkspaceRole(e.workspace_role) ? e.workspace_role : null,
      workspaceRoleLabel: isWorkspaceRole(e.workspace_role) ? WORKSPACE_ROLES[e.workspace_role].label : null,
      createdAt: fmtDate(e.created_at)
    }));

    const counts = employees.reduce((acc, item) => {
      acc.total += 1;
      acc[item.approvalStatus] = (acc[item.approvalStatus] || 0) + 1;
      return acc;
    }, { total: 0, pending: 0, active: 0, rejected: 0 });
    const moduleCoverage = Array.from(employeeModules).map(module => ({
      module,
      label: module.replace("_", " "),
      activeCount: employees.filter(employee => (
        employee.approvalStatus === "active" && employee.accessModules.includes(module)
      )).length
    }));
    const activeWithoutAccess = employees.filter(employee => (
      employee.approvalStatus === "active" && employee.accessModules.length === 0
    )).length;

    res.json({
      header: {
        badge: "Employee access control",
        title: "Admin-controlled employee permissions",
        description: "Approve employee registrations and decide which TMS workspaces each employee can handle."
      },
      highlights: [
        "Employees register themselves with login credentials and work details.",
        "Admin reviews every request before the employee can log in.",
        "Approved employees only see the pages assigned by admin."
      ],
      stats: [
        { label: "Employee requests", value: counts.total, description: "All employee accounts.", change: "Live from users", tone: "neutral" },
        { label: "Waiting approval", value: counts.pending, description: "New registrations needing admin action.", change: "Admin action", tone: "warning" },
        { label: "Active employees", value: counts.active, description: "Can log in to assigned pages.", change: "Access granted", tone: "success" },
        { label: "Rejected", value: counts.rejected, description: "Blocked from employee login.", change: "Access denied", tone: "danger" }
      ],
      accessHealth: [
        { label: "Configured active", value: counts.active - activeWithoutAccess, description: "Active users with at least one page.", change: "Access ready", tone: "success" },
        { label: "Access gaps", value: activeWithoutAccess, description: "Active users without assigned pages.", change: "Needs fix", tone: activeWithoutAccess ? "danger" : "success" },
        { label: "Pages covered", value: moduleCoverage.filter(item => item.activeCount > 0).length, description: "Modules with active users assigned.", change: "Coverage", tone: "neutral" },
        { label: "Pending queue", value: counts.pending, description: "Employees waiting for review.", change: "Admin review", tone: counts.pending ? "warning" : "success" }
      ],
      moduleCoverage,
      modules: Array.from(employeeModules),
      workspaceRoles: workspaceRoleList(),
      employees
    });
  } catch (error) {
    res.status(500).json({ message: "Employees data error", error: error.message });
  }
};

// No email service, so a forgotten password is reset here by an admin. Signs the employee out everywhere.
exports.resetEmployeePassword = async (req, res) => {
  const id = Number(req.params.id);
  const password = String(req.body.password || "");
  if (!id) return res.status(400).json({ message: "Valid employee id is required." });
  if (password.length < 8) return res.status(400).json({ message: "Password must be at least 8 characters." });

  try {
    const hash = await bcrypt.hash(password, 10);
    const [result] = await db.execute(`UPDATE users SET password = ? WHERE id = ? AND role = 'employee'`, [hash, id]);
    if (result.affectedRows === 0) return res.status(404).json({ message: "Employee not found." });
    await revokeUserSessions(id);
    await logActivity(req, { module: "employees", action: "password_reset", entityType: "employee", entityId: id });
    res.json({ message: "Password reset. The employee must sign in again with the new password." });
  } catch (error) {
    res.status(500).json({ message: "Password reset error", error: error.message });
  }
};

exports.updateEmployeeAccess = async (req, res) => {
  const id = Number(req.params.id);
  const { approvalStatus, accessModules } = req.body;
  // Role is optional: omitted = unchanged, null / "" = no role (custom pages only).
  const roleGiven = Object.hasOwn(req.body, "workspaceRole");
  const workspaceRole = req.body.workspaceRole || null;

  if (!id) {
    return res.status(400).json({ message: "Valid employee id is required." });
  }

  if (!["pending", "active", "rejected"].includes(approvalStatus)) {
    return res.status(400).json({ message: "Valid approval status is required." });
  }
  if (workspaceRole && !isWorkspaceRole(workspaceRole)) {
    return res.status(400).json({ message: "Unknown job role." });
  }

  // A role with no pages ticked gets that role's standard pages.
  const requestedModules = Array.isArray(accessModules) && accessModules.length
    ? accessModules
    : workspaceRole ? WORKSPACE_ROLES[workspaceRole].modules : [];
  const cleanModules = requestedModules.filter((module) => employeeModules.has(module));
  // Kept on reject too: login is blocked by status, and re-approving restores the same pages.
  const savedModules = Array.from(new Set(cleanModules));

  if (approvalStatus === "active" && savedModules.length === 0) {
    return res.status(400).json({ message: "Select at least one page before approving employee login." });
  }

  try {
    await ensureEmployeeAuthSchema();
    const [result] = await db.execute(
      `UPDATE users
       SET approval_status = ?, access_modules = ?${roleGiven ? ", workspace_role = ?" : ""}
       WHERE id = ? AND role='employee'`,
      roleGiven
        ? [approvalStatus, JSON.stringify(savedModules), workspaceRole, id]
        : [approvalStatus, JSON.stringify(savedModules), id]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ message: "Employee not found." });
    }
    if (approvalStatus !== "active") {
      await revokeUserSessions(id);
    }

    await logActivity(req, {
      module: "employees",
      action: "access_update",
      entityType: "employee",
      entityId: id,
      details: { approvalStatus, accessModules: savedModules, ...(roleGiven ? { workspaceRole } : {}) }
    });

    res.json({ message: "Employee access updated.", approvalStatus, accessModules: savedModules, ...(roleGiven ? { workspaceRole } : {}) });
  } catch (error) {
    res.status(500).json({ message: "Employee access update error", error: error.message });
  }
};

// Used by controllers/invoiceActionsController.js.
exports.billingHelpers = { VAT_TREATMENTS, ensureInvoiceComplianceSchema, fmtAmount, fmtDate, markOverdueInvoices, nextInvoiceNumber, resolveVat, roundMoney, saveInvoiceLines };
