// Runs the real driver endpoints against an in-memory SQLite stand-in: per-drop POD, failed drops and tap times.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

process.env.SESSION_SECRET ||= "test-only";
process.env.POSTCODE_GEOCODING_ENABLED = "false";
process.env.DRIVER_PUSH_ENABLED = "false";

let lite;
const TRIP_COLUMNS = `id INTEGER PRIMARY KEY, trip_code, driver_id, vehicle_id, trailer_id, route_id, customer_id, dispatch_status, driver_job_status, primary_drop_status DEFAULT 'pending',
  primary_drop_arrived_at, primary_drop_type, primary_drop_completed_at, primary_drop_departed_at, pickup_arrived_at, pickup_address, drop_address, planned_departure, created_at, actual_departure, actual_arrival, pod_status DEFAULT 'pending',
  pod_signature_data, pod_photo_data, delivery_notes, failed_delivery_reason, deleted_at, loading_done_time, calculated_arrival, calculated_unload_end, eta`;
const USED = /\b(trips|job_stops|job_drop_outcomes|driver_job_status_events|driver_shifts|control_room_alerts|drivers|users|routes|customers|vehicles|trailers)\b/;

async function query(sql, params = []) {
  if (/SHOW COLUMNS/.test(sql)) return [[{ Field: "x" }]];
  if (/CREATE TABLE|ALTER TABLE|MODIFY/.test(sql) || !USED.test(sql) || /(INTO|FROM) (driver_documents|driver_expenses|defect_reports|driver_walkarounds)/.test(sql)) return [[]];
  const args = [];
  let index = 0;
  let text = sql.replace(/\?/g, () => {
    const value = params[index++];
    if (Array.isArray(value)) { args.push(...value); return value.map(() => "?").join(); }
    args.push(value ?? null);
    return "?";
  }).replace(/\sFOR UPDATE/g, "").replace(/\bIF\(/g, "IIF(");
  text = text.replace(/ON DUPLICATE KEY UPDATE([\s\S]*)$/, (_, set) => `ON CONFLICT(trip_id, drop_key) DO UPDATE SET ${set.replace(/VALUES\((\w+)\)/g, "excluded.$1")}`);
  const statement = lite.prepare(text);
  if (/^\s*SELECT/i.test(text)) return [statement.all(...args)];
  const result = statement.run(...args);
  return [{ insertId: Number(result.lastInsertRowid), affectedRows: result.changes, changedRows: result.changes }];
}
const connection = { query, execute: query, beginTransaction: async () => lite.exec("BEGIN"), commit: async () => lite.exec("COMMIT"), rollback: async () => lite.exec("ROLLBACK"), release() {} };
require.cache[path.resolve(__dirname, "../db/connection.js")] = { exports: { query, execute: query, getConnection: async () => connection } };
const stub = (file, exports) => { require.cache[path.resolve(__dirname, file)] = { exports }; };
const released = [];
const note = kind => async (_conn, id) => { released.push(`${kind}:${id}`); };
stub("../utils/assetStatus.js", { releaseVehicle: note("truck"), releaseTrailer: note("trailer"), setVehicleStatus: async () => {}, setTrailerStatus: async () => {} });
stub("../utils/jobCostSettings.js", { snapshotCostSettings: async () => {} });
stub("../utils/complianceSchema.js", { ensureComplianceSchema: async () => {} });
stub("../utils/dispatchCompliance.js", { driverBlockers: () => [], checkJobStartable: async () => null });
stub("../utils/scheduleConflicts.js", { checkNotBusyNow: async () => null });

const driver = require("../controllers/driverController");
const drop = require("../controllers/driverDropController");
const { planUpdate } = require("../controllers/driverGeofenceController").__test;
const { loadDropOutcomes } = require("../utils/dropOutcomes");
const { buildJobPoints } = require("../utils/jobPunctuality");
const { fmtUkDateTime, ukNowDateTimeKey } = require("../utils/jobDateTimes");
const token = require("../controllers/authController").signSessionToken({ id: 3, role: "driver" });

const call = (handler, body = {}, params = {}) => new Promise(resolve => {
  let code = 200;
  handler({ headers: { "x-session-token": token, "x-session-role": "driver" }, query: {}, params: { jobId: "9", ...params }, body }, { status(value) { code = value; return this; }, json(data) { resolve({ code, data }); } });
});
const ok = result => { assert.ok(result.code < 300, JSON.stringify(result)); return result.data; };
const refused = (result, code, pattern) => { assert.equal(result.code, code, JSON.stringify(result)); assert.match(result.data.message, pattern); };
const trip = () => lite.prepare("SELECT * FROM trips WHERE id=9").get();
const stop = id => lite.prepare("SELECT * FROM job_stops WHERE id=?").get(id);
const ago = minutes => ukNowDateTimeKey(new Date(Date.now() - minutes * 60000));
const status = (value, extra) => call(driver.updateMyJobStatus, { status: value, ...extra });
const arrive = (key, extra) => key === "drop-1" ? call(driver.updatePrimaryDropStatus, { status: "arrived", ...extra }) : call(driver.updateJobStopStatus, { status: "arrived", ...extra }, { stopId: key });
// POD evidence must be a real picture (utils/podEvidence.js); each one is tagged with its drop so the test can tell them apart.
const img = tag => `data:image/png;base64,iVBORw0KGgo${"A".repeat(100)}${Buffer.from(tag).toString("base64")}`;
const pod = (dropKey, extra) => call(drop.submitDropPod, { signatureData: img(`sig-${dropKey}`), photoData: img(`photo-${dropKey}`), deliveryNotes: `Received by: ${dropKey}`, ...extra }, { dropKey });
const fail = (dropKey, reason = "Site closed", extra) => call(drop.failDrop, { reason, ...extra }, { dropKey });
const panelJob = async () => ok(await call(driver.getMyDriverPanel)).jobs[0];

test.beforeEach(() => {
  released.length = 0;
  lite = new DatabaseSync(":memory:");
  lite.exec(`CREATE TABLE trips(${TRIP_COLUMNS});
    CREATE TABLE job_stops(id INTEGER PRIMARY KEY, trip_id INTEGER, stop_order, stop_type, address, contact_name, contact_phone, planned_arrival, planned_departure, actual_arrival, actual_departure, status, notes);
    CREATE TABLE job_drop_outcomes(id INTEGER PRIMARY KEY, trip_id INTEGER, driver_id, drop_key, outcome, signature_data, photo_data, notes, recorded_at, UNIQUE(trip_id, drop_key));
    CREATE TABLE driver_job_status_events(id INTEGER PRIMARY KEY, trip_id INTEGER, driver_id, status, reason, source, created_at);
    CREATE TABLE driver_shifts(id INTEGER PRIMARY KEY, driver_id, shift_start, shift_end, total_hours, status, start_note, end_note);
    CREATE TABLE control_room_alerts(id INTEGER PRIMARY KEY, alert_code, module_name, severity, title, description, trip_id, driver_id, vehicle_id, alert_status, owner_name);
    CREATE TABLE drivers(id, full_name, user_id, archived_at, shift_status); CREATE TABLE users(id, name, email);
    CREATE TABLE routes(id, origin_hub, destination_hub); CREATE TABLE customers(id, company_name, contact_name, phone, email);
    CREATE TABLE vehicles(id, registration_number, model_name, truck_type); CREATE TABLE trailers(id, trailer_code, registration_number, trailer_type);
    INSERT INTO drivers VALUES(7,'Test Driver',3,NULL,'ready'); INSERT INTO users VALUES(3,'Test','t@example.com'); INSERT INTO vehicles VALUES(1,'AB12 CDE','FH','tractor');
    INSERT INTO driver_shifts(driver_id, shift_start, status) VALUES(7,'2026-01-01 06:00:00','active');
    INSERT INTO trips(id,trip_code,driver_id,vehicle_id,trailer_id,dispatch_status,driver_job_status,pickup_address,drop_address,planned_departure,actual_departure) VALUES(9,'T9',7,1,5,'active','in_transit','Yard M17 1HG','A L3 4BE','2026-12-20 08:00:00','2026-12-20 08:05:00');
    INSERT INTO job_stops(id,trip_id,stop_order,stop_type,address,status) VALUES(71,9,1,'delivery','B L1 8JQ','pending'),(72,9,2,'delivery','C LS1 4DY','pending'),(73,9,3,'waypoint','Yard M17 1HG','pending');`);
});

test("three drops: each keeps its own POD and the last one completes the job", async () => {
  assert.equal((await panelJob()).perDropPod, true);
  refused(await pod("drop-1"), 409, /Record arrival at Drop 1/);
  ok(await arrive("drop-1"));
  refused(await call(drop.submitDropPod, {}, { dropKey: "drop-1" }), 400, /signature or delivery photo/);
  refused(await pod("71"), 409, /preceding drop/);
  assert.equal(ok(await pod("drop-1")).jobStatus, "in_transit");
  assert.equal(trip().dispatch_status, "active");
  ok(await arrive("71")); ok(await pod("71"));
  ok(await arrive("72"));
  assert.deepEqual(released, []);
  assert.equal(ok(await pod("72")).jobStatus, "delivered");
  const row = trip();
  assert.deepEqual([row.dispatch_status, row.driver_job_status, row.pod_status, row.pod_signature_data], ["completed", "delivered", "uploaded", img("sig-72")]);
  assert.equal(row.delivery_notes, "Drop 1: Received by: drop-1\nDrop 2: Received by: 71\nDrop 3: Received by: 72");
  assert.deepEqual(released, ["truck:1", "trailer:5"]);
  const stops = lite.prepare("SELECT * FROM job_stops ORDER BY stop_order").all();
  const saved = await loadDropOutcomes(9, buildJobPoints(row, stops));
  assert.deepEqual(saved.map(d => [d.label, d.outcome, d.signatureData, d.photoData]), [["Drop 1", "delivered", img("sig-drop-1"), img("photo-drop-1")], ["Drop 2", "delivered", img("sig-71"), img("photo-71")], ["Drop 3", "delivered", img("sig-72"), img("photo-72")]]);
});

test("route points keep planned and actual times apart; old fields stay", async () => {
  // iPhone test: pickup showed "Arrive 15:45 · Leave 15:19" (planned arrival next to an actual departure).
  lite.exec(`UPDATE trips SET planned_departure='2026-12-20 15:45:00', loading_done_time='2026-12-20 16:30:00', actual_departure='2026-12-20 15:19:00',
    calculated_arrival='2026-12-20 18:00:00', calculated_unload_end='2026-12-20 18:45:00' WHERE id=9;
    UPDATE job_stops SET planned_arrival='2026-12-20 19:30:00', planned_departure='2026-12-20 20:00:00' WHERE id=71;`);
  let [pickup, drop1, drop2] = (await panelJob()).routePoints;
  assert.deepEqual([pickup.plannedArrival, pickup.actualArrival, pickup.plannedDeparture, pickup.actualDeparture], ["20 Dec 2026, 15:45", null, "20 Dec 2026, 16:30", "20 Dec 2026, 15:19"]);
  assert.deepEqual([pickup.arrival, pickup.departure], ["20 Dec 2026, 15:45", "20 Dec 2026, 15:19"], "old fields unchanged for the current app");
  assert.deepEqual([drop1.plannedArrival, drop1.actualArrival, drop1.plannedDeparture, drop1.actualDeparture], ["20 Dec 2026, 18:00", null, "20 Dec 2026, 18:45", null]);
  assert.deepEqual([drop2.plannedArrival, drop2.actualArrival], ["20 Dec 2026, 19:30", null]);
  ok(await arrive("drop-1", { occurredAt: ago(20) })); ok(await pod("drop-1"));
  [, drop1] = (await panelJob()).routePoints;
  const row = trip();
  assert.ok(row.primary_drop_arrived_at && row.primary_drop_completed_at);
  assert.deepEqual([drop1.plannedArrival, drop1.actualArrival, drop1.plannedDeparture, drop1.actualDeparture],
    ["20 Dec 2026, 18:00", fmtUkDateTime(row.primary_drop_arrived_at), "20 Dec 2026, 18:45", fmtUkDateTime(row.primary_drop_completed_at)]);
});

test("Drop 1 fails: the job carries on and still completes", async () => {
  ok(await arrive("drop-1"));
  refused(await fail("drop-1", "  "), 400, /why this drop/);
  ok(await fail("drop-1", "Gate locked"));
  let job = await panelJob();
  assert.equal(job.status, "in_transit");
  assert.equal(job.routePoints[1].status, "skipped");
  assert.equal(trip().dispatch_status, "active");
  assert.deepEqual(released, []);
  // The Alerts page shows a failed drop from this record (officeAlertsTest).
  const outcome = lite.prepare("SELECT * FROM job_drop_outcomes WHERE outcome='failed'").get();
  assert.deepEqual([outcome.drop_key, outcome.notes], ["drop-1", "Gate locked"]);
  refused(await call(driver.updatePrimaryDropStatus, { status: "arrived" }), 409, /not delivered/);
  ok(await arrive("71")); ok(await pod("71")); ok(await arrive("72")); ok(await pod("72"));
  job = await panelJob();
  assert.equal(job.status, "delivered");
  assert.equal(job.routePoints[1].statusLabel, "Not delivered");
  assert.equal(trip().primary_drop_status, "skipped");
  assert.match(trip().delivery_notes, /^Drop 1: NOT DELIVERED - Gate locked\n/);
  assert.equal(buildJobPoints(trip(), [])[1].status, "skipped");
});

test("last drop fails after others were delivered: job completes with the earlier POD", async () => {
  ok(await arrive("drop-1")); ok(await pod("drop-1"));
  ok(await fail("71", "Cancelled by phone"));
  assert.equal(stop(71).actual_departure, null, "never visited, so no departure time");
  ok(await arrive("72")); ok(await fail("72", "Refused"));
  const row = trip();
  assert.deepEqual([row.dispatch_status, row.pod_status, row.pod_signature_data], ["completed", "uploaded", img("sig-drop-1")]);
  assert.equal(row.failed_delivery_reason, "Drop 2: Cancelled by phone | Drop 3: Refused");
});

test("every drop fails: job is a failed delivery, as before", async () => {
  for (const key of ["drop-1", "71", "72"]) ok(await fail(key));
  const row = trip();
  assert.deepEqual([row.dispatch_status, row.driver_job_status, row.pod_status], ["blocked", "failed_delivery", "pending"]);
  assert.deepEqual(released, ["truck:1", "trailer:5"]);
});

test("a resent drop is accepted once, a different answer is refused", async () => {
  ok(await arrive("drop-1")); ok(await pod("drop-1"));
  assert.match(ok(await pod("drop-1")).message, /already recorded/);
  refused(await fail("drop-1"), 409, /already closed/);
  ok(await arrive("71")); ok(await pod("71")); ok(await arrive("72")); ok(await pod("72"));
  ok(await pod("72")); // resent after the job was completed
  assert.equal(lite.prepare("SELECT COUNT(*) n FROM job_drop_outcomes").get().n, 3);
});

test("refused: other driver, off shift, closed job, unknown drop, return to yard", async () => {
  refused(await pod("999"), 404, /no longer on the job/);
  refused(await pod("73"), 404, /no longer on the job/);
  lite.exec("UPDATE driver_shifts SET status='completed'"); refused(await fail("drop-1"), 409, /Start your shift/);
  lite.exec("UPDATE driver_shifts SET status='active'; UPDATE trips SET dispatch_status='cancelled'"); refused(await fail("drop-1"), 409, /closed or blocked/);
  lite.exec("UPDATE trips SET driver_id=8"); refused(await fail("drop-1"), 404, /not found/);
});

test("old app and web panel still work: completed drops and one POD at the end", async () => {
  ok(await arrive("drop-1")); ok(await call(driver.updatePrimaryDropStatus, { status: "completed" }));
  for (const id of [71, 72]) { ok(await arrive(String(id))); ok(await call(driver.updateJobStopStatus, { status: "completed" }, { stopId: String(id) })); }
  ok(await call(driver.submitMyProofOfDelivery, { signatureData: img("one") }));
  assert.deepEqual([trip().dispatch_status, trip().pod_signature_data], ["completed", img("one")]);
});

test("steps tapped without signal keep the time they were tapped", async () => {
  lite.exec("UPDATE trips SET dispatch_status='planned', driver_job_status='accepted', actual_departure=NULL");
  const t = [200, 180, 170, 90, 60].map(ago);
  ok(await status("arrived_pickup", { occurredAt: t[0] }));
  ok(await status("loaded", { occurredAt: t[1] }));
  ok(await status("in_transit", { occurredAt: t[2] }));
  ok(await arrive("drop-1", { occurredAt: t[3] }));
  ok(await pod("drop-1", { occurredAt: t[4] }));
  assert.deepEqual([trip().actual_departure, trip().primary_drop_arrived_at, trip().primary_drop_completed_at], [t[2], t[3], t[4]]);
  assert.deepEqual(lite.prepare("SELECT created_at FROM driver_job_status_events ORDER BY id").all().map(r => r.created_at), t);
});

test("unbelievable tap times fall back safely", async () => {
  const now = ago(0);
  ok(await arrive("drop-1", { occurredAt: ago(-300) }));
  assert.ok(trip().primary_drop_arrived_at >= now, "future time ignored");
  lite.exec("UPDATE trips SET primary_drop_arrived_at=NULL");
  ok(await arrive("drop-1", { occurredAt: ago(60 * 30) }));
  assert.ok(trip().primary_drop_arrived_at >= now, "older than a day ignored");
  ok(await pod("drop-1", { occurredAt: ago(120) }));
  assert.ok(trip().primary_drop_completed_at >= now, "never before the previous recorded step");
  ok(await arrive("71", { occurredAt: "rubbish" }));
});

test("shift start and end tapped without signal", async () => {
  ok(await call(driver.endMyShift, { occurredAt: ago(600) }));
  ok(await call(driver.startMyShift, { occurredAt: ago(700) }));
  let rows = lite.prepare("SELECT * FROM driver_shifts ORDER BY id").all();
  assert.equal(rows[0].shift_end, ago(600));
  assert.equal(rows[1].shift_start, rows[0].shift_end, "shifts never overlap");
  ok(await call(driver.endMyShift, {}));
  rows = lite.prepare("SELECT * FROM driver_shifts ORDER BY id").all();
  assert.ok(Math.abs(rows[1].total_hours - 10) < 0.05);
});

test("GPS arrival works after a failed Drop 1", async () => {
  const row = { id: 9, driver_job_status: "in_transit", primary_drop_status: "skipped" };
  assert.ok((await planUpdate(row, "71", "enter", ago(1))).sql);
  assert.ok(!(await planUpdate(row, "drop-1", "enter", ago(1))).sql);
});
