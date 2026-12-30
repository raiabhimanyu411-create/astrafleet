// Settings → Clean database: removes chosen jobs, invoices, trucks, trailers, drivers or customers for good, together
// with everything that hangs on them, and keeps a safety copy in the database for 30 days so it can be undone.
// Never touched: admin and employee logins, settings and the activity log (a tamper-evident chain).
const { releaseTrailer, releaseVehicle, bookTrailer, bookVehicle } = require("./assetStatus");

const KEEP_DAYS = 30;
const CHUNK = 500;
const OPEN = new Set(["planned", "loading", "active"]);

// What can be chosen, how it is listed, and what the office should know before deleting it.
const TYPES = {
  jobs: {
    table: "trips", one: "job", many: "jobs", label: "trip_code",
    sql: `SELECT t.id, t.trip_code AS name, CONCAT_WS(' · ', t.client_name, DATE_FORMAT(t.planned_departure, '%d %b %Y')) AS detail,
            IF(t.deleted_at IS NULL, t.dispatch_status, 'deleted') AS status FROM trips t`,
    search: ["t.trip_code", "t.client_name", "t.reference", "t.load_id", "t.pickup_address", "t.drop_address"], order: "t.id DESC"
  },
  invoices: {
    table: "invoices", one: "invoice", many: "invoices", label: "invoice_no",
    sql: `SELECT i.id, i.invoice_no AS name, CONCAT_WS(' · ', i.client_name, CONCAT('£', FORMAT(i.amount_gbp, 2)), DATE_FORMAT(i.issued_at, '%d %b %Y')) AS detail,
            IF(i.deleted_at IS NULL, i.payment_status, 'deleted') AS status FROM invoices i`,
    search: ["i.invoice_no", "i.client_name"], order: "i.id DESC"
  },
  vehicles: {
    table: "vehicles", one: "truck", many: "trucks", label: "registration_number",
    sql: `SELECT v.id, v.registration_number AS name, CONCAT_WS(' · ', v.fleet_code, v.model_name) AS detail, v.status FROM vehicles v`,
    search: ["v.registration_number", "v.fleet_code", "v.model_name"], order: "v.registration_number"
  },
  trailers: {
    table: "trailers", one: "trailer", many: "trailers", label: "trailer_code",
    sql: `SELECT r.id, COALESCE(r.registration_number, r.trailer_code) AS name, r.trailer_code AS detail, r.status FROM trailers r`,
    search: ["r.registration_number", "r.trailer_code"], order: "r.trailer_code"
  },
  drivers: {
    table: "drivers", one: "driver", many: "drivers", label: "full_name",
    sql: `SELECT d.id, d.full_name AS name, CONCAT_WS(' · ', d.employee_code, d.phone) AS detail, IF(d.archived_at IS NULL, d.shift_status, 'archived') AS status FROM drivers d`,
    search: ["d.full_name", "d.employee_code", "d.phone"], order: "d.full_name"
  },
  customers: {
    table: "customers", one: "customer", many: "customers", label: "company_name",
    sql: `SELECT c.id, c.company_name AS name, CONCAT_WS(' · ', c.contact_name, c.postcode) AS detail, c.account_status AS status FROM customers c`,
    search: ["c.company_name", "c.contact_name", "c.postcode"], order: "c.company_name"
  }
};

// Parents first: rows are put back in this order and deleted in the reverse order.
const ORDER = [
  "users", "customers", "vehicles", "trailers", "drivers", "trips", "invoices", "defect_reports", "compliance_inspections", "compliance_mot_tests",
  "maintenance_jobs", "invoice_payments", "invoice_lines", "invoice_credits", "job_stops", "job_goods", "job_drop_outcomes", "job_handovers", "job_notes", "job_history", "job_geofence_events", "truck_path_points", "driver_job_status_events", "driver_shifts",
  "driver_walkarounds", "driver_expenses", "driver_messages", "driver_odometer_logs", "driver_documents", "driver_push_tokens", "control_room_alerts",
  "vehicle_documents", "vehicle_inspections", "vehicle_tyres", "trailer_inspections", "trailer_maintenance_records", "maintenance_records",
  "maintenance_document_archive", "maintenance_job_notes", "vor_history", "compliance_daily_checks", "compliance_frequency_history", "compliance_missed_inspections",
  "compliance_recalls", "compliance_inspection_items", "compliance_documents", "vendor_payouts"
];

// What the office calls the linked records in the preview.
const LABELS = {
  users: "driver logins", customers: "customers", vehicles: "trucks", trailers: "trailers", drivers: "drivers", trips: "jobs", invoices: "invoices",
  defect_reports: "defect reports", compliance_inspections: "DVSA inspections", compliance_mot_tests: "MOT tests", maintenance_jobs: "maintenance jobs",
  invoice_payments: "invoice payments", invoice_lines: "invoice lines", invoice_credits: "credit notes", job_stops: "job stops", job_goods: "goods lines", job_drop_outcomes: "delivery proofs", job_handovers: "driver or truck changes",
  job_notes: "office notes", job_history: "job history lines", job_geofence_events: "GPS arrival records", truck_path_points: "GPS points of the road driven",
  driver_job_status_events: "job timeline entries", driver_shifts: "driver shifts", driver_walkarounds: "walkaround checks", driver_expenses: "driver expenses",
  driver_messages: "chat messages", driver_odometer_logs: "odometer readings", driver_documents: "driver documents", driver_push_tokens: "phone registrations",
  control_room_alerts: "alerts", vehicle_documents: "truck documents", vehicle_inspections: "truck inspections", vehicle_tyres: "tyre records",
  trailer_inspections: "trailer inspections", trailer_maintenance_records: "trailer service records", maintenance_records: "truck service records",
  maintenance_document_archive: "archived documents", maintenance_job_notes: "maintenance notes", vor_history: "off-road records", compliance_daily_checks: "daily checks",
  compliance_frequency_history: "inspection interval changes", compliance_missed_inspections: "missed inspections", compliance_recalls: "recalls",
  compliance_inspection_items: "inspection checklist lines", compliance_documents: "compliance documents", vendor_payouts: "supplier payments"
};

const JOB_ROWS = ["job_stops", "job_goods", "job_drop_outcomes", "job_handovers", "job_history", "job_geofence_events", "truck_path_points", "driver_job_status_events", "driver_walkarounds", "driver_expenses", "driver_messages", "driver_odometer_logs", "control_room_alerts", "invoices"];
const VEHICLE_ROWS = ["truck_path_points", "defect_reports", "maintenance_document_archive", "maintenance_jobs", "maintenance_records", "vehicle_documents", "vehicle_inspections", "vehicle_tyres", "driver_odometer_logs", "control_room_alerts"];
const TRAILER_ROWS = ["defect_reports", "maintenance_document_archive", "maintenance_jobs", "trailer_inspections", "trailer_maintenance_records"];
const DRIVER_ROWS = ["driver_documents", "driver_expenses", "driver_messages", "driver_odometer_logs", "driver_push_tokens", "driver_shifts", "driver_walkarounds"];
const ASSET_ROWS = ["compliance_daily_checks", "compliance_frequency_history", "compliance_inspections", "compliance_missed_inspections", "compliance_mot_tests", "compliance_recalls", "vor_history"];
// Rows that go with a row of another table.
const SECOND_LEVEL = [
  ["trips", "job_notes", "job_id"], ["invoices", "invoice_payments", "invoice_id"], ["invoices", "invoice_lines", "invoice_id"], ["invoices", "invoice_credits", "invoice_id"], ["maintenance_jobs", "maintenance_job_notes", "job_id"],
  ["compliance_inspections", "compliance_inspection_items", "inspection_id"], ["compliance_inspections", "compliance_documents", "inspection_id"], ["compliance_mot_tests", "compliance_documents", "mot_test_id"]
];
// Rows that stay (a kept truck's defects, a kept job's timeline) but must stop pointing at something that is gone.
const LINKS = [
  ["trips", "defect_reports", "trip_id"], ["drivers", "defect_reports", "driver_id"], ["drivers", "driver_job_status_events", "driver_id"], ["drivers", "control_room_alerts", "driver_id"],
  ["drivers", "job_handovers", "from_driver_id"], ["drivers", "job_handovers", "to_driver_id"], ["vehicles", "drivers", "assigned_vehicle_id"], ["customers", "job_goods", "customer_id"],
  ["defect_reports", "maintenance_jobs", "defect_id"], ["defect_reports", "compliance_daily_checks", "defect_id"], ["defect_reports", "compliance_inspection_items", "defect_id"],
  ["maintenance_jobs", "maintenance_jobs", "chosen_after_job_id"], ["maintenance_jobs", "maintenance_jobs", "recurrence_source_job_id"]
];

const plural = (n, type) => `${n} ${n === 1 ? type.one : type.many}`;
const chunks = ids => Array.from({ length: Math.ceil(ids.length / CHUNK) }, (_, i) => ids.slice(i * CHUNK, (i + 1) * CHUNK));
const q = name => `\`${name}\``;

let schemaReady = null;
function ensureCleanupSchema(db) {
  schemaReady ||= (async () => {
    await db.query(`CREATE TABLE IF NOT EXISTS data_cleanups (
      id INT AUTO_INCREMENT PRIMARY KEY, created_at DATETIME NOT NULL, created_by VARCHAR(120), summary TEXT NOT NULL,
      row_count INT NOT NULL DEFAULT 0, restored_at DATETIME DEFAULT NULL, restored_by VARCHAR(120) DEFAULT NULL)`);
    await db.query(`CREATE TABLE IF NOT EXISTS data_cleanup_rows (
      id INT AUTO_INCREMENT PRIMARY KEY, cleanup_id INT NOT NULL, kind ENUM('row','link') NOT NULL, table_name VARCHAR(64) NOT NULL,
      column_name VARCHAR(64) DEFAULT NULL, row_data LONGTEXT NOT NULL,
      INDEX idx_cleanup_rows (cleanup_id, kind, table_name),
      FOREIGN KEY (cleanup_id) REFERENCES data_cleanups(id) ON DELETE CASCADE)`);
  })().catch(error => { schemaReady = null; throw error; });
  return schemaReady;
}

async function readColumns(conn) {
  const [rows] = await conn.query(`SELECT TABLE_NAME AS t, COLUMN_NAME AS c, DATA_TYPE AS k FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() ORDER BY ORDINAL_POSITION`);
  const map = new Map();
  for (const { t, c, k } of rows) {
    if (!map.has(t)) map.set(t, new Map());
    map.get(t).set(c, k);
  }
  return map;
}

// Everything that would go, without changing anything.
async function buildPlan(conn, { chosen, withLinkedJobs = false, everything = false }) {
  const columns = await readColumns(conn);
  const gone = new Map(ORDER.filter(table => columns.has(table)).map(table => [table, new Set()]));
  const has = (table, column) => gone.has(table) && columns.get(table).has(column);
  const idsOf = table => [...(gone.get(table) || [])];
  const add = (table, rows) => rows.forEach(row => gone.get(table).add(row.id));
  async function addWhere(table, column, ids, extra = "") {
    if (!has(table, column)) return;
    for (const part of chunks(ids)) add(table, (await conn.query(`SELECT id FROM ${q(table)} WHERE ${q(column)} IN (?)${extra}`, [part]))[0]);
  }

  const linkedJobs = [];
  if (everything) {
    for (const table of gone.keys()) add(table, (await conn.query(`SELECT id FROM ${q(table)}${table === "users" ? " WHERE role='driver'" : ""}`))[0]);
  } else {
    for (const [key, type] of Object.entries(TYPES)) await addWhere(type.table, "id", chosen[key] || []);
    // A job cannot stay without its truck, trailer, driver or customer. Jobs already in the bin go without asking.
    const jobsUsing = new Map();
    for (const [table, column] of [["vehicles", "vehicle_id"], ["trailers", "trailer_id"], ["drivers", "driver_id"], ["customers", "customer_id"]]) {
      for (const part of chunks(idsOf(table))) {
        const [rows] = await conn.query(`SELECT id, trip_code, client_name, deleted_at FROM trips WHERE ${column} IN (?)`, [part]);
        rows.forEach(row => jobsUsing.set(row.id, row));
      }
    }
    for (const row of jobsUsing.values()) {
      if (gone.get("trips").has(row.id)) continue;
      if (!row.deleted_at) linkedJobs.push({ id: row.id, code: row.trip_code, client: row.client_name });
      if (row.deleted_at || withLinkedJobs) gone.get("trips").add(row.id);
    }
    const trips = idsOf("trips"), drivers = idsOf("drivers");
    for (const table of JOB_ROWS) await addWhere(table, "trip_id", trips);
    // An invoice for several jobs goes when one of its jobs goes.
    if (has("invoice_lines", "trip_id")) for (const part of chunks(trips)) add("invoices", (await conn.query("SELECT DISTINCT invoice_id AS id FROM invoice_lines WHERE trip_id IN (?)", [part]))[0]);
    for (const table of VEHICLE_ROWS) await addWhere(table, "vehicle_id", idsOf("vehicles"));
    for (const table of TRAILER_ROWS) await addWhere(table, "trailer_id", idsOf("trailers"));
    for (const table of DRIVER_ROWS) await addWhere(table, "driver_id", drivers);
    await addWhere("control_room_alerts", "driver_id", drivers, " AND trip_id IS NULL AND vehicle_id IS NULL");
    for (const table of ASSET_ROWS) {
      await addWhere(table, "asset_id", idsOf("vehicles"), " AND asset_type='vehicle'");
      await addWhere(table, "asset_id", idsOf("trailers"), " AND asset_type='trailer'");
    }
    for (const [parent, table, column] of SECOND_LEVEL) await addWhere(table, column, idsOf(parent));
    for (const part of chunks(drivers)) add("users", (await conn.query("SELECT u.id FROM users u JOIN drivers d ON d.user_id=u.id WHERE d.id IN (?) AND u.role='driver'", [part]))[0]);
  }

  const links = [];
  for (const [parent, table, column] of LINKS) {
    if (!has(table, column)) continue;
    const ids = [];
    for (const part of chunks(idsOf(parent))) {
      const [rows] = await conn.query(`SELECT id FROM ${q(table)} WHERE ${q(column)} IN (?)`, [part]);
      ids.push(...rows.map(row => row.id).filter(id => !gone.get(table).has(id)));
    }
    if (ids.length) links.push({ table, column, ids });
  }

  const count = table => gone.get(table)?.size || 0;
  const total = [...gone.values()].reduce((sum, ids) => sum + ids.size, 0);
  const main = Object.values(TYPES).filter(type => count(type.table)).map(type => ({ label: count(type.table) === 1 ? type.one : type.many, count: count(type.table) }));
  const linked = [...gone].filter(([table, ids]) => ids.size && !Object.values(TYPES).some(type => type.table === table)).map(([table, ids]) => ({ label: LABELS[table], count: ids.size }));
  return { gone, links, columns, linkedJobs, blocked: !everything && !withLinkedJobs && linkedJobs.length > 0, total, main, linked, warnings: await warningsFor(conn, gone) };
}

async function warningsFor(conn, gone) {
  const warnings = [];
  const countOf = async (table, where) => {
    let total = 0;
    for (const part of chunks([...(gone.get(table) || [])])) total += Number((await conn.query(`SELECT COUNT(*) AS n FROM ${q(table)} WHERE id IN (?) AND ${where}`, [part]))[0][0].n);
    return total;
  };
  const running = await countOf("trips", "deleted_at IS NULL AND dispatch_status IN ('loading','active')");
  if (running) warnings.push(`${plural(running, TYPES.jobs)} ${running === 1 ? "is" : "are"} running right now. ${running === 1 ? "It" : "They"} will disappear from the driver's phone.`);
  const sent = await countOf("invoices", "payment_status <> 'draft'");
  if (sent) warnings.push(`${plural(sent, TYPES.invoices)} ${sent === 1 ? "is" : "are"} not a draft. HMRC expects real invoices to be kept for 6 years.`);
  const checks = ["compliance_inspections", "compliance_mot_tests", "defect_reports", "maintenance_jobs", "vehicle_inspections", "trailer_inspections", "driver_walkarounds"].reduce((sum, table) => sum + (gone.get(table)?.size || 0), 0);
  if (checks) warnings.push(`${checks} maintenance or safety ${checks === 1 ? "record goes" : "records go"} too. DVSA expects real ones to be kept for 15 months.`);
  return warnings;
}

// The caller holds a transaction. Copies the rows first, then deletes them.
async function applyPlan(conn, plan, { actor, now, everything }) {
  const { gone, links, columns } = plan;
  const trips = [...gone.get("trips")];
  const openJobs = [], assets = { vehicles: new Set(), trailers: new Set() }, onTheRoad = new Set();
  for (const part of chunks(trips)) {
    const [rows] = await conn.query("SELECT id, dispatch_status, deleted_at, driver_id, vehicle_id, trailer_id FROM trips WHERE id IN (?) FOR UPDATE", [part]);
    for (const row of rows) {
      if (row.deleted_at || !OPEN.has(row.dispatch_status)) continue;
      openJobs.push(row);
      if (row.vehicle_id && !gone.get("vehicles").has(row.vehicle_id)) assets.vehicles.add(row.vehicle_id);
      if (row.trailer_id && !gone.get("trailers").has(row.trailer_id)) assets.trailers.add(row.trailer_id);
      if (row.driver_id && !gone.get("drivers").has(row.driver_id)) onTheRoad.add(row.driver_id);
    }
  }

  const summary = { text: everything ? "Start fresh: everything" : plan.main.map(item => `${item.count} ${item.label}`).join(", "), names: await namesOf(conn, gone) };
  const [{ insertId: cleanupId }] = await conn.query("INSERT INTO data_cleanups (created_at, created_by, summary, row_count) VALUES (?,?,?,?)", [now, actor.name, JSON.stringify(summary), plan.total]);

  for (const [table, ids] of gone) {
    const pairs = [...columns.get(table).keys()].map(column => `'${column}', ${q(column)}`).join(", ");
    for (const part of chunks([...ids])) {
      await conn.query(`INSERT INTO data_cleanup_rows (cleanup_id, kind, table_name, row_data) SELECT ?, 'row', ?, JSON_OBJECT(${pairs}) FROM ${q(table)} WHERE id IN (?)`, [cleanupId, table, part]);
    }
  }
  for (const { table, column, ids } of links) {
    for (const part of chunks(ids)) {
      await conn.query(`INSERT INTO data_cleanup_rows (cleanup_id, kind, table_name, column_name, row_data) SELECT ?, 'link', ?, ?, JSON_OBJECT('id', id, 'value', ${q(column)}) FROM ${q(table)} WHERE id IN (?)`, [cleanupId, table, column, part]);
      await conn.query(`UPDATE ${q(table)} SET ${q(column)} = NULL WHERE id IN (?)`, [part]);
    }
  }
  const [[{ copied }]] = await conn.query("SELECT COUNT(*) AS copied FROM data_cleanup_rows WHERE cleanup_id=? AND kind='row'", [cleanupId]);
  if (copied !== plan.total) throw Object.assign(new Error("Something changed while cleaning."), { status: 409 });

  for (const table of [...ORDER].reverse()) {
    if (table === "users") for (const part of chunks([...gone.get("users")])) await conn.query("UPDATE user_sessions SET logout_at=? WHERE user_id IN (?) AND logout_at IS NULL", [now, part]);
    for (const part of chunks([...(gone.get(table) || [])])) await conn.query(`DELETE FROM ${q(table)} WHERE id IN (?)`, [part]);
  }
  // The Alerts page writes its own rows again from what is left; the names of deleted records must not stay under "Closed".
  if (columns.has("office_alerts")) {
    await conn.query(`DELETE FROM office_alerts WHERE ${everything ? "1=1" : "type='Money' OR alert_key='missed-jobs'"}`);
    for (const [table, column] of [["trips", "trip_id"], ["vehicles", "vehicle_id"], ["trailers", "trailer_id"], ["drivers", "driver_id"]]) {
      for (const part of chunks([...gone.get(table)])) await conn.query(`DELETE FROM office_alerts WHERE ${q(column)} IN (?)`, [part]);
    }
  }
  for (const id of assets.vehicles) await releaseVehicle(conn, id, 0);
  for (const id of assets.trailers) await releaseTrailer(conn, id, 0);
  for (const id of onTheRoad) {
    await conn.query("UPDATE drivers SET shift_status='ready' WHERE id=? AND shift_status='on_trip' AND NOT EXISTS (SELECT 1 FROM trips WHERE driver_id=? AND deleted_at IS NULL AND dispatch_status IN ('loading','active'))", [id, id]);
  }
  return { cleanupId, summary, openJobs };
}

// Names for the activity log and the list of past clean-ups (at most 30 per kind).
async function namesOf(conn, gone) {
  const names = {};
  for (const type of Object.values(TYPES)) {
    const ids = [...gone.get(type.table)];
    if (!ids.length) continue;
    const [rows] = await conn.query(`SELECT ${type.label} AS name FROM ${type.table} WHERE id IN (?) ORDER BY id LIMIT 30`, [ids.slice(0, 30)]);
    names[type.many] = rows.map(row => row.name).concat(ids.length > 30 ? [`and ${ids.length - 30} more`] : []);
  }
  return names;
}

// The caller holds a transaction. Puts every row back with its old id.
async function restore(conn, cleanupId) {
  const columns = await readColumns(conn);
  const refuse = message => { throw Object.assign(new Error(message), { status: 409 }); };
  const [saved] = await conn.query("SELECT table_name AS t, COUNT(*) AS n FROM data_cleanup_rows WHERE cleanup_id=? AND kind='row' GROUP BY table_name", [cleanupId]);
  const tables = ORDER.filter(table => saved.some(row => row.t === table));
  let restored = 0;
  for (const table of tables) {
    const known = columns.get(table);
    const [ids] = await conn.query("SELECT id FROM data_cleanup_rows WHERE cleanup_id=? AND kind='row' AND table_name=? ORDER BY id", [cleanupId, table]);
    for (const { id } of ids) {   // one at a time: a row can hold a scanned document of many megabytes
      const [[{ row_data }]] = await conn.query("SELECT row_data FROM data_cleanup_rows WHERE id=?", [id]);
      const row = JSON.parse(row_data);
      const names = Object.keys(row).filter(name => known.has(name));
      const values = names.map(name => (row[name] !== null && typeof row[name] === "object" ? JSON.stringify(row[name]) : row[name]));
      try {
        await conn.query(`INSERT INTO ${q(table)} (${names.map(q).join(",")}) VALUES (?)`, [values]);
      } catch (error) {
        const type = Object.values(TYPES).find(item => item.table === table);
        const what = type ? `${type.one} ${row[type.label]}` : LABELS[table];
        if (error.code === "ER_DUP_ENTRY") refuse(`This cannot be undone: ${what} was added again after the clean-up. Delete the new one first.`);
        if (error.code === "ER_NO_REFERENCED_ROW_2") refuse(`This cannot be undone yet: ${what} belongs to something deleted in a later clean-up. Undo the later one first.`);
        throw error;
      }
      restored += 1;
    }
  }
  const [links] = await conn.query("SELECT table_name AS t, column_name AS c, row_data FROM data_cleanup_rows WHERE cleanup_id=? AND kind='link'", [cleanupId]);
  for (const { t, c, row_data } of links) {
    const { id, value } = JSON.parse(row_data);
    if (columns.get(t)?.has(c)) await conn.query(`UPDATE ${q(t)} SET ${q(c)}=? WHERE id=? AND ${q(c)} IS NULL`, [value, id]);
  }
  // Trucks and trailers that stayed are booked again for jobs that are open again; deleted ones came back with their status.
  const cameBack = async (table, id) => id && Number((await conn.query("SELECT COUNT(*) AS n FROM data_cleanup_rows WHERE cleanup_id=? AND kind='row' AND table_name=? AND JSON_EXTRACT(row_data,'$.id')=?", [cleanupId, table, id]))[0][0].n) > 0;
  const [open] = await conn.query(
    `SELECT t.id, t.dispatch_status, t.vehicle_id, t.trailer_id FROM trips t
     JOIN data_cleanup_rows r ON r.cleanup_id=? AND r.kind='row' AND r.table_name='trips' AND JSON_EXTRACT(r.row_data,'$.id')=t.id
     WHERE t.deleted_at IS NULL AND t.dispatch_status IN ('planned','loading','active')`, [cleanupId]);
  for (const job of open) {
    if (!(await cameBack("vehicles", job.vehicle_id))) await bookVehicle(conn, job.vehicle_id, job.dispatch_status, job.id);
    if (!(await cameBack("trailers", job.trailer_id))) await bookTrailer(conn, job.trailer_id, job.dispatch_status, job.id);
  }
  return restored;
}

// Safety copies hold personal data, so they do not stay longer than needed.
async function purgeOldCopies(db) {
  await ensureCleanupSchema(db);
  await db.query("DELETE r FROM data_cleanup_rows r JOIN data_cleanups c ON c.id=r.cleanup_id WHERE c.created_at < NOW() - INTERVAL ? DAY OR c.restored_at IS NOT NULL", [KEEP_DAYS]);
}

module.exports = { KEEP_DAYS, TYPES, applyPlan, buildPlan, ensureCleanupSchema, purgeOldCopies, restore };
