// Drivers are kept simple: name, number and app login. Nothing about them is verified here, trucks still are.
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
const { addWallMinutes, ukNowDateTimeKey } = require("../utils/jobDateTimes");

const A = "Trafford Park, Manchester M17 1PG", B = "Hams Hall, Birmingham B46 1AL", C = "Unit 1, Leeds LS9 8AG", D = "Unit 4, Derby DE74 2TZ", E = "Dock 2, Avonmouth BS11 9YA";
const PNG = `data:image/png;base64,iVBORw0KGgo${"A".repeat(200)}`;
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
const drivers = {};
const driver = (n, method, path, body) => call(drivers[n], method, `/drivers/me${path}`, body);
const step = (n, id, status) => driver(n, "PATCH", `/jobs/${id}/status`, { status });
const stopStep = (n, id, stop, status) => driver(n, "PATCH", stop === "drop-1" ? `/jobs/${id}/primary-drop/status` : `/jobs/${id}/stops/${stop}/status`, { status });
const pod = (n, id, stop) => driver(n, "POST", `/jobs/${id}/drops/${stop}/pod`, { signatureData: PNG });
const refuse = (n, id, stop) => driver(n, "POST", `/jobs/${id}/drops/${stop}/failed`, { reason: "Customer refused the goods" });
const row = async id => ok(await office("GET", "/jobs?history=all")).jobs.find(job => job.id === id);
const panel = async (n, id) => ok(await driver(n, "GET", "/panel")).jobs.find(job => job.id === id);
const [trip] = [async id => (await db.query("SELECT * FROM trips WHERE id=?", [id]))[0][0]];

// A job for driver/truck n that starts `start` minutes from now.
async function book(n, start, extra = {}) {
  const res = await office("POST", "/jobs", {
    client_name: "Acme Ltd", pickup_address: A, drop_address: B, planned_departure: inMins(start), loading_done_time: inMins(start + 60),
    calculated_arrival: inMins(start + 150), calculated_unload_end: inMins(start + 210), driver_id: n ? 100 + n : null, vehicle_id: n ? 100 + n : null,
    freight_amount: 600, load_description: "Tiles", stops: [], ...extra
  });
  return ok(res, 201).job.id;
}
async function onTheRoad(n, id) {
  await driver(n, "POST", "/shift/start", {});
  for (const status of ["arrived_pickup", "loaded", "in_transit"]) ok(await step(n, id, status));
}

async function people(count) {
  const [[{ password }]] = await db.query("SELECT password FROM users WHERE id=1");
  for (let n = 1; n <= count; n++) {
    const id = 100 + n;
    await db.query("INSERT INTO users (id,name,email,password,role,approval_status) VALUES (?,?,?,?,'driver','active')", [id, `Driver ${n}`, `d${n}@test.local`, password]);
    await db.query(`INSERT INTO vehicles (id,registration_number,fleet_code,model_name,truck_type,status,mot_expiry,insurance_expiry,road_tax_expiry,tacho_calibration_expiry,inspection_frequency_weeks)
      VALUES (?,?,?,'DAF LF','Rigid','available',curdate()+interval 200 day,curdate()+interval 200 day,curdate()+interval 200 day,curdate()+interval 200 day,6)`, [id, `T${String(n).padStart(2, "0")}EST`, `TT-${n}`]);
    await db.query("INSERT INTO maintenance_jobs (job_number,vehicle_id,service_type,due_date,service_date,status,asset_type) VALUES (?,?,'Safety inspection',curdate()-interval 5 day,curdate()-interval 5 day,'completed','vehicle')", [`MT-${id}`, id]);
    await db.query(`INSERT INTO drivers (id,user_id,employee_code,full_name,phone,license_number,license_expiry,medical_expiry,cpc_expiry,tacho_card_expiry,date_of_birth,dvla_check_date,penalty_points,onboarding_status,shift_status,compliance_status)
      VALUES (?,?,?,?,'07911 555001',?,curdate()+interval 900 day,curdate()+interval 900 day,curdate()+interval 700 day,curdate()+interval 800 day,'1980-01-15',curdate()-interval 30 day,0,'active','ready','clear')`, [id, id, `DT-${id}`, `Driver ${n}`, `LIC${id}`]);
    drivers[n] = await login(`d${n}@test.local`);
  }
}

const tests = [];
const test = (name, run) => tests.push([name, run]);
const listed = async id => ok(await office("GET", "/drivers")).drivers.find(item => item.id === id);
const add = async (full_name, email) => ok(await office("POST", "/drivers", { full_name, phone: "07911 123456", email, password: "Test@12345" }), 201).id;
const give = (jobId, driverId, extra = {}) => office("PATCH", `/jobs/${jobId}/assignment`, { driver_id: driverId, vehicle_id: 101, ...extra });

test("a driver with only name, number and login is in the list, gets a job and starts it", async () => {
  const id = await add("Naya Driver", "naya@test.local");
  const shown = await listed(id);
  same([shown.fullName, shown.shiftStatus, shown.dispatchReady], ["Naya Driver", "ready", true]);
  const job = await book(null, 60);
  ok(await give(job, id));
  drivers[9] = await login("naya@test.local");
  ok(await driver(9, "POST", "/shift/start", {}));
  same((await listed(id)).shiftStatus, "ready", "booked, not started");
  for (const status of ["arrived_pickup", "loaded", "in_transit"]) {
    ok(await step(9, job, status));
    const now = await listed(id);
    same([now.shiftStatus, now.dispatchReady, Boolean(now.currentJob)], ["on_trip", false, true], status);
  }
  same((await driver(9, "GET", "/panel")).body.docWarnings, []);
  await db.query("UPDATE trips SET dispatch_status='completed', driver_job_status='delivered' WHERE id=?", [job]);
  same([(await listed(id)).shiftStatus, (await listed(id)).dispatchReady], ["ready", true], "free again after the job");
});

test("a driver who was blocked, or whose stored dates have passed, can be put on a job and causes no warning", async () => {
  await db.query("UPDATE drivers SET compliance_status='blocked', onboarding_status='new', license_expiry='2020-01-01', medical_expiry='2020-01-01', dvla_check_date=NULL, penalty_points=15 WHERE id=101");
  const job = await book(null, 600);
  ok(await give(job, 101));
  for (const path of ["/admin/alerts", "/admin/overview", "/home", "/drivers", `/jobs/${job}`]) {
    const res = await office("GET", path);
    assert.ok(!/cannot be dispatched|licence expired|Driver compliance|not cleared|penalty points/i.test(JSON.stringify(ok(res)).replace(/truck[^"]*/gi, "")), path);
  }
  same(String((await db.query("SELECT license_expiry FROM drivers WHERE id=101"))[0][0].license_expiry).slice(0, 10), "2020-01-01", "stored dates stay");
});

test("an archived driver gets no job, a restored one does", async () => {
  const id = await add("Old Driver", "old@test.local");
  ok(await office("PATCH", `/drivers/${id}/archive`, { archived: true }));
  const job = await book(null, 1500);
  assert.ok((await give(job, id)).status >= 400);
  ok(await office("PATCH", `/drivers/${id}/archive`, { archived: false }));
  ok(await give(job, id));
});

test("one driver is not on two jobs at once, and the truck is still checked", async () => {
  const id = await add("Busy Driver", "busy@test.local");
  const one = await book(null, 3000), two = await book(null, 3010);
  ok(await give(one, id));
  assert.ok((await give(two, id, { vehicle_id: 102 })).status >= 400, "clash");
  await db.query("UPDATE vehicles SET mot_expiry=curdate()-interval 5 day WHERE id=102");
  const other = await add("Free Driver", "free@test.local");
  const res = await give(two, other, { vehicle_id: 102 });
  assert.ok(res.status >= 400 && /MOT/.test(JSON.stringify(res.body)), JSON.stringify(res));
});

(async () => {
  await new Promise(resolve => httpServer.listening ? resolve() : httpServer.listen(0, resolve));
  base = `http://localhost:${httpServer.address().port}/api`;
  admin = await login("admin@test.local");
  await people(13);
  let failed = 0;
  for (const [name, run] of tests) {
    try { await run(); console.log(`ok    ${name}`); } catch (error) { failed++; console.log(`FAIL  ${name}\n${error.stack}`); }
  }
  console.log(failed ? `${failed} of ${tests.length} failed.` : `All ${tests.length} job checks passed.`);
  process.exit(failed ? 1 : 0);
})().catch(error => { console.error(error); process.exit(1); });
