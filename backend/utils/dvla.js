// Road tax and MOT dates from DVLA's Vehicle Enquiry Service (trucks only; it knows no insurance dates).
// Off until DVLA_API_KEY is set on the server. Only the registration number is sent.
//   Road tax: DVLA is the source, so its date is saved on the truck (logged).
//   MOT: only shown and compared. The MOT date in the TMS keeps coming from the certificate.
const db = require("../db/connection");
const { logActivity } = require("./auditLogger");
const { legalDateRangeIssue } = require("./complianceDates");
const { isDateKey, ukDateKey } = require("./maintenanceDates");

const LIVE_URL = "https://driver-vehicle-licensing.api.gov.uk/vehicle-enquiry/v1/vehicles";
const TIMEOUT_MS = 10000;
const GAP_MS = 600; // DVLA allows 2 requests a second
const HOUR_MS = 60 * 60 * 1000;

const isDvlaEnabled = () => Boolean(String(process.env.DVLA_API_KEY || "").trim());

function dvlaError(message, status = 502, { stop = false } = {}) {
  return Object.assign(new Error(message), { dvla: true, status, stop });
}

const dateOnly = (value) => (isDateKey(String(value || "").slice(0, 10)) ? String(value).slice(0, 10) : "");

// UK tax always ends on the last day of a month. DVLA's "due" date is the first day without tax, so a due date on
// the 1st means the tax ends the day before.
function taxExpiryFromDue(due) {
  const key = dateOnly(due);
  if (!key || !key.endsWith("-01")) return key;
  const date = new Date(`${key}T12:00:00Z`);
  date.setUTCDate(0);
  return date.toISOString().slice(0, 10);
}

async function lookUp(registration) {
  if (!isDvlaEnabled()) throw dvlaError("The DVLA check is not switched on yet. The company's DVLA key has to be added on the server.", 409, { stop: true });
  let response;
  try {
    response = await fetch(process.env.DVLA_API_URL || LIVE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": String(process.env.DVLA_API_KEY).trim() },
      body: JSON.stringify({ registrationNumber: String(registration).replace(/[^A-Za-z0-9]/g, "").toUpperCase() }),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
  } catch (_error) {
    throw dvlaError("DVLA did not answer. Try again in a few minutes.", 502, { stop: true });
  }
  if (response.status === 404) throw dvlaError("DVLA has no vehicle with this registration number.", 404);
  if (response.status === 400) throw dvlaError("DVLA does not accept this registration number.", 400);
  if ([401, 403].includes(response.status)) throw dvlaError("DVLA refused the key. Check the DVLA key on the server.", 502, { stop: true });
  if (response.status === 429) throw dvlaError("Too many DVLA checks at once. Try again in a few minutes.", 429, { stop: true });
  if (!response.ok) throw dvlaError("DVLA is not available right now. Try again later.", 502, { stop: true });
  const data = await response.json().catch(() => null);
  if (!data || typeof data !== "object") throw dvlaError("DVLA sent an answer that could not be read. Try again later.");
  return {
    make: String(data.make || ""),
    colour: String(data.colour || ""),
    fuelType: String(data.fuelType || ""),
    year: Number(data.yearOfManufacture) || null,
    taxStatus: String(data.taxStatus || "").slice(0, 60),
    taxExpiry: taxExpiryFromDue(data.taxDueDate),
    motStatus: String(data.motStatus || "").slice(0, 60),
    motExpiry: dateOnly(data.motExpiryDate)
  };
}

const isTaxed = (status) => String(status || "").toLowerCase() === "taxed";

// The road tax date to save, or "": a date that has not passed only counts while DVLA says the truck is taxed.
function taxDateToSave(found) {
  if (!found.taxExpiry || legalDateRangeIssue("road_tax_expiry", found.taxExpiry)) return "";
  return isTaxed(found.taxStatus) || found.taxExpiry < ukDateKey() ? found.taxExpiry : "";
}

// Checks one truck and saves the answer. Returns { roadTaxChanged }.
async function checkVehicle(req, vehicle) {
  let found;
  try {
    found = await lookUp(vehicle.registration_number);
  } catch (error) {
    if (!error.dvla || error.stop) throw error;
    await db.query("UPDATE vehicles SET dvla_checked_at=NOW(), dvla_error=? WHERE id=?", [error.message, vehicle.id]);
    return { roadTaxChanged: false };
  }
  await db.query(
    `UPDATE vehicles SET dvla_checked_at=NOW(), dvla_error=NULL, dvla_tax_status=?, dvla_tax_expiry=?, dvla_mot_status=?, dvla_mot_expiry=? WHERE id=?`,
    [found.taxStatus || null, found.taxExpiry || null, found.motStatus || null, found.motExpiry || null, vehicle.id]
  );
  const { assetComplianceRows } = require("./dispatchCompliance");
  const [current] = await assetComplianceRows(db, "vehicle", [vehicle.id]);
  const before = dateOnly(current?.road_tax_due);
  const next = taxDateToSave(found);
  if (!next || next === before) return { roadTaxChanged: false };
  await db.query("UPDATE vehicles SET road_tax_expiry=? WHERE id=?", [next, vehicle.id]);
  if (!(await require("../controllers/maintenanceController").applyRoadTaxCorrection(vehicle.id, next))) {
    await db.query(
      "UPDATE maintenance_jobs SET due_date=? WHERE vehicle_id=? AND service_type='Road Tax' AND status IN ('planned','booked','in_progress')",
      [next, vehicle.id]
    );
  }
  await logActivity(req, {
    module: "maintenance", action: "dvla_road_tax", entityType: "vehicle", entityId: vehicle.id, entityLabel: vehicle.registration_number,
    details: { source: "DVLA", taxStatus: found.taxStatus, previousRoadTaxExpiry: before || null, roadTaxExpiry: next }
  });
  return { roadTaxChanged: true };
}

let running = null;
// Checks many trucks one after the other. Only one run at a time. onlyStale: those not checked today.
function checkFleet(req, { onlyStale = false } = {}) {
  if (!running) {
    running = (async () => {
      const [vehicles] = await db.query(
        `SELECT id, registration_number FROM vehicles ${onlyStale ? "WHERE dvla_checked_at IS NULL OR dvla_checked_at < CURDATE()" : ""} ORDER BY dvla_checked_at, id`
      );
      const result = { checked: 0, roadTaxChanged: 0, message: "" };
      for (const vehicle of vehicles) {
        try {
          const { roadTaxChanged } = await checkVehicle(req, vehicle);
          result.checked += 1;
          if (roadTaxChanged) result.roadTaxChanged += 1;
        } catch (error) {
          if (!error.dvla) throw error;
          result.message = error.message;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, GAP_MS));
      }
      return result;
    })().finally(() => { running = null; });
  }
  return running;
}

// What DVLA says against what the TMS has, for the screen.
async function dvlaState() {
  const [rows] = await db.query(
    `SELECT id, registration_number, status, dvla_checked_at, dvla_tax_status, dvla_tax_expiry, dvla_mot_status, dvla_mot_expiry, dvla_error
     FROM vehicles ORDER BY registration_number`
  );
  const { assetComplianceRows } = require("./dispatchCompliance");
  const current = new Map((await assetComplianceRows(db, "vehicle", rows.map((row) => row.id))).map((row) => [Number(row.id), row]));
  const problems = [];
  for (const row of rows.filter((item) => item.dvla_checked_at)) {
    const add = (what, detail, tone) => problems.push({ vehicleId: row.id, registration: row.registration_number, what, detail, tone });
    if (row.dvla_error) { add("Not found", row.dvla_error, "warning"); continue; }
    if (row.dvla_tax_status && !isTaxed(row.dvla_tax_status)) add("Road tax", `DVLA says "${row.dvla_tax_status}".`, "danger");
    const ours = dateOnly(current.get(Number(row.id))?.mot_due);
    const theirs = dateOnly(row.dvla_mot_expiry);
    if (theirs && theirs !== ours) {
      add("MOT", `DVLA has ${theirs.split("-").reverse().join("/")}, the TMS has ${ours ? ours.split("-").reverse().join("/") : "no date"}. ${theirs > ours ? "Record the new certificate." : "Check the certificate."}`,
        theirs < ours ? "danger" : "warning");
    }
  }
  const checked = rows.map((row) => String(row.dvla_checked_at || "")).filter(Boolean).sort();
  return { enabled: isDvlaEnabled(), running: Boolean(running), trucks: rows.length, checkedTrucks: checked.length, lastCheckedAt: checked.pop() || null, problems };
}

// Every truck once a day, from 5 in the morning UK time. Looks every hour, so a restart loses nothing.
function startDailyChecks() {
  if (!isDvlaEnabled()) return;
  const system = { headers: {}, sessionUser: { id: null, name: "DVLA daily check", role: "system" } };
  const run = () => {
    const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", hourCycle: "h23" }).format(new Date()));
    if (hour < 5) return;
    checkFleet(system, { onlyStale: true })
      .then((result) => { if (result.checked || result.message) console.log("[DVLA] daily check", result); })
      .catch((error) => console.error("[DVLA] daily check failed:", error.message));
  };
  run();
  setInterval(run, HOUR_MS).unref();
}

module.exports = { checkFleet, checkVehicle, dvlaState, isDvlaEnabled, isTaxed, lookUp, startDailyChecks, taxDateToSave, taxExpiryFromDue };
