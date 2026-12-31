const bcrypt = require("bcrypt");
const db = require("../db/connection");
const { logActivity } = require("../utils/auditLogger");
const { clearOwnPasswordTries, countOwnPasswordTry, ownPasswordPause } = require("../middleware/loginLimit");
const { dateTimeKey, fmtUkDateTime } = require("../utils/jobDateTimes");

// Every admin-editable setting lives here. `default` is the value the app used before
// the Settings page existed, so a fresh install (or "Reset to default") behaves exactly as before.
// Fields: group, label, help, unit, default, min, max, positive (must be > 0), integer, options.
// Text settings: type "text", maxLength, multiline, format (see TEXT_FORMATS). Empty is allowed.
// sensitive: changing it asks for the admin's password (what customers read on an invoice, where they pay).
// display: shown in another unit on the page (km saved, miles shown); perUnit = saved units in one shown unit.
const SETTINGS = [
  // ── Your company (printed on invoices as the supplier) ──
  { key: "company_legal_name", group: "company", type: "text", format: "name", sensitive: true, label: "Legal company name", default: "", maxLength: 120,
    help: "As registered at Companies House. Filled in as the supplier on every new invoice." },
  { key: "company_address", group: "company", type: "text", format: "address", sensitive: true, multiline: true, label: "Registered address", default: "", maxLength: 250,
    help: "Printed on invoices. Include the postcode." },
  { key: "company_yard_address", group: "company", type: "text", format: "address", label: "Our yard address", default: "", maxLength: 250,
    help: "Used by \"Come back to our yard\" on a job. End it with the postcode. Empty = the job's collection address." },
  { key: "company_vat_number", group: "company", type: "text", format: "vat", sensitive: true, label: "VAT number", default: "", maxLength: 20,
    help: "Required on invoices that charge VAT, e.g. GB123456789." },
  { key: "company_contact", group: "company", type: "text", format: "contact", label: "Phone or email for invoices", default: "", maxLength: 120,
    help: "Printed on invoices and statements, so customers can ask a question." },
  // ── Bank account (printed on invoices so customers know where to pay) ──
  { key: "company_bank_account_name", group: "bank", type: "text", format: "accountName", sensitive: true, label: "Account name", default: "", maxLength: 70,
    help: "The name on the business bank account." },
  { key: "company_bank_sort_code", group: "bank", type: "text", format: "sortCode", sensitive: true, label: "Sort code", default: "", maxLength: 8,
    help: "6 digits, e.g. 12-34-56." },
  { key: "company_bank_account_number", group: "bank", type: "text", format: "accountNumber", sensitive: true, label: "Account number", default: "", maxLength: 8,
    help: "8 digits." },
  // Bank details from before the three boxes above, as one free text. Read only until the boxes are filled in.
  { key: "company_bank_details", group: "bank", type: "text", hidden: true, label: "Bank details for payment", default: "", maxLength: 250 },
  // ── Job costing ──
  { key: "fuel_price_per_litre", group: "costing", label: "Fuel price", unit: "£ per litre", default: 1.40, min: 0.5, max: 5,
    help: "Diesel price used to estimate fuel cost on a job." },
  { key: "mpg", group: "costing", label: "Fuel economy", unit: "miles per gallon", default: 11.5, min: 3, max: 30,
    help: "Average miles per gallon for trucks without their own figure. Set each truck's own mpg on the Vehicles page (artics are usually 7–9 mpg)." },
  { key: "driver_rate_per_hour", group: "costing", label: "Driver cost", unit: "£ per hour", default: 20, min: 0, max: 1000,
    help: "What one driver hour costs the business." },
  { key: "fleet_cost_per_hour", group: "costing", label: "Truck running cost", unit: "£ per hour", default: 12.05, min: 0, max: 1000,
    help: "Truck cost per hour (lease, tyres, wear) on top of fuel." },
  { key: "adblue_cost_per_mile", group: "costing", label: "AdBlue", unit: "£ per mile", default: 0, min: 0, max: 5,
    help: "AdBlue cost per mile driven (Euro 6 trucks use about 5% of their diesel volume). 0 = not counted." },
  { key: "empty_running_pct", group: "costing", label: "Empty running", unit: "% of loaded miles", default: 0, min: 0, max: 200,
    help: "Extra empty miles to get back (return trip). Added to fuel, AdBlue and time. 0 = not counted; 100 = full empty return." },
  { key: "overhead_pct", group: "costing", label: "Overheads", unit: "% on top of cost", default: 0, min: 0, max: 200,
    help: "Office, insurance, O-licence and admin costs as a share of job cost. 0 = not counted." },
  { key: "margin_pct", group: "costing", label: "Markup on cost", unit: "%", default: 29, min: 0, max: 500,
    help: "Added on top of cost to suggest a job price. This is markup, not margin: 29% markup on cost is a 22.5% profit margin on the price." },
  { key: "avg_speed_mph", group: "costing", label: "Average speed", unit: "mph", default: 40, min: 10, max: 56,
    help: "HGV average speed for route times. Road-router times faster than this are slowed down to it (UK HGVs are limited to 56 mph; 40–45 mph is a realistic average)." },

  // ── Invoices ──
  { key: "invoice_vat_rate", group: "invoices", label: "Default VAT rate", unit: "%", default: 20, options: [20, 5, 0],
    help: "VAT rate filled in on a new invoice. You can still change it per invoice." },
  { key: "invoice_payment_terms_days", group: "invoices", label: "Default payment terms", unit: "days", default: 30, min: 1, max: 365, integer: true,
    help: "Used for the due date when the customer has no payment terms of their own." },

  // ── Reminders ──
  { key: "due_soon_days", group: "reminders", label: "\"Due soon\" warning", unit: "days before", default: 30, min: 1, max: 180, integer: true,
    help: "MOT, insurance, road tax and service dates turn amber this many days before they are due." },

  // ── Maintenance intervals ──
  { key: "new_vehicle_inspection_weeks", group: "maintenance", label: "Safety inspection – new trucks", unit: "weeks", default: 6, options: [6, 10, 12],
    help: "Starting inspection frequency for trucks added from now on. Existing trucks keep their own frequency." },
  { key: "trailer_inspection_weeks", group: "maintenance", label: "Safety inspection – trailers", unit: "weeks", default: 10, min: 4, max: 13, integer: true,
    help: "How often trailers are inspected." },
  { key: "mot_interval_months", group: "maintenance", label: "MOT", unit: "months", default: 12, min: 1, max: 12, integer: true,
    help: "UK law requires an annual MOT for HGVs and trailers. Change only if your operator licence says otherwise." },
  { key: "tacho_interval_months", group: "maintenance", label: "Tachograph calibration", unit: "months", default: 24, min: 1, max: 24, integer: true,
    help: "UK rule is every 2 years." },
  { key: "insurance_interval_months", group: "maintenance", label: "Insurance renewal", unit: "months", default: 12, min: 1, max: 24, integer: true,
    help: "How long a policy runs before renewal." },
  { key: "service_interval_months", group: "maintenance", label: "Full service – time", unit: "months", default: 6, min: 1, max: 36, integer: true,
    help: "A full service is due after this many months…" },
  // Odometers and service records are kept in km; the page shows miles, like job costing.
  { key: "service_interval_km", group: "maintenance", label: "Full service – distance", unit: "km", default: 85000, min: 1000, max: 500000, integer: true,
    display: { unit: "miles", perUnit: 1.609344 },
    help: "…or after this many miles, whichever comes first." }
];

const GROUPS = [
  { key: "costing", title: "Job costing", description: "Used to estimate cost and suggest a price. Each job keeps the rates that applied when it was booked. Tolls, Dartford Crossing, ULEZ / Clean Air Zone and DVS charges are entered per job." },
  { key: "company", title: "Your company", description: "Filled in as the supplier on every new invoice, so nobody has to type it." },
  { key: "bank", title: "Bank account", description: "Printed on every new invoice so customers know where to pay. Fill in all three boxes, or leave all three empty." },
  { key: "invoices", title: "Invoices", description: "Starting values on a new invoice." },
  { key: "reminders", title: "Reminders", description: "When dates start showing as due soon." },
  { key: "maintenance", title: "Maintenance intervals", description: "Saving a change here recalculates the next due date of every truck and trailer from its last completed check.", caution: true }
];

const BY_KEY = Object.fromEntries(SETTINGS.map((s) => [s.key, s]));
const MAINTENANCE_KEYS = new Set(SETTINGS.filter((s) => s.group === "maintenance" && s.key !== "new_vehicle_inspection_weeks").map((s) => s.key));
const DEFAULTS = Object.fromEntries(SETTINGS.map((s) => [s.key, String(s.default)]));

// In-memory copy so synchronous code (maintenance date maths) can read settings.
// Starts at the defaults, refreshed on every read and right after every save.
let cache = { ...DEFAULTS };
let tableReady = false;

async function ensureSettingsTable() {
  if (tableReady) return;
  await db.query(`
    CREATE TABLE IF NOT EXISTS system_settings (
      id            INT AUTO_INCREMENT PRIMARY KEY,
      setting_key   VARCHAR(80) NOT NULL UNIQUE,
      setting_value VARCHAR(255) NOT NULL,
      updated_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB
  `);
  for (const [key, value] of Object.entries(DEFAULTS)) {
    await db.query(
      `INSERT IGNORE INTO system_settings (setting_key, setting_value) VALUES (?, ?)`,
      [key, value]
    );
  }
  await splitOldBankDetails();
  tableReady = true;
}

// Bank details typed before the three boxes existed: moved into them when all three can be read from the text.
// Otherwise the old text stays (and is printed) until somebody fills in the boxes.
async function splitOldBankDetails() {
  const [rows] = await db.query(
    `SELECT setting_key, setting_value FROM system_settings
     WHERE setting_key IN ('company_bank_details','company_bank_account_name','company_bank_sort_code','company_bank_account_number')`);
  const map = Object.fromEntries(rows.map((row) => [row.setting_key, row.setting_value]));
  const old = String(map.company_bank_details || "").trim();
  if (!old || BANK_KEYS.some((key) => String(map[key] || "").trim())) return;
  const parsed = readOldBankDetails(old);
  if (!parsed) return;
  for (const [key, value] of Object.entries(parsed)) {
    await db.query("UPDATE system_settings SET setting_value=? WHERE setting_key=?", [value, key]);
  }
  await db.query("UPDATE system_settings SET setting_value='' WHERE setting_key='company_bank_details'");
  console.log("[Settings] old bank details moved into the account name, sort code and account number boxes");
}

function readOldBankDetails(text) {
  const sort = text.match(/(?<!\d)(\d{2})[\s-]?(\d{2})[\s-]?(\d{2})(?!\d)/);
  const number = text.replace(sort ? sort[0] : "", " ").match(/(?<!\d)(\d{8})(?!\d)/);
  const lines = text.split(/\r?\n|,|;/).map((line) => line.trim()).filter(Boolean);
  const named = lines.find((line) => /name/i.test(line) && line.includes(":"));
  const name = (named ? named.split(":").slice(1).join(":") : lines.find((line) => !/\d/.test(line)) || "").trim();
  if (!sort || !number || textError(BY_KEY.company_bank_account_name, name)) return null;
  return {
    company_bank_account_name: name,
    company_bank_sort_code: `${sort[1]}-${sort[2]}-${sort[3]}`,
    company_bank_account_number: number[1]
  };
}

async function getSettingsMap() {
  await ensureSettingsTable();
  const [rows] = await db.query(`SELECT setting_key, setting_value FROM system_settings`);
  const map = { ...DEFAULTS };
  for (const row of rows) map[row.setting_key] = row.setting_value;
  cache = map;
  return map;
}

const isText = (def) => def?.type === "text";
const NUMBER_SETTINGS = () => SETTINGS.filter((s) => !isText(s));

const BANK_KEYS = ["company_bank_account_name", "company_bank_sort_code", "company_bank_account_number"];
const UK_POSTCODE = /\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/i;
const digitsOf = (value) => String(value || "").replace(/[\s-]/g, "");

// Each check returns a message, or null when the value is fine. Empty is always fine here.
const TEXT_FORMATS = {
  vat: (v) => (/^(GB)?(\d{9}|\d{12}|GD\d{3}|HA\d{3})$/.test(v.toUpperCase().replace(/\s+/g, "")) ? null : "A UK VAT number is GB followed by 9 digits, e.g. GB123456789."),
  name: (v) => (v.length >= 2 && /[A-Za-z]/.test(v) ? null : "Enter the full company name."),
  address: (v) => (UK_POSTCODE.test(v) ? null : "Add the postcode, e.g. NN11 8RE."),
  contact: (v) => (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) || v.replace(/\D/g, "").length >= 10 ? null : "Enter a phone number or an email address."),
  accountName: (v) => (v.length >= 2 && /[A-Za-z]{2}/.test(v) && /^[A-Za-z0-9 &'.,()\/-]+$/.test(v) ? null : "Enter the name on the bank account (letters, numbers and & ' . , - only)."),
  sortCode: (v) => (/^\d{6}$/.test(digitsOf(v)) ? null : "A sort code is 6 digits, e.g. 12-34-56."),
  accountNumber: (v) => (/^\d{8}$/.test(digitsOf(v)) ? null : "An account number is 8 digits.")
};

function textError(def, value) {
  if (typeof value !== "string") return `${def.label} must be text.`;
  if (value.length > def.maxLength) return `${def.label} can be at most ${def.maxLength} characters. It has ${value.length}.`;
  if (value && TEXT_FORMATS[def.format]) return TEXT_FORMATS[def.format](value);
  return null;
}

// Saved the same way whatever was typed: GB123456789, 12-34-56, 12345678.
function tidyText(def, text) {
  if (def.format === "vat") return text.toUpperCase().replace(/\s+/g, "");
  if (def.format === "sortCode" && text) return digitsOf(text).replace(/^(\d{2})(\d{2})(\d{2})$/, "$1-$2-$3");
  if (def.format === "accountNumber") return digitsOf(text);
  return text;
}

// What an invoice prints under "How to pay": the three boxes, else the old free text.
function bankDetailsText(map = cache) {
  const [name, sort, number] = BANK_KEYS.map((key) => String(map[key] || "").trim());
  if (name || sort || number) return [name && `Account name: ${name}`, sort && `Sort code: ${sort}`, number && `Account number: ${number}`].filter(Boolean).join("\n");
  return String(map.company_bank_details || "").trim();
}

function settingText(key) {
  return String(cache[key] ?? "");
}

// Synchronous read of one setting as a number; falls back to the default if unusable.
function settingNumber(key) {
  const def = BY_KEY[key];
  const value = Number(cache[key]);
  if (!def) return value;
  return validationError(def, value) ? Number(def.default) : value;
}

function validationError(def, value) {
  if (!Number.isFinite(value)) return `${def.label} must be a number.`;
  if (def.options) return def.options.includes(value) ? null : `${def.label} must be one of ${def.options.join(", ")}.`;
  if (def.integer && !Number.isInteger(value)) return `${def.label} must be a whole number.`;
  if (value < def.min || value > def.max || (def.positive && value <= 0)) {
    const shown = (n) => (def.display ? Math.round(n / def.display.perUnit).toLocaleString("en-GB") : n);
    const unit = def.display ? def.display.unit : def.unit;
    return `${def.label} must be ${def.positive ? "above" : "from"} ${shown(def.min)} up to ${shown(def.max)}${unit ? ` ${unit}` : ""}.`;
  }
  return null;
}

function flatValues(map) {
  const values = Object.fromEntries(NUMBER_SETTINGS().map((s) => [s.key, Number(map[s.key])]));
  values.cost_per_mile = Number(((4.546 / values.mpg) * values.fuel_price_per_litre).toFixed(4));
  return values;
}

// GET /api/settings — flat values (the job form reads the costing ones).
// Cost rates and margin: not sent to office roles that must not see the company's margins.
const MONEY_SETTING_KEYS = ["fuel_price_per_litre", "driver_rate_per_hour", "fleet_cost_per_hour", "adblue_cost_per_mile", "overhead_pct", "margin_pct"];

exports.getSettings = async (req, res) => {
  try {
    const values = flatValues(await getSettingsMap());
    if (!require("../utils/workspaceRoles").canSeeMoney(req.sessionUser)) {
      for (const key of MONEY_SETTING_KEYS) delete values[key];
    }
    res.json(values);
  } catch (err) {
    res.status(500).json({ message: "Could not load settings.", error: err.message });
  }
};

// GET /api/settings/schema — everything the admin Settings page needs.
exports.getSettingsSchema = async (req, res) => {
  try {
    const map = await getSettingsMap();
    const oldBank = BANK_KEYS.some((key) => String(map[key] || "").trim()) ? "" : String(map.company_bank_details || "").trim();
    res.json({
      groups: GROUPS,
      settings: SETTINGS.filter((s) => !s.hidden).map((s) => ({ ...s, value: isText(s) ? String(map[s.key] ?? "") : Number(map[s.key]) })),
      oldBankDetails: oldBank,
      lastChanged: await lastChangedByGroup()
    });
  } catch (err) {
    res.status(500).json({ message: "Could not load settings.", error: err.message });
  }
};

// GET /api/settings/defaults — the non-financial defaults other screens need
// (invoice form, vehicle form, maintenance date maths). No costing figures.
exports.getFormDefaults = async (req, res) => {
  try {
    await getSettingsMap();
    res.json({
      ...maintenanceIntervals(),
      invoiceVatRate: settingNumber("invoice_vat_rate"),
      invoicePaymentTermsDays: settingNumber("invoice_payment_terms_days"),
      // Supplier details for new invoices (empty until set on the Settings page).
      company: {
        legalName: settingText("company_legal_name"),
        address: settingText("company_address"),
        vatNumber: settingText("company_vat_number"),
        bankDetails: bankDetailsText()
      }
    });
  } catch (err) {
    res.status(500).json({ message: "Could not load settings.", error: err.message });
  }
};

function maintenanceIntervals() {
  return {
    trailerInspectionWeeks: settingNumber("trailer_inspection_weeks"),
    motMonths: settingNumber("mot_interval_months"),
    tachoMonths: settingNumber("tacho_interval_months"),
    insuranceMonths: settingNumber("insurance_interval_months"),
    serviceMonths: settingNumber("service_interval_months"),
    serviceKm: settingNumber("service_interval_km"),
    newVehicleInspectionWeeks: settingNumber("new_vehicle_inspection_weeks"),
    dueSoonDays: settingNumber("due_soon_days")
  };
}

// Who last changed something in each group, from the Activity report (it already records every save).
// Older names of a setting still count for its group.
const OLD_LABELS = { "Profit margin": "costing", "Bank details for payment": "bank" };
async function lastChangedByGroup() {
  const groupOf = { ...OLD_LABELS, ...Object.fromEntries(SETTINGS.map((s) => [s.label, s.group])) };
  const found = {};
  try {
    const [rows] = await db.query(
      `SELECT actor_name, created_at, details FROM activity_logs
       WHERE module_key='settings' AND action_key='update' ORDER BY id DESC LIMIT 300`);
    for (const row of rows) {
      let changes = [];
      try { changes = (typeof row.details === "string" ? JSON.parse(row.details) : row.details)?.changes || []; } catch { /* an unreadable entry is skipped */ }
      for (const change of changes) {
        const group = groupOf[change.field];
        if (group && !found[group]) found[group] = { by: row.actor_name || "Unknown", at: fmtUkDateTime(dateTimeKey(row.created_at)), raw: dateTimeKey(row.created_at) };
      }
    }
  } catch { /* no Activity report yet */ }
  return found;
}

const sameSetting = (def, a, b) => (isText(def) ? String(a ?? "").trim() === String(b ?? "").trim() : Number(a) === Number(b));

// PUT /api/settings — admin only. Accepts any subset of keys; all-or-nothing.
//   expected: { key: value } as the page loaded it; if another admin changed it since, nothing is saved (409).
//   currentPassword: needed when a company or bank detail printed on invoices changes.
exports.updateSettings = async (req, res) => {
  try {
    const before = await getSettingsMap();
    const updates = {};
    for (const [key, raw] of Object.entries(req.body || {})) {
      const def = BY_KEY[key];
      if (!def || def.hidden) continue;
      if (isText(def)) {
        const text = String(raw ?? "").trim();
        const error = textError(def, text);
        if (error) return res.status(400).json({ message: `${def.label}: ${error}`, key, field: key });
        updates[key] = tidyText(def, text);
        continue;
      }
      const value = raw === "" || raw === null ? NaN : Number(raw);
      const error = validationError(def, value);
      if (error) return res.status(400).json({ message: error, key, field: key });
      updates[key] = String(value);
    }

    const changed = Object.keys(updates).filter((key) => !sameSetting(BY_KEY[key], before[key], updates[key]));

    // Bank account: all three boxes, or none.
    if (changed.some((key) => BANK_KEYS.includes(key))) {
      const after = BANK_KEYS.map((key) => String(key in updates ? updates[key] : before[key] || "").trim());
      const missing = BANK_KEYS.find((key, index) => !after[index]);
      if (after.some(Boolean) && missing) {
        return res.status(400).json({ message: `Fill in all three bank boxes (${BY_KEY[missing].label} is empty), or leave all three empty.`, key: missing, field: missing });
      }
    }

    // Somebody else saved since this page was loaded: do not overwrite their change without them seeing it.
    const expected = req.body?.expected && typeof req.body.expected === "object" ? req.body.expected : null;
    if (expected) {
      const moved = changed.find((key) => key in expected && !sameSetting(BY_KEY[key], expected[key], before[key]));
      if (moved) {
        const last = (await lastChangedByGroup())[BY_KEY[moved].group];
        return res.status(409).json({
          code: "SETTINGS_CHANGED",
          key: moved,
          message: `${BY_KEY[moved].label} was changed${last ? ` by ${last.by}` : " by another admin"} while you were editing. Nothing was saved. The page now shows their values; check your changes and save again.`
        });
      }
    }

    // What customers read on an invoice, and where they pay: only with the admin's own password.
    if (changed.some((key) => BY_KEY[key].sensitive)) {
      const userId = Number(req.sessionUser?.id);
      const password = String(req.body?.currentPassword || "");
      if (!password) return res.status(400).json({ code: "PASSWORD_REQUIRED", field: "currentPassword", message: "Enter your password to change company or bank details." });
      const paused = ownPasswordPause(userId);
      if (paused) return res.status(429).json({ field: "currentPassword", message: paused });
      countOwnPasswordTry(userId);
      const [[user]] = await db.query("SELECT password FROM users WHERE id=?", [userId]);
      if (!user || !(await bcrypt.compare(password, user.password))) {
        return res.status(400).json({ code: "PASSWORD_WRONG", field: "currentPassword", message: "That password is not right." });
      }
      clearOwnPasswordTries(userId);
    }

    // Filling in the bank boxes replaces the old free-text bank details for good.
    const writes = changed.map((key) => [key, updates[key]]);
    if (changed.some((key) => BANK_KEYS.includes(key)) && String(before.company_bank_details || "")) writes.push(["company_bank_details", ""]);
    for (const [key, value] of writes) {
      await db.query(
        `INSERT INTO system_settings (setting_key, setting_value) VALUES (?, ?)
         ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
        [key, value]
      );
    }
    const map = await getSettingsMap();

    if (writes.length) {
      await logActivity(req, {
        module: "settings",
        action: "update",
        entityType: "system_settings",
        entityId: "all",
        entityLabel: "System settings",
        details: { changes: writes.map(([key]) => ({ field: BY_KEY[key].label, from: before[key], to: map[key] })) }
      });
    }

    // New intervals only matter once due dates are recalculated; do it now, in the background.
    const maintenanceChanged = changed.some((key) => MAINTENANCE_KEYS.has(key));
    if (maintenanceChanged) {
      require("./maintenanceController").refreshFleetMaintenance({ previousTrailerWeeks: before.trailer_inspection_weeks })
        .then((result) => console.log("[Settings] maintenance due dates recalculated", result))
        .catch((error) => console.error("[Settings] maintenance recalculation failed:", error.message));
    }

    res.json({
      message: changed.length ? "Settings saved." : "Nothing changed.",
      changed,
      maintenanceRecalculated: maintenanceChanged,
      ...flatValues(map)
    });
  } catch (err) {
    res.status(500).json({ message: "Could not update settings.", error: err.message });
  }
};

exports.getSettingsMap = getSettingsMap;
exports.settingNumber = settingNumber;
exports.settingText = settingText;
exports.bankDetailsText = bankDetailsText;
exports.maintenanceIntervals = maintenanceIntervals;
exports.SETTINGS = SETTINGS;
