// What the GPS says about a job, end to end through the API: the arrival time by road from where the truck is, the place
// name instead of coordinates, and the road already driven.
// Runs ONLY against a database whose name ends in "_test" (npm test makes one). Postcodes and roads are made up here.
require("dotenv").config();
const assert = require("assert");
if (!/_test$/i.test(process.env.DB_NAME || "")) {
  console.error("Refusing to run: set DB_NAME to a database ending in _test.");
  process.exit(1);
}
const PLACES = { M171PG: [53.467, -2.32], B461AL: [52.523, -1.70] };
const passOn = global.fetch;
const json = (status, body) => new Response(JSON.stringify(body), { status });
const asked = [];
let servicesDown = false;
const metres = ([aLng, aLat], [bLng, bLat]) => Math.hypot((bLat - aLat) * 111320, (bLng - aLng) * 111320 * Math.cos(aLat * Math.PI / 180));
global.fetch = async (url, options) => {
  const text = String(url);
  if (!/api\.postcodes\.io|router\.project-osrm\.org/.test(text)) return passOn(url, options);
  asked.push(text);
  if (servicesDown) return json(503, {});
  if (text.includes("/postcodes?lon=")) return json(200, { status: 200, result: [{ postcode: "CW12 1AA", admin_district: "Cheshire East", region: "North West" }] });
  if (text === "https://api.postcodes.io/postcodes") {
    return json(200, { status: 200, result: JSON.parse(options.body).postcodes.map(query => ({ query, result: PLACES[query] ? { latitude: PLACES[query][0], longitude: PLACES[query][1] } : null })) });
  }
  if (text.includes("api.postcodes.io")) {
    const code = decodeURIComponent(text.split("/").pop()).replace(/\s/g, "");
    return PLACES[code] ? json(200, { status: 200, result: { postcode: code, latitude: PLACES[code][0], longitude: PLACES[code][1] } }) : json(404, { status: 404 });
  }
  // A road is as long as the straight line here and driven at 40 mph, the truck speed in Settings.
  const spots = text.split("/driving/")[1].split("?")[0].split(";").map(spot => spot.split(",").map(Number));
  const legs = spots.slice(1).map((spot, index) => { const distance = metres(spots[index], spot); return { distance, duration: distance / 17.8816 }; });
  const sum = key => legs.reduce((total, leg) => total + leg[key], 0);
  return json(200, { routes: [{ distance: sum("distance"), duration: sum("duration"), legs, geometry: { coordinates: spots } }] });
};

const db = require("../db/connection");
const { httpServer } = require("../server");
const { addWallMinutes, wallMinutesBetween, ukNowDateTimeKey } = require("../utils/jobDateTimes");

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

const live = async id => ok(await office("GET", `/jobs/${id}/history`)).live;
const age = (n, mins) => db.query("UPDATE vehicles SET last_ping_at=NOW() - INTERVAL ? MINUTE WHERE id=?", [mins, 100 + n]);
const about = (actual, expected, why) => assert.ok(actual != null && Math.abs(actual - expected) <= 4, `${why}: ${actual}, expected about ${expected}`);
const fromNow = key => wallMinutesBetween(inMins(0), key);
const waitFor = async (check, why) => { for (let n = 0; n < 40; n++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 50)); } assert.fail(why); };
// 0.5 degrees north of the delivery: 34.6 miles, 52 minutes at 40 mph.
const NORTH = [53.023, -1.70], MINS = 52, MILES = 35;

test("the arrival time comes from where the truck is, on Live tracking and on the job", async () => {
  await clean();
  const id = await book(1, -60);               // delivery planned in 90 minutes
  await onTheRoad(1, id);
  await ping(1, ...NORTH);
  const shown = await truck(1), job = await live(id);
  same([shown.etaBasis, shown.etaMiles, shown.etaRisk], ["gps", MILES, false]);
  about(fromNow(shown.etaRaw.replace("T", " ")), MINS, "Live tracking");
  same([job.basis, job.lateMins, job.gps.miles, job.gps.byRoad], ["gps", 0, MILES, true]);
  about(fromNow(job.arrive), MINS, "job");
  about(fromNow(job.leave), MINS + 60, "leaves after an hour of unloading");
  const page = ok(await office("GET", "/admin/tracking/vehicles/101")).trip;
  same([page.etaBasis, page.etaMiles, page.etaLate], ["gps", MILES, false]);
  // Nearer now: less time, without the plan having a say.
  await ping(1, 52.623, -1.70);
  about(fromNow((await live(id)).arrive), 10, "seven miles left");
  await ping(1, 52.5231, -1.7001);
  about(fromNow((await live(id)).arrive), 0, "at the gate");
});

test("a truck that cannot make it is late before the planned time has passed", async () => {
  await clean();
  const id = await book(1, -130);              // delivery planned in 20 minutes
  await onTheRoad(1, id);
  await ping(1, ...NORTH);
  const all = await board(), shown = all.trucks.find(item => item.id === 101);
  same([shown.etaBasis, shown.etaRisk], ["gps", true]);
  const note = all.exceptions.find(item => item.vehicleId === 101 && /is late/.test(item.title));
  assert.match(note.description, /^Planned .*, by GPS it arrives /);
  about((await live(id)).lateMins, MINS - 20, "late on the job");
});

test("a later time from the driver wins, an earlier one does not", async () => {
  await clean();
  const id = await book(1, -60);
  await onTheRoad(1, id);
  await ping(1, ...NORTH);
  for (const [mins, basis, expected] of [[120, "driver", 120], [15, "gps", MINS]]) {
    ok(await driver(1, "PATCH", `/jobs/${id}/eta`, { eta: inMins(mins) }));
    const shown = await truck(1), job = await live(id);
    same([shown.etaBasis, job.basis], [basis, basis]);
    about(fromNow(job.arrive), expected, `driver says ${mins}`);
    same(shown.etaRisk, basis === "driver", "30 minutes behind the plan is late, whoever says so");
    if (basis !== "driver") continue;
    const note = (await board()).exceptions.find(item => item.vehicleId === 101 && /is late/.test(item.title));
    assert.match(note.description, /^Planned .*, the driver says /);
    await ping(1, 52.5231, -1.7001);
    same([(await truck(1)).etaBasis, (await live(id)).basis], ["gps", "gps"], "at the gate the old estimate no longer counts");
    await ping(1, ...NORTH);
  }
});

test("an old position or no answer from the road service: back to the plan", async () => {
  await clean();
  const id = await book(1, -60);
  await onTheRoad(1, id);
  await ping(1, ...NORTH);
  await age(1, 40);
  same([(await truck(1)).etaBasis, (await live(id)).basis === "gps"], ["plan", false]);
  servicesDown = true;
  await ping(1, 54.9, -1.6);
  const shown = await truck(1), job = await live(id);
  same([shown.etaBasis, job.basis === "gps", job.gps.byRoad], ["plan", false, false]);
  servicesDown = false;
});

test("a place name instead of coordinates; what the office typed stays", async () => {
  await clean();
  const id = await book(1, -60);
  await onTheRoad(1, id);
  await ping(1, 53.16, -2.21);
  await waitFor(async () => (await db.query("SELECT current_location AS at FROM vehicles WHERE id=101"))[0][0].at === "Near Cheshire East, CW12 1AA", "not named after the ping");
  same([(await truck(1)).location, (await live(id)).gps.place], ["Near Cheshire East, CW12 1AA", "Near Cheshire East, CW12 1AA"]);
  ok(await office("PATCH", "/admin/tracking/vehicles/101", { current_location: "Keele services" }));
  same((await truck(1)).location, "Keele services");
  ok(await office("PATCH", "/admin/tracking/vehicles/101", { gps_latitude: 53.2, gps_longitude: -2.3, mark_ping_now: true }));
  same((await truck(1)).location, "Near Cheshire East, CW12 1AA", "a new position by hand gets its own place");
});

test("the road driven is kept per job, with a dashed part where the GPS was away", async () => {
  await clean();
  const id = await book(1, -60);
  await onTheRoad(1, id);
  const path = async () => ok(await office("GET", "/admin/tracking/vehicles/101/path"));
  const count = async () => Number((await db.query("SELECT COUNT(*) AS n FROM truck_path_points WHERE trip_id=?", [id]))[0][0].n);
  await ping(1, 53.400, -2.30); await waitFor(async () => await count() === 1, "first point");
  await ping(1, 53.4005, -2.30);                                   // 55 metres: standing in a queue
  await ping(1, 53.38, -2.30, 60, { accuracy: 900 });              // too rough for a line on the map
  await ping(1, 53.39, -2.30); await waitFor(async () => await count() === 2, "second point");
  same((await path()).path, [{ gap: false, coordinates: [[-2.3, 53.4], [-2.3, 53.39]] }]);
  await db.query("UPDATE truck_path_points SET at=at - INTERVAL 1 HOUR WHERE trip_id=?", [id]);
  await ping(1, 53.20, -2.30); await waitFor(async () => await count() === 3, "after the gap");
  await ping(1, 53.19, -2.30); await waitFor(async () => await count() === 4, "going on");
  same((await path()).path.map(part => [part.gap, part.coordinates.length]), [[false, 2], [true, 2], [false, 2]]);
  same(ok(await office("GET", `/jobs/${id}/route-map`)).path.length, 3, "also on the map of the job");
  same((await call(drivers[1], "GET", "/admin/tracking/vehicles/101/path")).status, 403, "not for drivers");
});

test("outside services only ever get points and postcodes", async () => {
  assert.ok(asked.length > 10);
  for (const url of asked) assert.ok(/^https:\/\/(api\.postcodes\.io\/postcodes(\?lon=[-\d.]+&lat=[-\d.]+&limit=1&widesearch=true|\/[A-Z0-9%]+)?|router\.project-osrm\.org\/route\/v1\/driving\/[-\d.,;]+\?[a-z=&]+)$/i.test(url), url);
});

(async () => {
  await new Promise(resolve => (httpServer.listening ? resolve() : httpServer.listen(0, resolve)));
  base = `http://127.0.0.1:${httpServer.address().port}/api`;
  admin = await login("admin@test.local");
  await people(1);
  let failed = 0;
  for (const [name, run] of tests) {
    try { await run(); console.log(`ok  ${name}`); }
    catch (error) { failed += 1; console.error(`FAIL ${name}\n${error.stack}`); }
  }
  process.exit(failed ? 1 : 0);
})().catch(error => { console.error(error); process.exit(1); });
