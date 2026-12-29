// The full history of a job, end to end through the API: every change with its second, who did it and why; the line
// that says where the truck is going; the driver's reason for being late; and jobs from before the history existed.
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
    return json(200, { routes: [{ distance: 80467 * legs.length, duration: 3600 * legs.length, legs, geometry: { coordinates: [] } }] });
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
const read = async id => ok(await office("GET", `/jobs/${id}/history`));
const labels = async id => (await read(id)).history.map(entry => entry.label);
const last = async id => (await read(id)).history.pop();
const panel = async (n, id) => ok(await driver(n, "GET", "/panel")).jobs.find(job => job.id === id);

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

test("office changes: who, when to the second, from what to what, and the reason", async () => {
  const id = await book(null, 3000, { stops: [{ stop_type: "delivery", address: C }] });
  let { history, complete, live } = await read(id);
  same([complete, history.length, history[0].kind, history[0].by, live.state, live.to.label], [true, 1, "created", admin.user?.name || admin.name, "waiting", "Collection"]);
  assert.match(history[0].at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/);
  const age = Date.now() - new Date(history[0].at).getTime();
  assert.ok(age > -2000 && age < 60000, "UK time of the change itself");

  ok(await office("PATCH", `/jobs/${id}/assignment`, { driver_id: 101, vehicle_id: 101 }));
  same((await labels(id)).slice(1), ["Driver assigned: Driver 1", "Truck assigned: T01EST"]);
  ok(await office("PATCH", `/jobs/${id}/assignment`, { driver_id: 101 }));
  same((await labels(id)).length, 3, "saving the same thing again is not a change");

  ok(await office("PUT", `/jobs/${id}`, { drop_address: D, freight_amount: 750, calculated_arrival: inMins(3160) }));
  const edit = await last(id);
  same([edit.label, edit.changes.map(change => change.what).slice(0, 2)], ["Job details changed", ["First delivery address", "Arrive at first stop"]]);
  same(edit.changes.find(change => change.what === "Freight"), { what: "Freight", from: "£600.00", to: "£750.00" });

  ok(await office("POST", `/jobs/${id}/notes`, { note_text: "Gate code 4411" }));
  same((await last(id)).changes, [{ what: "Note", to: "Gate code 4411" }]);
  const refused = await office("PATCH", `/jobs/${id}/status`, { status: "active" });
  same([refused.status, (await last(id)).label], [409, "Office note"], "a refused change is not in the history");
  ok(await office("PATCH", `/jobs/${id}/status`, { status: "blocked", reason: "Customer closed" }));
  same([(await last(id)).label, (await last(id)).reason, (await read(id)).live], ["Job blocked", "Customer closed", null]);
  ok(await office("PATCH", `/jobs/${id}/status`, { status: "planned" }));
  same((await last(id)).label, "Job opened again: Blocked → Planned");
});

test("driver steps, GPS, a handover and a proof of delivery are all there, in order", async () => {
  const id = await book(1, -10, { stops: [{ stop_type: "delivery", address: C }] });
  ok(await driver(1, "POST", `/jobs/${id}/geofence-events`, { pointId: "pickup", event: "enter", latitude: 53.4, longitude: -2.3, occurredAt: `${inMins(0)}` }), 201);
  for (const status of ["arrived_pickup", "loaded", "in_transit"]) ok(await step(1, id, status));
  ok(await office("PATCH", `/jobs/${id}/assignment`, { driver_id: 102, change_reason: "Driver 1 is ill", meeting_place: "Keele services" }));
  let entry = await last(id);
  same([entry.label, entry.reason, entry.changes], ["Driver changed: Driver 1 → Driver 2", "Driver 1 is ill", [{ what: "Meeting place", to: "Keele services" }]]);
  ok(await driver(2, "POST", `/jobs/${id}/take-over`, {}));
  ok(await driver(2, "PATCH", `/jobs/${id}/primary-drop/status`, { status: "arrived" }));
  same((await read(id)).live.state, "at");
  ok(await driver(2, "POST", `/jobs/${id}/drops/drop-1/pod`, { signatureData: PNG, deliveryNotes: "Left with Sam" }));
  const { live, history } = await read(id);
  same([live.state, live.from.label, live.to.label], ["going", "Drop 1", "Drop 2"]);
  same(history.map(item => item.label), ["Job " + (await read(id)).history[0].label.split(" ")[1] + " created", "Driver assigned: Driver 1", "Truck assigned: T01EST", "GPS: truck reached the collection",
    "Arrived at the collection", "Loaded", "Left the collection, going to Drop 1", "Driver changed: Driver 1 → Driver 2", "Driver 2 took over the trip", "Arrived at Drop 1", "Drop 1 delivered"]);
  same(history[10].changes, [{ what: "Proof of delivery", to: "signature" }, { what: "Note", to: "Left with Sam" }]);
  same([history[4].by, history[9].by, history[3].source], ["Driver 1", "Driver 2", "gps"]);

  const stop = (await panel(2, id)).routePoints[2].id;
  ok(await driver(2, "POST", `/jobs/${id}/drops/${stop}/failed`, { reason: "Site closed" }));
  same((await read(id)).history.slice(-2).map(item => [item.label, item.reason]), [["Drop 2 not delivered", "Site closed"], ["Job completed", ""]]);
});

test("late: the app asks why, the office sees the reason at the stop, and it asks again only when it gets worse", async () => {
  const id = await book(3, -200);
  for (const status of ["arrived_pickup", "loaded", "in_transit"]) ok(await step(3, id, status));
  let job = await panel(3, id);
  same([job.late.label, job.late.ask, job.late.mins >= 139 && job.late.mins <= 142], ["Drop 1", true, true]);
  let { live } = await read(id);
  same([live.state, live.arrivalPassed || live.arrive > live.plannedArrival, live.reason], ["going", true, null]);
  same((await driver(3, "POST", `/jobs/${id}/late-reason`, { reason: " " })).status, 400);
  same((await driver(1, "POST", `/jobs/${id}/late-reason`, { reason: "Traffic" })).status, 404, "not another driver's job");
  ok(await driver(3, "POST", `/jobs/${id}/late-reason`, { reason: "Traffic on the M6" }));
  ok(await driver(3, "POST", `/jobs/${id}/late-reason`, { reason: "Traffic on the M6" }));
  const seen = await read(id);
  same(seen.lateReasons.map(item => [item.text, item.by, item.pointLabel]), [["Traffic on the M6", "Driver 3", "Drop 1"]], "a resent reason is kept once");
  same([seen.live.reason.text, (await panel(3, id)).late.ask], ["Traffic on the M6", false]);
  same(ok(await office("GET", "/jobs?history=all")).jobs.find(item => item.id === id).delayReason, "Traffic on the M6");

  ok(await driver(3, "PATCH", `/jobs/${id}/eta`, { eta: inMins(60) }));
  const eta = await last(id);
  same([eta.label, eta.changes[0].what], ["Driver sent a new arrival time for Drop 1", "Arrival"]);
  ({ live } = await read(id));
  same([live.arrive, live.basis, live.lateMins >= 109], [inMins(60), "driver", true]);
  same((await panel(3, id)).late.ask, false, "not worse than at the last reason");
  ok(await driver(3, "PATCH", `/jobs/${id}/eta`, { eta: inMins(200) }));
  same((await panel(3, id)).late.ask, true, "much later than before: asked again");
  ok(await driver(3, "PATCH", `/jobs/${id}/eta`, { eta: inMins(201), reason: "Tyre changed" }));
  same([(await read(id)).live.reason.text, (await panel(3, id)).late.ask], ["Tyre changed", false], "a reason can go with the new time");
  ok(await office("PATCH", `/jobs/${id}/status`, { status: "active", delay_reason: "Customer told" }));
  same((await read(id)).lateReasons.pop().by, admin.user?.name || admin.name);
});

test("a step tapped without signal keeps its own time and says when it was received", async () => {
  const id = await book(1, 200 * 24, {});
  await db.query("UPDATE trips SET planned_departure=NOW() - INTERVAL 30 MINUTE WHERE id=?", [id]);
  await db.query("UPDATE job_history SET at=at - INTERVAL 1 HOUR WHERE trip_id=?", [id]);
  const tapped = `${inMins(-20)}:37`;
  ok(await step(1, id, "arrived_pickup", { occurredAt: tapped }));
  let entry = await last(id);
  same([entry.at, entry.exact, Boolean(entry.receivedAt)], [tapped, true, true]);
  ok(await step(1, id, "loaded", { occurredAt: inMins(-10) }));   // older apps send no seconds
  entry = await last(id);
  same([entry.at.slice(0, 16), entry.exact], [inMins(-10), false]);
});

test("a job planned again after a failed collection starts clean: no old arrival, no old reason", async () => {
  const id = await book(1, 60 * 24 * 9);
  await db.query("UPDATE trips SET planned_departure=NOW() - INTERVAL 40 MINUTE, dispatch_status='planned' WHERE id=?", [id]);
  ok(await step(1, id, "arrived_pickup"));
  ok(await driver(1, "POST", `/jobs/${id}/late-reason`, { reason: "Traffic" }));
  ok(await step(1, id, "failed_delivery", { reason: "Site shut" }));
  same((await last(id)).reason, "Site shut");
  ok(await driver(1, "POST", `/jobs/${id}/reschedule`, { newDate: inMins(60 * 24 * 20), reason: "Opens later" }));
  const { live, lateReasons, history } = await read(id);
  same([live.state, live.lateMins, lateReasons, history.pop().reason], ["waiting", 0, [], "Opens later"]);
  const point = ok(await office("GET", "/jobs?history=all")).jobs.find(job => job.id === id).punctuality.points[0];
  same([point.status, point.actualArrival], ["pending", null]);
});

test("goods added to a running job without goods lines are one clear line", async () => {
  const id = await book(null, 60 * 24 * 30);
  ok(await office("POST", `/jobs/${id}/goods`, { description: "5 pallets cement", load_at: "pickup", unload_at: "drop-1", client_name: "Cement Co", price_gbp: 200 }));
  assert.ok((await labels(id)).includes("Order added: 5 pallets cement"), (await labels(id)).join(" | "));
});

test("jobs from before the history keep their old steps, and new changes follow", async () => {
  const id = await book(null, 5000);
  await db.query("DELETE FROM job_history WHERE trip_id=?", [id]);
  await db.query("UPDATE trips SET created_at=NOW() - INTERVAL 2 DAY WHERE id=?", [id]);
  await db.query("INSERT INTO driver_job_status_events (trip_id,driver_id,status,source,created_at) VALUES (?,101,'accepted','dispatch',NOW() - INTERVAL 1 DAY)", [id]);
  ok(await office("PATCH", `/jobs/${id}/assignment`, { priority_level: "critical" }));
  const { complete, history } = await read(id);
  same([complete, history.map(item => item.kind), history[1].exact], [false, ["created", "driver", "edit"], false]);
  same(history[2].changes, [{ what: "Priority", from: "standard", to: "critical" }]);
});

test("only the office with the Jobs page may read it", async () => {
  const id = await book(null, 6000);
  same([(await call(null, "GET", `/jobs/${id}/history`)).status, (await call(drivers[1], "GET", `/jobs/${id}/history`)).status, (await office("GET", "/jobs/999999/history")).status], [401, 403, 404]);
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
