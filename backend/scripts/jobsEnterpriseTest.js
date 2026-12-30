// Jobs, end to end through the API: goods of several clients on one trip (A, B, C, D), loading on the way, coming back
// to the yard, adding goods to a running job, handing a trip to another driver or truck, refused goods, one invoice
// per client, and the rules that keep bookings, times and costs right.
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

test("A, B, C, D on one trip: goods of two clients, loaded and unloaded on the way, back to the yard, two invoices", async () => {
  const id = await book(1, -300, {
    drop_address: B,
    stops: [{ stop_type: "delivery", address: C }, { stop_type: "delivery", address: D }, { stop_type: "return", address: A }],
    goods: [
      { description: "Tiles", pallets: 10, load_point: "pickup", unload_point: "drop-1", price_gbp: 300 },
      { description: "Steel", pallets: 6, load_point: "pickup", unload_point: "stop-1", price_gbp: 250 },
      { description: "Paper", pallets: 12, load_point: "drop-1", unload_point: "stop-0", client_name: "Beta Paper", price_gbp: 200 },
      { description: "Glass", pallets: 4, load_point: "stop-0", unload_point: "stop-1", client_name: "Beta Paper", price_gbp: 100 }
    ]
  });
  let job = await row(id);
  same([job.freightValue, job.onBoard.pallets], [850, 18]);
  same(job.goods.map(line => [line.description, line.loadLabel, line.unloadLabel, line.client]), [
    ["Tiles", "Collection", "Drop 1", "Acme Ltd"], ["Steel", "Collection", "Drop 3", "Acme Ltd"], ["Paper", "Drop 1", "Drop 2", "Beta Paper"], ["Glass", "Drop 2", "Drop 3", "Beta Paper"]]);
  const [c, d, home] = job.stops.map(stop => stop.id);
  assert.ok(job.stops.every(stop => stop.plannedArrivalRaw), "blank stop times are filled from the drive times");
  same(job.stops[2].isReturnPoint, true);

  const seen = JSON.stringify(await panel(1, id));
  assert.ok(!/Beta Paper|price|850|£/i.test(seen), "the driver never sees another client's name or a price");
  const points = (await panel(1, id)).routePoints;
  same(points.map(point => [point.label, point.goods.unload.length, point.goods.load.length, point.needsPod]),
    [["Pickup", 0, 2, false], ["Drop 1", 1, 1, true], ["Drop 2", 1, 1, true], ["Drop 3", 2, 0, true], ["Return point", 0, 0, false]]);

  await onTheRoad(1, id);
  ok(await stopStep(1, id, "drop-1", "arrived")); ok(await pod(1, id, "drop-1"));
  job = await row(id);
  same(job.goods.map(line => line.state), ["delivered", "on_board", "on_board", "waiting"]);
  ok(await stopStep(1, id, c, "arrived")); ok(await pod(1, id, c));
  ok(await stopStep(1, id, d, "arrived")); ok(await pod(1, id, d));
  job = await row(id);
  same([job.status, new Set(job.goods.map(line => line.state)).size, job.goods[0].state], ["completed", 1, "delivered"]);
  assert.ok(home);

  const form = ok(await office("GET", "/admin/billing/form-data"));
  const parts = form.trips.filter(item => item.id === id);
  same(parts.map(item => [item.clientName, Number(item.freightAmountGbp), item.invoiced]), [["Acme Ltd", 550, false], ["Beta Paper", 300, false]]);
  const invoice = client_name => office("POST", "/admin/billing", { confirmed: true, trip_id: id, client_name, net_amount_gbp: 300, vat_treatment: "standard", vat_rate: 20, issued_at: inMins(0).slice(0, 10), due_date: inMins(43200).slice(0, 10), payment_status: "draft" });
  ok(await invoice("Acme Ltd"));
  no(await invoice("acme  ltd"), 409, /Acme Ltd's part of this job is already billed/);
  no(await invoice("Somebody Else"), 400, /Acme Ltd and Beta Paper/);
  const list = ok(await office("GET", "/admin/billing"));
  assert.ok(list.blockers.some(item => item.title.includes(`${job.code} (Beta Paper)`)), "the second client is still to be invoiced");
  ok(await invoice("Beta Paper"));
});

test("goods lines are checked", async () => {
  const send = goods => office("POST", "/jobs", { client_name: "Acme Ltd", pickup_address: A, drop_address: B, stops: [{ stop_type: "delivery", address: C }], goods });
  no(await send([{ description: "" }]), 400, /enter what the goods are/);
  no(await send([{ description: "Tiles", load_point: "stop-0", unload_point: "drop-1" }]), 400, /later stop/);
  no(await send([{ description: "Tiles", pallets: -1 }]), 400, /pallets/);
  no(await office("POST", "/jobs/estimate-route", { pickup_address: A, drop_address: B, stops: [{ address: "Somewhere" }] }), 400, /Stop 2 has no UK postcode/);
});

test("a loading place on the way needs no proof, also when it is Drop 1 or the last point", async () => {
  const id = await book(2, -300, {
    stops: [{ stop_type: "delivery", address: C }, { stop_type: "waypoint", address: D }],
    goods: [{ description: "Tiles", load_point: "pickup", unload_point: "stop-0" }, { description: "Paper", load_point: "drop-1", unload_point: "stop-0" }]
  });
  const job = await row(id);
  same(job.punctuality.points.map(point => point.label), ["Collection", "Pickup 1", "Drop 2", "Waypoint"]);
  await onTheRoad(2, id);
  same((await panel(2, id)).routePoints[1].needsPod, false);
  ok(await stopStep(2, id, "drop-1", "arrived")); ok(await stopStep(2, id, "drop-1", "completed"));
  const [c, w] = job.stops.map(stop => stop.id);
  ok(await stopStep(2, id, c, "arrived")); ok(await pod(2, id, c));
  same((await trip(id)).dispatch_status, "active");
  ok(await stopStep(2, id, w, "arrived")); ok(await stopStep(2, id, w, "completed"));
  same([(await trip(id)).dispatch_status, (await trip(id)).driver_job_status], ["completed", "delivered"]);
});

test("driver and truck stay booked until the last stop", async () => {
  await book(3, 1440, { stops: [{ stop_type: "delivery", address: C, planned_arrival: inMins(1800), planned_departure: inMins(1860) }] });
  const res = await office("POST", "/jobs", { client_name: "Acme Ltd", pickup_address: A, drop_address: B, planned_departure: inMins(1700), loading_done_time: inMins(1720), calculated_arrival: inMins(1780), calculated_unload_end: inMins(1790), driver_id: 103 });
  no(res, 409, /already on job/);
});

test("a trip is handed to another driver with a reason and carries on where it stopped", async () => {
  const id = await book(4, -300, { stops: [{ stop_type: "delivery", address: C }] });
  await onTheRoad(4, id);
  ok(await stopStep(4, id, "drop-1", "arrived")); ok(await pod(4, id, "drop-1"));
  const refused = no(await office("PATCH", `/jobs/${id}/assignment`, { driver_id: 105 }), 400, /why the driver/);
  same(refused.code, "HANDOVER_REASON_NEEDED");
  no(await office("PUT", `/jobs/${id}`, { driver_id: 105 }), 409, /Quick Dispatch/);
  ok(await office("PATCH", `/jobs/${id}/assignment`, { driver_id: 105, change_reason: "Driver is ill", meeting_place: "Keele services M6" }));
  const saved = await trip(id);
  same([saved.dispatch_status, saved.driver_job_status, saved.primary_drop_status, saved.driver_id], ["active", "in_transit", "completed", 105]);
  const next = await panel(5, id);
  same(next.handover.meetingPlace, "Keele services M6");
  assert.ok(!JSON.stringify(ok(await driver(5, "GET", "/panel"))).includes("is ill"), "the new driver is not told why");
  no(await driver(5, "POST", `/jobs/${id}/take-over`, {}), 409, /Start your shift/);
  await driver(5, "POST", "/shift/start", {});
  same((await row(id)).handoverWaiting, true);
  ok(await driver(5, "POST", `/jobs/${id}/take-over`, {}));
  same([(await panel(5, id)).handover, (await row(id)).handoverWaiting], [null, false]);
  const stop = (await row(id)).stops[0].id;
  ok(await stopStep(5, id, stop, "arrived")); ok(await pod(5, id, stop));
  const job = await row(id);
  same(job.status, "completed");
  assert.ok(job.driverStatusTimeline.some(entry => /Driver changed: Driver 4 → Driver 5/.test(entry.label) && /is ill/.test(entry.reason) && /Keele/.test(entry.reason)));
  assert.ok(job.driverStatusTimeline.some(entry => entry.label === "Trip taken over"));
});

test("goods are added to a job on the road, for another client", async () => {
  const id = await book(6, -200, { stops: [{ stop_type: "return", address: A }] });
  await onTheRoad(6, id);
  no(await office("POST", `/jobs/${id}/goods`, { description: "Paper", load_at: "pickup", unload_at: "drop-1" }), 409, /already left Collection/);
  no(await office("POST", `/jobs/${id}/goods`, { description: "Paper", load_at: { address: "Leeds" }, unload_at: "drop-1" }), 400, /postcode/);
  ok(await office("POST", `/jobs/${id}/goods`, { description: "Paper", pallets: 5, client_name: "Beta Paper", price_gbp: 150, load_at: "drop-1", unload_at: { address: C } }));
  const job = await row(id);
  same([job.freightValue, job.status, job.driverJobStatus], [750, "active", "in_transit"]);
  same(job.stops.map(stop => [stop.label, stop.address]), [["Drop 2", C], ["Return point", A]]);
  same(job.goods.map(line => [line.description, line.priceValue, line.client]), [["Tiles", 600, "Acme Ltd"], ["Paper", 150, "Beta Paper"]]);
  assert.ok(job.stops.every(stop => stop.plannedArrivalRaw));
  const [messages] = await db.query("SELECT body FROM driver_messages WHERE trip_id=?", [id]);
  assert.ok(messages.some(message => /Goods added/.test(message.body)) && !messages.some(message => /Beta|150|£/.test(message.body)));

  // The new goods are refused: the office decides, the driver keeps going.
  ok(await stopStep(6, id, "drop-1", "arrived")); ok(await pod(6, id, "drop-1"));
  no(await office("POST", `/jobs/${id}/goods`, { description: "More", load_at: { address: E, after: "pickup" }, unload_at: { address: D, after: "load" } }), 400, /after Drop 1/);
  ok(await office("POST", `/jobs/${id}/goods`, { description: "Glass", load_at: { address: E }, unload_at: { address: D, after: "load" } }));
  const stops = (await row(id)).stops;
  same(stops.map(stop => stop.label), ["Drop 2", "Pickup 3", "Drop 4", "Return point"]);
  ok(await stopStep(6, id, stops[0].id, "arrived")); ok(await refuse(6, id, stops[0].id));
  let paper = (await row(id)).goods.find(line => line.description === "Paper");
  same(paper.state, "refused");
  ok(await office("POST", `/jobs/${id}/goods/${paper.id}/decision`, { decision: "yard" }));
  same((await row(id)).goods.find(line => line.id === paper.id).state, "to_yard");
  ok(await office("POST", `/jobs/${id}/goods/${paper.id}/decision`, { decision: "redeliver", unload_at: String(stops[2].id) }));
  paper = (await row(id)).goods.find(line => line.id === paper.id);
  same([paper.state, paper.unloadLabel, paper.refusedLabel], ["on_board", "Drop 4", "Drop 2"]);
});

test("a refused drop keeps its name, and goods loaded there anyway stay on the truck", async () => {
  const id = await book(13, -300, { stops: [{ stop_type: "delivery", address: C }, { stop_type: "delivery", address: D }], goods: [
    { description: "Tiles", unload_point: "stop-0", price_gbp: 100 }, { description: "Paper", load_point: "stop-0", unload_point: "stop-1", price_gbp: 50 },
    { description: "Steel", unload_point: "drop-1", price_gbp: 70 }, { description: "Glass", load_point: "drop-1", unload_point: "stop-1", price_gbp: 30 }] });
  await onTheRoad(13, id);
  const [c, d] = (await row(id)).stops.map(stop => stop.id);
  const goods = async name => (await row(id)).goods.find(line => line.description === name);
  ok(await stopStep(13, id, "drop-1", "arrived")); ok(await refuse(13, id, "drop-1"));
  same([(await goods("Steel")).state, (await goods("Glass")).state], ["refused", "not_collected"]);
  ok(await office("POST", `/jobs/${id}/goods/${(await goods("Glass")).id}/decision`, { decision: "loaded" }));
  same((await goods("Glass")).state, "on_board");
  ok(await stopStep(13, id, c, "arrived"));
  ok(await driver(13, "POST", `/jobs/${id}/drops/${c}/failed`, { reason: "Refused", goodsLoaded: true }));
  same([(await goods("Tiles")).state, (await goods("Paper")).state], ["refused", "on_board"]);
  ok(await office("POST", `/jobs/${id}/goods/${(await goods("Tiles")).id}/decision`, { decision: "redeliver", unload_at: String(d) }));
  ok(await office("POST", `/jobs/${id}/goods/${(await goods("Steel")).id}/decision`, { decision: "redeliver", unload_at: String(d) }));
  same((await row(id)).punctuality.points.map(point => point.label), ["Collection", "Drop 1", "Drop 2", "Drop 3"]);
  ok(await stopStep(13, id, d, "arrived")); ok(await pod(13, id, d));
  same([(await goods("Tiles")).state, (await goods("Paper")).state, (await row(id)).status], ["delivered", "delivered", "completed"]);
});

test("goods refused on a finished job are booked again on a new one, and not billed on the first", async () => {
  const id = await book(7, -300, { stops: [{ stop_type: "delivery", address: C }], goods: [
    { description: "Tiles", unload_point: "drop-1", price_gbp: 400 }, { description: "Steel", unload_point: "stop-0", price_gbp: 200 }] });
  await onTheRoad(7, id);
  ok(await stopStep(7, id, "drop-1", "arrived")); ok(await pod(7, id, "drop-1"));
  const stop = (await row(id)).stops[0].id;
  ok(await stopStep(7, id, stop, "arrived")); ok(await refuse(7, id, stop));
  const steel = (await row(id)).goods[1];
  same(steel.state, "refused");
  const part = ok(await office("GET", "/admin/billing/form-data")).trips.find(item => item.id === id);
  same([Number(part.freightAmountGbp), part.notDelivered], [400, "Steel"]);
  await book(null, 3000, { redelivery_of_goods_id: steel.id });
  same((await row(id)).goods[1].state, "rebooked");
});

test("status rules: no future times, no going back, reopening never double-books", async () => {
  const id = await book(8, 60);
  no(await office("PATCH", `/jobs/${id}/status`, { status: "active", actual_departure: inMins(60) }), 400, /in the future/);
  ok(await office("PATCH", `/jobs/${id}/status`, { status: "active", actual_departure: inMins(-1) }));
  no(await office("PATCH", `/jobs/${id}/status`, { status: "planned" }), 409, /already on the road/);
  const other = await book(12, 60);
  ok(await office("PATCH", `/jobs/${other}/status`, { status: "cancelled", reason: "Customer cancelled" }));
  no(await office("PATCH", `/jobs/${other}/status`, { status: "loading" }), 409, /back to Planned first/);
  no(await office("POST", `/jobs/${other}/stops`, { address: C }), 409, /cancelled/);
  await book(12, 90);
  const again = ok(await office("PATCH", `/jobs/${other}/status`, { status: "planned" }));
  assert.match(again.message, /Assign again: driver/);
  same([(await trip(other)).driver_id, (await trip(other)).vehicle_id], [null, null]);
});

test("a completed job is locked, keeps its cost with the drive home, and a round trip can be completed", async () => {
  const id = await book(9, -400, { priority_level: "critical", stops: [{ stop_type: "return", address: A }], estimated_distance_km: 160.9, estimated_eta_mins: 150, estimated_legs: [{ mins: 75, km: 80.45 }, { mins: 75, km: 80.45 }] });
  ok(await office("PUT", `/jobs/${id}`, { reference: "PO-9" }));
  same((await trip(id)).priority_level, "critical");
  ok(await office("PATCH", `/jobs/${id}/status`, { status: "active", actual_departure: inMins(-330) }));
  await db.query("UPDATE trips SET pod_status='uploaded' WHERE id=?", [id]);
  // 50 miles in 55 minutes is possible; 100 miles would not be.
  ok(await office("PATCH", `/jobs/${id}/status`, { status: "completed", actual_arrival: inMins(-275) }));
  await db.query("UPDATE trips SET pickup_arrived_at=?, primary_drop_arrived_at=?, primary_drop_completed_at=?, primary_drop_status='completed' WHERE id=?", [inMins(-400), inMins(-275), inMins(-215), id]);
  const { economics } = await row(id);
  same([economics.durationSource, economics.totalMins], ["actual", 185 + 75], "the drive home is counted");
  no(await office("PUT", `/jobs/${id}`, { drop_address: C }), 409, /locked/);
  no(await office("PATCH", `/jobs/${id}/assignment`, { freight_amount: 1 }), 409, /locked/);
  ok(await office("PUT", `/jobs/${id}`, { reference: "PO-10" }));
  same((await trip(id)).reference, "PO-10");
});

test("driver's arrival time and fuel reach the office", async () => {
  const id = await book(10, -120, { stops: [{ stop_type: "delivery", address: C }] });
  await onTheRoad(10, id);
  const drop1 = async () => (await row(id)).punctuality.points[1].state;
  same(await drop1(), "pending");
  await db.query("UPDATE trips SET eta=?, eta_updated_at=? WHERE id=?", [inMins(240), inMins(0), id]);
  same(await drop1(), "overdue");
  ok(await stopStep(10, id, "drop-1", "arrived")); ok(await pod(10, id, "drop-1"));
  await db.query("UPDATE trips SET eta=?, eta_updated_at=? WHERE id=?", [inMins(-30), inMins(-60), id]);
  const truck = ok(await office("GET", "/admin/tracking")).trucks.find(item => item.tripId === id);
  same([truck.etaRisk, truck.etaLabel], [false, "Drop 2"]);
  ok(await driver(10, "POST", "/expenses", { tripId: id, expenseType: "fuel", fuelLitres: 50 }));
  const [[fuel]] = await db.query("SELECT amount_gbp FROM driver_expenses WHERE driver_id=110 AND expense_type='fuel'");
  same(Number(fuel.amount_gbp), 70);
});

test("a driver cannot move a job onto another one of theirs", async () => {
  const first = await book(11, 1500), second = await book(11, 3000);
  const to = inMins(3000);
  await db.query("UPDATE trips SET driver_job_status='failed_delivery', dispatch_status='blocked' WHERE id=?", [first]);
  no(await driver(11, "POST", `/jobs/${first}/reschedule`, { newDate: to, reason: "Customer asked" }), 409, /already on job/);
  assert.ok(second);
});

test("a stop where goods are unloaded and loaded takes both times, also when the loading is added later", async () => {
  const gap = (from, to) => Math.round((Date.parse(`${String(to).replace(" ", "T").slice(0, 16)}Z`) - Date.parse(`${String(from).replace(" ", "T").slice(0, 16)}Z`)) / 60000);
  const id = ok(await office("POST", "/jobs", {
    client_name: "Dwell Client", pickup_address: A, drop_address: B, planned_departure: inMins(5000), loading_done_time: inMins(5030), loading_duration_mins: 30, unloading_duration_mins: 45,
    freight_amount: 600, stops: [{ stop_type: "delivery", address: C }, { stop_type: "delivery", address: D }],
    goods: [
      { description: "Tiles", pallets: 10, load_point: "pickup", unload_point: "drop-1" }, { description: "Paper", pallets: 5, load_point: "drop-1", unload_point: "stop-0" },
      { description: "Glass", pallets: 5, load_point: "pickup", unload_point: "stop-1" }]
  }), 201).job.id;
  const stay = async () => {
    const job = await trip(id), [stops] = await db.query("SELECT * FROM job_stops WHERE trip_id=? ORDER BY stop_order", [id]);
    return [gap(job.calculated_arrival, job.calculated_unload_end), ...stops.map(stop => gap(stop.planned_arrival, stop.planned_departure))];
  };
  same(await stay(), [75, 45, 45]);
  const job = ok(await office("GET", `/jobs/${id}`));
  same([job.timing.loadingDurationMins, job.timing.unloadingDurationMins], [30, 45], "the typed minutes stay as typed");
  const [first, last] = job.stops.map(stop => String(stop.id));
  const before = (await trip(id)).total_job_duration_mins;
  ok(await office("POST", `/jobs/${id}/goods`, { description: "Steel", pallets: 2, load_at: first, unload_at: last, price_gbp: 50 }));
  same(await stay(), [75, 75, 45]);
  same((await trip(id)).total_job_duration_mins - before, 30, "the last stop moves back with it");
});

test("Copy last job finds the client's newest job that was not cancelled", async () => {
  const older = await book(0, 4000, { client_name: "Copy Client" }), newer = await book(0, 4100, { client_name: "Copy Client" });
  same(ok(await office("GET", "/jobs/last-of-client?client_name=Copy%20Client")).id, newer);
  await db.query("UPDATE trips SET dispatch_status='cancelled' WHERE id=?", [newer]);
  same(ok(await office("GET", "/jobs/last-of-client?client_name=Copy%20Client")).id, older);
  same(ok(await office("GET", "/jobs/last-of-client?client_name=Nobody")).id, null);
  no(await office("GET", "/jobs/last-of-client"), 400, /client/);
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
