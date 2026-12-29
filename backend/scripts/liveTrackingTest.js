// Live tracking, end to end through the API: whose truck a driver's GPS moves, which job and state each truck shows,
// that old speeds and old forms never pass as live, and the stops for the map.
// Runs ONLY against a database whose name ends in "_test" (npm test makes one). Postcodes and roads are made up here.
require("dotenv").config();
const assert = require("assert");
if (!/_test$/i.test(process.env.DB_NAME || "")) {
  console.error("Refusing to run: set DB_NAME to a database ending in _test.");
  process.exit(1);
}
const PLACES = { M171PG: [53.467, -2.32], B461AL: [52.523, -1.70], LS98AG: [53.77, -1.53], DE742TZ: [52.83, -1.31] };
const passOn = global.fetch;
const json = (status, body) => new Response(JSON.stringify(body), { status });
global.fetch = async (url, options) => {
  const text = String(url);
  if (text === "https://api.postcodes.io/postcodes") {
    return json(200, { status: 200, result: JSON.parse(options.body).postcodes.map(query => ({ query, result: PLACES[query] ? { latitude: PLACES[query][0], longitude: PLACES[query][1] } : null })) });
  }
  if (text.includes("api.postcodes.io")) {
    const code = decodeURIComponent(text.split("/").pop()).replace(/\s/g, "");
    return PLACES[code] ? json(200, { status: 200, result: { postcode: code, latitude: PLACES[code][0], longitude: PLACES[code][1] } }) : json(404, { status: 404 });
  }
  if (text.includes("router.project-osrm.org")) {
    const legs = text.split("/driving/")[1].split("?")[0].split(";").slice(1).map(() => ({ distance: 80467, duration: 3600 }));
    return json(200, { routes: [{ distance: 80467 * legs.length, duration: 3600 * legs.length, legs, geometry: { coordinates: [[-2.32, 53.467], [-1.7, 52.523]] } }] });
  }
  return passOn(url, options);
};

const db = require("../db/connection");
const { httpServer } = require("../server");
const { addWallMinutes, ukNowDateTimeKey } = require("../utils/jobDateTimes");

const A = "Trafford Park, Manchester M17 1PG", B = "Hams Hall, Birmingham B46 1AL", C = "Unit 1, Leeds LS9 8AG", D = "Unit 4, Derby DE74 2TZ";
const PNG = `data:image/png;base64,iVBORw0KGgo${"A".repeat(200)}`;
const inMins = mins => addWallMinutes(ukNowDateTimeKey(), mins);
let base, admin;
async function call(user, method, path, body) {
  const response = await fetch(base + path, {
    method, headers: { "content-type": "application/json", ...(user ? { "x-session-user-id": String(user.id), "x-session-token": user.sessionToken } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await response.text();
  try { return { status: response.status, body: JSON.parse(text) }; } catch { return { status: response.status, body: text }; }
}
const login = async email => { const { body } = await call(null, "POST", "/auth/login", { email, password: "Test@12345" }); return { ...body, id: body.id || body.user?.id }; };
const ok = (res, status) => { assert.ok(status ? res.status === status : res.status < 300, JSON.stringify(res)); return res.body; };
const same = (value, expected, why) => assert.deepEqual(value, expected, why);
const office = (method, path, body) => call(admin, method, path, body);
const drivers = {};
const driver = (n, method, path, body) => call(drivers[n], method, `/drivers/me${path}`, body);
const step = (n, id, status, extra) => driver(n, "PATCH", `/jobs/${id}/status`, { status, ...extra });

async function people(count) {
  const [[{ password }]] = await db.query("SELECT password FROM users WHERE id=1");
  for (let n = 1; n <= count; n++) {
    const id = 100 + n;
    await db.query("INSERT INTO users (id,name,email,password,role,approval_status) VALUES (?,?,?,?,'driver','active')", [id, `Driver ${n}`, `d${n}@test.local`, password]);
    await db.query(`INSERT INTO vehicles (id,registration_number,fleet_code,model_name,truck_type,status,mot_expiry,insurance_expiry,road_tax_expiry,tacho_calibration_expiry,inspection_frequency_weeks)
      VALUES (?,?,?,'DAF LF','Rigid','available',curdate()+interval 200 day,curdate()+interval 200 day,curdate()+interval 200 day,curdate()+interval 200 day,6)`, [id, `T0${n}EST`, `TT-${n}`]);
    await db.query("INSERT INTO maintenance_jobs (job_number,vehicle_id,service_type,due_date,service_date,status,asset_type) VALUES (?,?,'Safety inspection',curdate()-interval 5 day,curdate()-interval 5 day,'completed','vehicle')", [`MT-${id}`, id]);
    await db.query(`INSERT INTO drivers (id,user_id,employee_code,full_name,phone,license_number,license_expiry,medical_expiry,cpc_expiry,tacho_card_expiry,date_of_birth,dvla_check_date,penalty_points,onboarding_status,shift_status,compliance_status)
      VALUES (?,?,?,?,'07911 555001',?,curdate()+interval 900 day,curdate()+interval 900 day,curdate()+interval 700 day,curdate()+interval 800 day,'1980-01-15',curdate()-interval 30 day,0,'active','ready','clear')`, [id, id, `DT-${id}`, `Driver ${n}`, `LIC${id}`]);
    drivers[n] = await login(`d${n}@test.local`);
    ok(await driver(n, "POST", "/shift/start", {}));
  }
}
async function book(n, start, extra = {}) {
  return ok(await office("POST", "/jobs", {
    client_name: "Acme Ltd", pickup_address: A, drop_address: B, planned_departure: inMins(start), loading_done_time: inMins(start + 60),
    calculated_arrival: inMins(start + 150), calculated_unload_end: inMins(start + 210), driver_id: n ? 100 + n : null, vehicle_id: n ? 100 + n : null,
    freight_amount: 600, load_description: "Tiles", stops: [], ...extra
  }), 201).job.id;
}
const tests = [];
const test = (name, run) => tests.push([name, run]);
const ping = async (n, latitude, longitude, speedKph = 60, extra = {}) => ok(await driver(n, "POST", "/location", { latitude, longitude, accuracy: 8, speedKph, ...extra }));
const board = async () => ok(await office("GET", "/admin/tracking"));
const truck = async n => (await board()).trucks.find(item => item.id === 100 + n);
const clean = async () => {
  await db.query("DELETE FROM trips WHERE vehicle_id > 100 OR driver_id > 100");
  await db.query("UPDATE vehicles SET status='available', current_location=NULL, speed_kph=0, gps_latitude=NULL, gps_longitude=NULL, gps_accuracy_m=NULL, last_ping_at=NULL WHERE id > 100");
};
const onTheRoad = async (n, id) => { for (const status of ["arrived_pickup", "loaded", "in_transit"]) ok(await step(n, id, status)); };

test("driving to the collection is moving; the speed is in mph", async () => {
  await clean();
  await book(1, 40);
  same((await ping(1, 52.6, -1.1, 80)).vehicleId, 101);
  const shown = await truck(1);
  same([shown.movementState, shown.speed, shown.latitude, shown.free], ["Moving", "50 mph", 52.6, false]);
});

test("a blocked job and a failed delivery keep their GPS, and the truck is not free", async () => {
  await clean();
  const id = await book(1, -30);
  await onTheRoad(1, id);
  ok(await office("PATCH", `/jobs/${id}/status`, { status: "blocked", reason: "Police stop" }));
  same((await ping(1, 52.7, -1.2)).tracked, true);
  const board1 = await truck(1);
  same([board1.latitude, board1.movementState, board1.free], [52.7, "Moving", false]);
  ok(await office("PATCH", `/jobs/${id}/status`, { status: "active" }));
  ok(await step(1, id, "arrived_drop"));
  ok(await step(1, id, "failed_delivery", { reason: "Site shut" }));
  same((await ping(1, 52.8, -1.3)).tracked, true);
  same((await truck(1)).latitude, 52.8);
  assert.ok((await board()).exceptions.some(item => item.vehicleId === 101 && /delivery failed/.test(item.title)));
});

test("a new driver's phone moves the truck only after they take the trip over", async () => {
  await clean();
  const id = await book(1, -30);
  await onTheRoad(1, id);
  await ping(1, 52.4, -1.8);
  ok(await office("PATCH", `/jobs/${id}/assignment`, { driver_id: 102, change_reason: "Taken ill", meeting_place: "Keele services" }));
  same((await ping(2, 50.1, -5.1)).tracked, false);
  same((await truck(1)).latitude, 52.4);
  ok(await driver(2, "POST", `/jobs/${id}/take-over`, {}));
  same((await ping(2, 52.5, -1.9)).vehicleId, 101);
});

test("after the last delivery the GPS stays with that truck, not with tomorrow's", async () => {
  await clean();
  const id = await book(1, -200);
  await book(1, 60 * 23, { vehicle_id: 102 });
  await onTheRoad(1, id);
  ok(await driver(1, "PATCH", `/jobs/${id}/primary-drop/status`, { status: "arrived" }));
  ok(await driver(1, "POST", `/jobs/${id}/pod`, { signatureData: PNG }));
  same((await ping(1, 51.5, -0.1)).vehicleId, 101);
  same([(await truck(1)).movementState, (await truck(2)).latitude], ["Moving", null]);
  assert.match((await truck(2)).eta, /^\d{2} \w+, \d{2}:\d{2}$/, "another day shows its date");
  // The next collection is close now: the driver is in the other truck.
  await db.query("UPDATE trips SET planned_departure=? WHERE vehicle_id=102", [inMins(30)]);
  same((await ping(1, 51.6, -0.2)).vehicleId, 102);
});

test("today's job is shown, not one that was never closed", async () => {
  await clean();
  const old = await book(3, 10);
  await db.query("UPDATE trips SET vehicle_id=101, dispatch_status='active', driver_job_status='in_transit', planned_departure=NOW()-INTERVAL 20 DAY, calculated_arrival=NOW()-INTERVAL 20 DAY, calculated_unload_end=NOW()-INTERVAL 20 DAY WHERE id=?", [old]);
  const today = await book(1, 60);
  same((await truck(1)).tripId, today);
  same(ok(await office("GET", "/admin/tracking/vehicles/101")).trip.id, today);
});

test("an old speed is no speed, and only trucks with work now are asked about", async () => {
  await clean();
  const id = await book(1, -30);
  await onTheRoad(1, id);
  await ping(1, 52.4, -1.8, 98);
  assert.ok((await board()).exceptions.some(item => item.vehicleId === 101 && /over 56 mph/.test(item.title)));
  await db.query("UPDATE vehicles SET last_ping_at=NOW()-INTERVAL 3 HOUR WHERE id=101");
  const { exceptions } = await board();
  same(exceptions.filter(item => item.vehicleId === 101).map(item => item.title), ["T01EST: no live GPS"]);
  same(exceptions.filter(item => [102, 103].includes(item.vehicleId)), []);
  same([(await truck(1)).speed, (await truck(1)).overspeed], ["—", false]);
});

test("the Available card and its list always agree", async () => {
  await clean();
  await db.query("UPDATE vehicles SET mot_expiry=CURDATE()-INTERVAL 1 DAY WHERE id=103");
  const { operationalSummary, trucks } = await board();
  await db.query("UPDATE vehicles SET mot_expiry=CURDATE()+INTERVAL 200 DAY WHERE id=103");
  same(trucks.filter(item => item.free).length, operationalSummary.find(item => item.key === "available").value);
  same(trucks.find(item => item.id === 103).free, false);
});

test("a hand edit keeps the driver's newer position; a place name alone is no new GPS; useless GPS is ignored", async () => {
  await clean();
  await book(1, 10);
  await ping(1, 52.4, -1.8);
  await db.query("UPDATE vehicles SET last_ping_at=NOW()-INTERVAL 2 DAY WHERE id=101");
  ok(await office("PATCH", "/admin/tracking/vehicles/101", { current_location: "Leeds depot", mark_ping_now: true }));
  const shown = await truck(1);
  same([shown.location, shown.latitude, shown.stale], ["Leeds depot", 52.4, true]);
  ok(await office("PATCH", "/admin/tracking/vehicles/101", { gps_latitude: 53.1, gps_longitude: -1.8, mark_ping_now: true }));
  same((await truck(1)).stale, false);
  same((await ping(1, 0, 0)).tracked, false);
  same((await ping(1, 55, -3, 0, { accuracy: 9000 })).tracked, false);
  same((await truck(1)).latitude, 53.1);
});

test("the stops of the job for the map, with what is done, only for the office", async () => {
  await clean();
  const id = await book(1, -30);
  await onTheRoad(1, id);
  const { points, legs, jobId } = ok(await office("GET", "/admin/tracking/vehicles/101/route"));
  same([jobId, points.map(point => [point.label, point.status, point.resolved]), legs.map(leg => leg.source)],
    [id, [["Collection", "completed", true], ["Drop 1", "pending", true]], ["road"]]);
  same(ok(await office("GET", "/admin/tracking/vehicles/102/route")).points, []);
  same((await call(drivers[1], "GET", "/admin/tracking/vehicles/101/route")).status, 403);
  same((await call(null, "GET", "/admin/tracking/vehicles/101/route")).status, 401);
});

(async () => {
  await new Promise(resolve => (httpServer.listening ? resolve() : httpServer.listen(0, resolve)));
  base = `http://127.0.0.1:${httpServer.address().port}/api`;
  admin = await login("admin@test.local");
  await people(3);
  let failed = 0;
  for (const [name, run] of tests) {
    try { await run(); console.log(`ok  ${name}`); }
    catch (error) { failed += 1; console.error(`FAIL ${name}\n${error.stack}`); }
  }
  process.exit(failed ? 1 : 0);
})().catch(error => { console.error(error); process.exit(1); });
