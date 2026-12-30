// Settings → Clean database, end to end through the API: who may use it, what the check shows, what goes, what stays,
// and that Undo puts every row back exactly as it was.
// Runs ONLY against a database whose name ends in "_test" (npm test makes one). Postcodes and roads are made up here.
require("dotenv").config();
const assert = require("assert");
if (!/_test$/i.test(process.env.DB_NAME || "")) {
  console.error("Refusing to run: set DB_NAME to a database ending in _test.");
  process.exit(1);
}

const PLACES = { M171PG: [53.467, -2.32], B461AL: [52.523, -1.70], LS98AG: [53.77, -1.53], DE742TZ: [52.83, -1.31], BS119YA: [51.51, -2.69], NN118RE: [52.27, -1.17] };
const passOn = global.fetch;
const json = (status, body) => new Response(JSON.stringify(body), { status });
global.fetch = async (url, options) => {
  const text = String(url);
  if (text.includes("api.postcodes.io")) {
    const code = decodeURIComponent(text.split("/").pop()).replace(/\s/g, "");
    return PLACES[code] ? json(200, { status: 200, result: { postcode: code, latitude: PLACES[code][0], longitude: PLACES[code][1] } }) : json(404, { status: 404 });
  }
  if (text.includes("router.project-osrm.org")) {
    const points = text.split("/driving/")[1].split("?")[0].split(";");
    const legs = points.slice(1).map(() => ({ distance: 80467, duration: 3600 }));   // every leg: 50 miles
    return json(200, { routes: [{ distance: 80467 * legs.length, duration: 3600 * legs.length, legs, geometry: { coordinates: [] } }] });
  }
  return passOn(url, options);
};

const db = require("../db/connection");
const { httpServer } = require("../server");
const { purgeOldCopies } = require("../utils/dataCleanup");
const { addWallMinutes, ukNowDateTimeKey } = require("../utils/jobDateTimes");

const A = "Trafford Park, Manchester M17 1PG", B = "Hams Hall, Birmingham B46 1AL", C = "Unit 1, Leeds LS9 8AG";
const inMins = mins => addWallMinutes(ukNowDateTimeKey(), mins);
let base;
async function call(user, method, path, body) {
  const response = await fetch(base + path, {
    method, headers: { "content-type": "application/json", ...(user ? { "x-session-user-id": String(user.id), "x-session-token": user.sessionToken } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await response.text();
  try { return { status: response.status, body: JSON.parse(text) }; } catch { return { status: response.status, body: text }; }
}
const login = async email => {
  const { body } = await call(null, "POST", "/auth/login", { email, password: "Test@12345" });
  return { ...body, id: body.id || body.user?.id };
};
const ok = (res, status) => { assert.ok(status ? res.status === status : res.status < 300, JSON.stringify(res)); return res.body; };
const no = (res, status, words) => { assert.equal(res.status, status, JSON.stringify(res)); assert.match(res.body.message, words); return res.body; };
const same = (value, expected, why) => assert.deepEqual(value, expected, why);

let admin;
const office = (method, path, body) => call(admin, method, path, body);
const PASSWORD = "Test@12345";
const tests = [];
const test = (name, run) => tests.push([name, run]);
const none = { jobs: [], invoices: [], vehicles: [], trailers: [], drivers: [], customers: [] };
const preview = (chosen, extra = {}) => office("POST", "/settings/cleanup/preview", { chosen: { ...none, ...chosen }, ...extra });
const run = (chosen, extra = {}) => office("POST", "/settings/cleanup", { chosen: { ...none, ...chosen }, confirm: "DELETE", password: PASSWORD, ...extra });

// Every row of every table except the audit trail, the sessions and the clean-up's own tables.
async function snapshot() {
  const [tables] = await db.query("SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME NOT IN ('activity_logs','user_sessions','user_active_slots','data_cleanups','data_cleanup_rows','maintenance_integrity_runs') ORDER BY 1");
  const all = {};
  for (const { t } of tables) all[t] = (await db.query(`SELECT * FROM \`${t}\``))[0].map(row => JSON.stringify(row)).sort();
  return all;
}
async function unchanged(before) {
  const after = await snapshot();
  const changes = Object.keys(before).flatMap(table => [...before[table].filter(row => !after[table].includes(row)).map(row => `- ${table} ${row}`), ...after[table].filter(row => !before[table].includes(row)).map(row => `+ ${table} ${row}`)]);
  same(changes, []);
}
const count = async (table, where = "1=1") => Number((await db.query(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`))[0][0].n);

async function person(n) {
  const id = 100 + n;
  const [[{ password }]] = await db.query("SELECT password FROM users WHERE id=1");
  await db.query("INSERT INTO users (id,name,email,password,role,approval_status) VALUES (?,?,?,?,'driver','active')", [id, `Driver ${n}`, `d${n}@test.local`, password]);
  await db.query(`INSERT INTO vehicles (id,registration_number,fleet_code,model_name,truck_type,status,mot_expiry,insurance_expiry,road_tax_expiry,tacho_calibration_expiry,inspection_frequency_weeks,gps_latitude,gps_longitude)
    VALUES (?,?,?,'DAF LF','Rigid','available',curdate()+interval 200 day,curdate()+interval 200 day,curdate()+interval 200 day,curdate()+interval 200 day,6,52.1234567,-1.7654321)`, [id, `T0${n}EST`, `TT-${n}`]);
  await db.query("INSERT INTO maintenance_jobs (job_number,vehicle_id,service_type,due_date,service_date,status,asset_type) VALUES (?,?,'Safety inspection',curdate()-interval 5 day,curdate()-interval 5 day,'completed','vehicle')", [`MT-${id}`, id]);
  await db.query(`INSERT INTO drivers (id,user_id,employee_code,full_name,phone,license_number,license_expiry,medical_expiry,cpc_expiry,tacho_card_expiry,date_of_birth,dvla_check_date,penalty_points,onboarding_status,shift_status,compliance_status,assigned_vehicle_id)
    VALUES (?,?,?,?,'07911 555001',?,curdate()+interval 900 day,curdate()+interval 900 day,curdate()+interval 700 day,curdate()+interval 800 day,'1980-01-15',curdate()-interval 30 day,0,'active','ready','clear',?)`, [id, id, `DT-${id}`, `Driver ${n}`, `LIC${id}`, id]);
  return login(`d${n}@test.local`);
}
async function book(n, start) {
  return ok(await office("POST", "/jobs", {
    client_name: `Clean Client ${n}`, pickup_address: A, drop_address: B, planned_departure: inMins(start), loading_done_time: inMins(start + 60),
    calculated_arrival: inMins(start + 150), calculated_unload_end: inMins(start + 210), driver_id: 100 + n, vehicle_id: 100 + n,
    freight_amount: 600, stops: [{ stop_type: "delivery", address: C }],
    goods: [{ description: "Tiles 'quoted' £ ✓", pallets: 10, load_point: "pickup", unload_point: "drop-1", price_gbp: 600 }]
  }), 201).job.id;
}
let one, two, driverOne;

test("only a signed-in admin gets in", async () => {
  for (const [method, path] of [["GET", "/settings/cleanup/items?type=jobs"], ["POST", "/settings/cleanup/preview"], ["POST", "/settings/cleanup"], ["GET", "/settings/cleanup/history"], ["POST", "/settings/cleanup/1/undo"]]) {
    same((await call(null, method, path, method === "POST" ? {} : undefined)).status, 401);
    same((await call(driverOne, method, path, method === "POST" ? {} : undefined)).status, 403);
  }
});

test("the list shows and finds what can be deleted", async () => {
  const jobs = ok(await office("GET", "/settings/cleanup/items?type=jobs&search=Clean%20Client%201"));
  same(jobs.items.map(item => [item.id, item.status]), [[one, "planned"]]);
  assert.ok(jobs.counts.vehicles >= 3);
  for (const type of ["invoices", "vehicles", "trailers", "drivers", "customers"]) ok(await office("GET", `/settings/cleanup/items?type=${type}`));
  no(await office("GET", "/settings/cleanup/items?type=users"), 400, /Choose/);
  no(await office("GET", "/settings/cleanup/items?type=constructor"), 400, /Choose/);
  same(ok(await office("GET", "/settings/cleanup/items?type=jobs&search=%25")).items.length, 0, "a % is looked for as text");
});

test("wrong confirm word, wrong password, odd ids and an old check delete nothing", async () => {
  const before = await snapshot();
  const { total } = ok(await preview({ jobs: [one] }));
  no(await run({ jobs: [one] }, { expected: total, confirm: "yes" }), 400, /Type DELETE/);
  no(await run({ jobs: [one] }, { expected: total, password: "nope" }), 403, /password/);
  no(await run({ jobs: [one] }, { expected: total + 1 }), 409, /changed/);
  no(await run({ jobs: ["1 OR 1=1"] }, { expected: total }), 400, /not valid/);
  no(await run({}, { expected: 0 }), 400, /at least one/);
  no(await run({}, { everything: true, expected: 1 }), 400, /START FRESH/);
  await unchanged(before);
});

test("a truck on a job is held back until its jobs are ticked too", async () => {
  const check = ok(await preview({ vehicles: [101] }));
  same([check.blocked, check.linkedJobs.count, check.linkedJobs.examples[0].id], [true, 1, one]);
  no(await run({ vehicles: [101] }, { expected: check.total }), 409, /still use/);
  same(ok(await preview({ vehicles: [101] }, { withLinkedJobs: true })).blocked, false);
});

test("deleting a job frees its truck, keeps driver and truck, is logged, and Undo brings every row back", async () => {
  const before = await snapshot(), logs = await count("activity_logs");
  const check = ok(await preview({ jobs: [one] }));
  const done = ok(await run({ jobs: [one] }, { expected: check.total }));
  for (const [table, column] of [["job_notes", "job_id"], ["job_history", "trip_id"], ["job_geofence_events", "trip_id"]]) {
    assert.ok(before[table].length, `${table} has rows to lose`);
    same(await count(table, `${column}=${one}`), 0, table);
  }
  same([await count("trips", `id=${one}`), await count("job_goods", `trip_id=${one}`), await count("job_stops", `trip_id=${one}`), await count("vehicles", "id=101"), await count("drivers", "id=101")], [0, 0, 0, 1, 1]);
  same((await db.query("SELECT status FROM vehicles WHERE id=101"))[0][0].status, "available");
  assert.ok(await count("activity_logs") > logs);
  same(await count("activity_logs", "action_key='delete' AND entity_type='database'"), 1);
  const [past] = ok(await office("GET", "/settings/cleanup/history")).cleanups;
  same([past.id, past.canUndo, past.text], [done.id, true, "1 job"]);
  assert.ok(!JSON.stringify(past).includes("Tiles"), "the copy itself is never sent out");
  no(await office("POST", `/settings/cleanup/${done.id}/undo`, { password: "nope" }), 403, /password/);
  ok(await office("POST", `/settings/cleanup/${done.id}/undo`, { password: PASSWORD }));
  await unchanged(before);
  no(await office("POST", `/settings/cleanup/${done.id}/undo`, { password: PASSWORD }), 409, /already/);
});

test("a driver goes with their login; the other driver's things stay; Undo works", async () => {
  await db.query("INSERT INTO defect_reports (vehicle_id, driver_id, trip_id, defect_type, severity, status) VALUES (102, 101, ?, 'Loose mirror', 'low', 'open')", [one]);
  const before = await snapshot();
  const chosen = { drivers: [101] }, extra = { withLinkedJobs: true };
  const { total } = ok(await preview(chosen, extra));
  const { id } = ok(await run(chosen, { ...extra, expected: total }));
  same([await count("users", "id=101"), await count("users", "role<>'driver'") > 0, await count("trips", `id=${two}`)], [0, true, 1]);
  same((await db.query("SELECT driver_id, trip_id, vehicle_id FROM defect_reports WHERE defect_type='Loose mirror'"))[0][0], { driver_id: null, trip_id: null, vehicle_id: 102 });
  same((await call(driverOne, "GET", "/drivers/me/panel")).status, 401, "the deleted driver is signed out");
  same((await call(null, "POST", "/auth/login", { email: "d1@test.local", password: PASSWORD })).status, 401);
  ok(await office("POST", `/settings/cleanup/${id}/undo`, { password: PASSWORD }));
  await unchanged(before);
});

test("Undo says so when the same truck was added again, and changes nothing", async () => {
  const extra = { withLinkedJobs: true }, { total } = ok(await preview({ vehicles: [103] }, extra));
  const { id } = ok(await run({ vehicles: [103] }, { ...extra, expected: total }));
  await db.query("INSERT INTO vehicles (registration_number, fleet_code, model_name, truck_type) VALUES ('T03EST','X','X','Rigid')");
  const before = await snapshot();
  no(await office("POST", `/settings/cleanup/${id}/undo`, { password: PASSWORD }), 409, /truck T03EST was added again/);
  await unchanged(before);
});

test("start fresh empties the business data, keeps logins, settings and the activity log, and can be undone", async () => {
  const before = await snapshot(), logs = await count("activity_logs"), office_ = await count("users", "role<>'driver'"), settings = await count("system_settings");
  const { total, blocked } = ok(await preview({}, { everything: true }));
  same(blocked, false);
  const { id } = ok(await run({}, { everything: true, confirm: "start fresh", expected: total }));
  for (const table of ["trips", "invoices", "vehicles", "trailers", "drivers", "customers", "job_goods", "maintenance_jobs", "control_room_alerts", "driver_shifts"]) same(await count(table), 0, table);
  same([await count("users", "role<>'driver'"), await count("users", "role='driver'"), await count("system_settings")], [office_, 0, settings]);
  assert.ok(await count("activity_logs") > logs);
  for (const path of ["/jobs", "/drivers", "/vehicles", "/settings/schema", "/maintenance", "/admin/customers"]) assert.ok((await office("GET", path)).status < 500, path);
  ok(await office("POST", `/settings/cleanup/${id}/undo`, { password: PASSWORD }));
  await unchanged(before);
});

test("a safety copy is gone after 30 days", async () => {
  const { total } = ok(await preview({ jobs: [two] }));
  const { id } = ok(await run({ jobs: [two] }, { expected: total }));
  await db.query("UPDATE data_cleanups SET created_at = NOW() - INTERVAL 31 DAY WHERE id=?", [id]);
  await purgeOldCopies(db);
  same(await count("data_cleanup_rows", `cleanup_id=${id}`), 0);
  no(await office("POST", `/settings/cleanup/${id}/undo`, { password: PASSWORD }), 409, /gone/);
});

test("five wrong passwords lock the clean-up for a while", async () => {
  for (let i = 0; i < 5; i++) no(await office("POST", "/settings/cleanup/1/undo", { password: "nope" }), 403, /password/);
  no(await office("POST", "/settings/cleanup/1/undo", { password: PASSWORD }), 429, /15 minutes/);
});

(async () => {
  await new Promise(resolve => httpServer.listening ? resolve() : httpServer.listen(0, resolve));
  base = `http://localhost:${httpServer.address().port}/api`;
  admin = await login("admin@test.local");
  driverOne = await person(1); await person(2); await person(3);
  one = await book(1, 600); two = await book(2, 700);
  ok(await office("POST", `/jobs/${one}/notes`, { note_text: "Gate code 4411" }));
  ok(await call(driverOne, "POST", `/drivers/me/jobs/${one}/geofence-events`, { pointId: "pickup", event: "enter", latitude: 53.4, longitude: -2.3 }), 201);
  let failed = 0;
  for (const [name, go] of tests) {
    try { await go(); console.log(`ok    ${name}`); } catch (error) { failed++; console.log(`FAIL  ${name}\n${error.stack}`); }
  }
  console.log(failed ? `${failed} of ${tests.length} failed.` : `All ${tests.length} clean database checks passed.`);
  process.exit(failed ? 1 : 0);
})().catch(error => { console.error(error); process.exit(1); });
