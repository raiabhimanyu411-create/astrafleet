// The Maintenance "Sheet": one row per truck or trailer, edited cell by cell like a spreadsheet.
// Only renewal dates and the plan of the next full service can be typed. Safety inspection, brake test and MOT
// need a signed record with its document, so those cells are read-only here and open their own form.
const db = require("../db/connection");
const maintenance = require("./maintenanceController");
const { logActivity } = require("../utils/auditLogger");
const { legalDateChangeBlock } = require("../utils/complianceDates");
const { assetComplianceRows } = require("../utils/dispatchCompliance");
const { dateFieldError, ukDateKey, ukDisplayDate } = require("../utils/maintenanceDates");

const MAX_CHANGES = 500;
const LOCK_WAIT_SECONDS = 10;
const OPEN = "('planned','booked','in_progress')";
const dateKey = (value) => (value ? String(value).slice(0, 10) : "");

const text = (label, max) => (value) => {
  const clean = String(value ?? "").trim();
  return clean.length > max ? { error: `${label} can have at most ${max} characters.` } : { value: clean };
};

function renewalDate(label) {
  return (value) => {
    const error = value ? dateFieldError(value, label) : `${label} cannot be emptied. Type the new date instead.`;
    return error ? { error } : { value };
  };
}

function serviceDate(value) {
  if (!value) return { value: "" };
  const error = dateFieldError(value, "Service date");
  if (error) return { error };
  const today = ukDateKey();
  const limit = `${Number(today.slice(0, 4)) + 3}${today.slice(4)}`;
  return value > limit ? { error: `${ukDisplayDate(value)} is more than 3 years away. Check the year.` } : { value };
}

function money(value) {
  const typed = String(value ?? "").replace(/[£,\s]/g, "");
  if (!typed) return { value: "" };
  const amount = Number(typed);
  if (!/^\d+(\.\d{1,2})?$/.test(typed) || amount > 1000000) return { error: "Enter an amount in pounds, for example 450 or 450.50." };
  return { value: String(amount) };
}

// check: what may be typed. save(vehicleId, value, context): writes it, or returns { error }.
const FIELDS = {
  insurance: { label: "Insurance expiry", check: renewalDate("Insurance expiry"), save: saveLegalDate("insurance_expiry", "Insurance") },
  road_tax: { label: "Road tax expiry", check: renewalDate("Road tax expiry"), save: saveLegalDate("road_tax_expiry", "Road Tax") },
  tacho: { label: "Tacho calibration", check: renewalDate("Tacho calibration date"), save: saveTacho },
  service_due: { label: "Next full service", check: serviceDate, save: saveServiceDate },
  garage: { label: "Garage", check: text("Garage", 120), save: saveService("garage_name") },
  cost: { label: "Estimated cost", check: money, save: saveService("estimated_cost_gbp") },
  notes: { label: "Notes", check: text("Notes", 1000), save: saveService("notes") }
};
const FIELD_ORDER = Object.keys(FIELDS);

function saveLegalDate(column, serviceType) {
  return async (vehicleId, value, { req, current }) => {
    // Compared with the date dispatch uses now, so an older copy on the truck cannot be used to extend it.
    const block = await legalDateChangeBlock(db, req, { id: vehicleId, [column]: current }, { [column]: value });
    if (block) return { error: block.body.message };
    await db.query(`UPDATE vehicles SET ${column}=? WHERE id=?`, [value, vehicleId]);
    if (serviceType === "Road Tax") await maintenance.applyRoadTaxCorrection(vehicleId, value);
    else await maintenance.applyCertificateCorrection(vehicleId, serviceType, value);
    return null;
  };
}

// A calibration lasts two years at most, counted from the last one when it is recorded here.
async function saveTacho(vehicleId, value, { req, current }) {
  if (req.sessionUser?.role !== "admin" && value > current) {
    return { error: "Only an admin can extend the tacho calibration date by hand. Record the new calibration in Maintenance instead." };
  }
  const [[last]] = await db.query(
    `SELECT MAX(service_date) AS done FROM maintenance_jobs WHERE vehicle_id=? AND service_type='Tacho Calibration' AND status='completed'`,
    [vehicleId]
  );
  const done = dateKey(last?.done);
  const limit = maintenance.calculateNextDueDate("Tacho Calibration", done || ukDateKey());
  if (value > limit) {
    return {
      error: done
        ? `The last calibration was on ${ukDisplayDate(done)}, so it runs out by ${ukDisplayDate(limit)}. If a new one was done, record it in Maintenance.`
        : `A calibration cannot run past ${ukDisplayDate(limit)}. Check the year.`
    };
  }
  await db.query(`UPDATE vehicles SET tacho_calibration_expiry=? WHERE id=?`, [value, vehicleId]);
  await maintenance.applyCertificateCorrection(vehicleId, "Tacho Calibration", value);
  return null;
}

async function saveServiceDate(vehicleId, value) {
  if (value) return saveService("due_date")(vehicleId, value);
  const error = await maintenance.removeServicePlan(vehicleId);
  return error ? { error } : null;
}

function saveService(column) {
  return async (vehicleId, value) => {
    const saved = value === "" ? (column === "estimated_cost_gbp" ? 0 : null) : value;
    const jobId = await maintenance.planFullService(vehicleId, { [column]: saved });
    return jobId ? null : { error: "Enter the next full service date first. Garage, cost and notes belong to that service." };
  };
}

// { type, ids }: rows for those ids, or all of that type.
async function sheetRows(type, ids = null) {
  if (ids && !ids.length) return [];
  const trailer = type === "trailer";
  const [assets] = await db.query(
    trailer
      ? `SELECT id, registration_number, trailer_code AS fleet_code, trailer_type AS model, NULL AS company_name, NULL AS tacho FROM trailers ${ids ? "WHERE id IN (?)" : ""}`
      : `SELECT id, registration_number, fleet_code, model_name AS model, company_name, tacho_calibration_expiry AS tacho FROM vehicles ${ids ? "WHERE id IN (?)" : ""}`,
    [ids]
  );
  const list = assets.map((asset) => asset.id);
  if (!list.length) return [];
  const due = new Map((await assetComplianceRows(db, type, list)).map((row) => [Number(row.id), row]));
  const [jobs] = trailer ? [[]] : await db.query(
    `SELECT vehicle_id, service_type, due_date, garage_name, estimated_cost_gbp, notes FROM maintenance_jobs
     WHERE vehicle_id IN (?) AND trailer_id IS NULL AND service_type IN ('Full Service','Brake test') AND status IN ${OPEN}
     ORDER BY FIELD(status,'in_progress','booked','planned'), id DESC`,
    [list]
  );
  const openJob = new Map();
  for (const job of jobs) {
    const key = `${job.vehicle_id}:${job.service_type}`;
    if (!openJob.has(key)) openJob.set(key, job);
  }
  return assets.map((asset) => {
    const row = due.get(Number(asset.id)) || {};
    const service = openJob.get(`${asset.id}:Full Service`);
    const values = {
      inspection: dateKey(row.inspection_due),
      mot: dateKey(row.mot_due)
    };
    if (!trailer) {
      Object.assign(values, {
        brake: dateKey(openJob.get(`${asset.id}:Brake test`)?.due_date),
        insurance: dateKey(row.insurance_due),
        road_tax: dateKey(row.road_tax_due),
        tacho: dateKey(asset.tacho),
        service_due: dateKey(service?.due_date),
        garage: service?.garage_name || "",
        cost: Number(service?.estimated_cost_gbp) ? String(Number(service.estimated_cost_gbp)) : "",
        notes: maintenance.isGeneratedMaintenanceNote(service?.notes) ? "" : service?.notes || ""
      });
    }
    return {
      key: `${type}:${asset.id}`,
      type,
      id: asset.id,
      registration: asset.registration_number || asset.fleet_code,
      fleetCode: asset.fleet_code || "",
      model: asset.model || "",
      company: asset.company_name || "",
      blockers: row.blockers?.all || [],
      values
    };
  });
}

exports.getSheet = async (req, res) => {
  try {
    const [trucks, trailers] = [await sheetRows("vehicle"), await sheetRows("trailer")];
    res.json({ today: ukDateKey(), isAdmin: req.sessionUser?.role === "admin", rows: [...trucks, ...trailers] });
  } catch (err) {
    res.status(500).json({ message: "Maintenance sheet error", error: err.message });
  }
};

// Who last changed this cell, for the message when two people change it at the same time.
async function lastChange(vehicleId, field) {
  const [[log]] = await db.query(
    `SELECT actor_name FROM activity_logs
     WHERE module_key='maintenance' AND action_key='sheet_edit' AND entity_type='vehicle' AND entity_id=?
       AND JSON_UNQUOTE(JSON_EXTRACT(details, '$.field'))=? ORDER BY id DESC LIMIT 1`,
    [String(vehicleId), field]
  );
  return log?.actor_name || "";
}

async function saveVehicleChanges(req, vehicleId, changes, results) {
  const lock = `astrafleet_sheet_vehicle_${vehicleId}`;
  const connection = await db.getConnection();
  let locked = false;
  try {
    const [[row]] = await connection.query("SELECT GET_LOCK(?, ?) AS got", [lock, LOCK_WAIT_SECONDS]);
    locked = Number(row.got) === 1;
    if (!locked) {
      for (const { index } of changes) results[index] = { ok: false, message: "Someone else is saving this truck right now. Try again." };
      return;
    }
    // The service date first: garage, cost and notes pasted with it need the plan it makes. Emptied, it goes last.
    const position = ({ field, value }) => (field === "service_due" && !value ? FIELD_ORDER.length : FIELD_ORDER.indexOf(field));
    const ordered = [...changes].sort((a, b) => position(a) - position(b));
    let asset = (await sheetRows("vehicle", [vehicleId]))[0];
    for (const change of ordered) {
      if (!asset) {
        results[change.index] = { ok: false, message: "This truck was not found. Reload the sheet." };
        continue;
      }
      const rule = FIELDS[change.field];
      const current = asset.values[change.field];
      const { value, error } = rule.check(change.value);
      if (error) {
        results[change.index] = { ok: false, message: error };
      } else if (value === current) {
        results[change.index] = { ok: true, value };
      } else if (String(change.from ?? "") !== current) {
        results[change.index] = { ok: false, conflict: true, current, changedBy: await lastChange(vehicleId, change.field) };
      } else {
        try {
          const refused = await rule.save(vehicleId, value, { req, current });
          if (refused) {
            results[change.index] = { ok: false, message: refused.error };
            continue;
          }
          results[change.index] = { ok: true, value };
          await logActivity(req, {
            module: "maintenance", action: "sheet_edit", entityType: "vehicle", entityId: vehicleId, entityLabel: asset.registration,
            details: { field: change.field, label: rule.label, from: current, to: value }
          });
          [asset] = await sheetRows("vehicle", [vehicleId]);
        } catch (err) {
          console.error("[Maintenance sheet] save failed:", err.message);
          results[change.index] = { ok: false, message: "This cell could not be saved. Try again." };
        }
      }
    }
  } finally {
    if (locked) await connection.query("SELECT RELEASE_LOCK(?)", [lock]).catch(() => connection.destroy());
    connection.release();
  }
}

// body: { changes: [{ row: "vehicle:12", field, value, from }] }. from: what the person saw in the cell.
// Each cell is saved or refused on its own; the answer has one result per change, in the same order.
exports.saveSheet = async (req, res) => {
  try {
    const changes = req.body?.changes;
    if (!Array.isArray(changes) || !changes.length) return res.status(400).json({ message: "Nothing to save." });
    if (changes.length > MAX_CHANGES) return res.status(400).json({ message: `Save at most ${MAX_CHANGES} cells at a time.` });
    const results = new Array(changes.length);
    const byVehicle = new Map();
    changes.forEach((change, index) => {
      const [type, id] = String(change?.row || "").split(":");
      const vehicleId = Number(id);
      if (!Object.hasOwn(FIELDS, change?.field)) {
        results[index] = { ok: false, message: "This cell cannot be typed in the sheet. Open it to record the work with its document." };
      } else if (type !== "vehicle" || !Number.isInteger(vehicleId) || vehicleId < 1) {
        results[index] = { ok: false, message: type === "trailer" ? "This does not apply to trailers." : "This truck was not found. Reload the sheet." };
      } else {
        if (!byVehicle.has(vehicleId)) byVehicle.set(vehicleId, []);
        byVehicle.get(vehicleId).push({ ...change, index });
      }
    });
    for (const [vehicleId, list] of byVehicle) await saveVehicleChanges(req, vehicleId, list, results);
    res.json({ results, rows: await sheetRows("vehicle", [...byVehicle.keys()]) });
  } catch (err) {
    res.status(500).json({ message: "Maintenance sheet save error", error: err.message });
  }
};

// Every change of one cell made in the sheet, newest first.
exports.getCellHistory = async (req, res) => {
  try {
    const [type, id] = String(req.query.row || "").split(":");
    const field = String(req.query.field || "");
    if (type !== "vehicle" || !Number.isInteger(Number(id)) || !Object.hasOwn(FIELDS, field)) return res.status(400).json({ message: "Choose a cell that can be typed in." });
    const [logs] = await db.query(
      `SELECT id, actor_name, created_at, details FROM activity_logs
       WHERE module_key='maintenance' AND action_key='sheet_edit' AND entity_type='vehicle' AND entity_id=?
         AND JSON_UNQUOTE(JSON_EXTRACT(details, '$.field'))=? ORDER BY id DESC LIMIT 50`,
      [String(Number(id)), field]
    );
    res.json({
      changes: logs.map((log) => {
        const details = typeof log.details === "string" ? JSON.parse(log.details) : log.details;
        return { id: log.id, by: log.actor_name || "Unknown", at: String(log.created_at).slice(0, 16), from: details.from, to: details.to };
      })
    });
  } catch (err) {
    res.status(500).json({ message: "Cell history error", error: err.message });
  }
};
