// Vehicles page, end to end through the API: legal records, dates, statuses, who may see and change what.
// Runs ONLY against a database whose name ends in "_test" (npm test makes one). Postcodes and roads are made up here.
require("dotenv").config();
const assert = require("assert");
if (!/_test$/i.test(process.env.DB_NAME || "")) {
  console.error("Refusing to run: set DB_NAME to a database ending in _test.");
  process.exit(1);
}
const db = require("../db/connection");
const { httpServer } = require("../server");

let base, admin, planner;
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
const tests = [];
const test = (name, run) => tests.push([name, run]);
const at = days => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
let plates = 0;
async function truck(extra = {}) {
  plates += 1;
  return ok(await office("POST", "/vehicles", { registration_number: `VT${plates}X`, truck_type: "Tipper", mot_expiry: at(200), insurance_expiry: at(200), road_tax_expiry: at(200), ...extra }), 201).id;
}
const saved = async (id, table = "vehicles") => (await db.query(`SELECT * FROM ${table} WHERE id=?`, [id]))[0][0];
const log = (id, body, user = admin) => call(user, "POST", `/vehicles/${id}/maintenance`, { service_date: at(-1), ...body });
const listed = async (id, kind = "vehicles") => ok(await office("GET", "/vehicles"))[kind].find(item => item.id === id);
const page = async (id, user = admin) => ok(await call(user, "GET", `/vehicles/${id}`));

test("a failed inspection always takes the truck off the road, also as the second one that day", async () => {
  const id = await truck();
  const inspect = body => office("POST", `/vehicles/${id}/inspections`, { inspection_date: at(-1), inspection_type: "Routine", inspector_name: "Bob", ...body });
  ok(await inspect({ result: "pass", notes: "All good" }), 201);
  ok(await inspect({ result: "fail", notes: "Brake pipe leaking", inspector_name: "Eve" }), 201);
  same((await saved(id)).status, "maintenance");
  const { inspections, defects } = await page(id);
  same([inspections.length, inspections[0].result, defects.length], [1, "fail", 1]);
  assert.match(inspections[0].notes, /Brake pipe leaking.*Earlier that day: pass by Bob. All good/);
  same((await inspect({ result: "pass" })).status, 409, "a pass does not cover the fail");
  same((await inspect({ result: "pass", inspection_date: at(-2), next_due: at(-9) })).status, 400, "next before this one");
});

test("legal records are removed by an admin with a reason, and an old one never replaces a newer date", async () => {
  const id = await truck();
  ok(await log(id, { service_type: "Insurance", service_date: at(-400), next_due_date: at(-35) }), 201);
  same(String((await saved(id)).insurance_expiry).slice(0, 10), at(200), "older record");
  ok(await log(id, { service_type: "Insurance", next_due_date: at(300) }), 201);
  same(String((await saved(id)).insurance_expiry).slice(0, 10), at(300), "renewal");
  const record = (await page(id)).maintenance.find(item => item.serviceDate === (new Date(at(-1))).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" }));
  const remove = (user, body) => call(user, "DELETE", `/vehicles/${id}/maintenance/${record.id}`, body);
  same((await remove(planner, { reason: "not needed" })).status, 403);
  same((await remove(admin, {})).status, 400);
  ok(await remove(admin, { reason: "entered by mistake" }));
  same(String((await saved(id)).insurance_expiry).slice(0, 10), at(-35), "back to the record before");
  const [[entry]] = await db.query("SELECT * FROM activity_logs WHERE entity_type='maintenance_record' ORDER BY id DESC LIMIT 1");
  assert.match(JSON.stringify(entry), /entered by mistake.*Insurance/);
  const other = await truck();
  for (const [method, path, body] of [["PATCH", `/vehicles/${other}/inline`, { insuranceExpiry: "" }], ["PUT", `/vehicles/${other}`, { insurance_expiry: "" }]]) {
    same((await call(planner, method, path, body)).status, 403, path);
  }
  ok(await office("PUT", `/vehicles/${other}`, { insurance_expiry: "" }));
  same((await saved(other)).insurance_expiry, null);
});

test("only a service moves the service date, and two repairs fit on one day", async () => {
  const id = await truck({ next_service_due: at(60) });
  const due = async () => String((await saved(id)).next_service_due).slice(0, 10);
  for (const type of ["Tacho Calibration", "Tyres", "Repair"]) ok(await log(id, { service_type: type, next_due_date: at(20) }), 201);
  same(await due(), at(60));
  ok(await log(id, { service_type: "Repair", cost_gbp: 40 }), 201);
  same((await page(id)).maintenance.map(item => item.serviceType).sort(), ["Repair", "Repair (2)", "Tacho Calibration", "Tyres"]);
  ok(await log(id, { service_type: "Full Service", next_due_date: at(150) }), 201);
  same(await due(), at(150));
  ok(await log(id, { service_type: "Full Service", service_date: at(-90), next_due_date: at(5) }), 201);
  same(await due(), at(150), "older service typed later");
  same((await log(id, { service_type: "Safety inspection" })).status, 409, "belongs in Compliance");
});

test("trailers show what dispatch refuses, trucks show the next safety inspection", async () => {
  const id = ok(await office("POST", "/vehicles/trolleys", { registration_number: "VTR1", trailer_type: "Box", pallet_spaces: 26 }), 201).id;
  await db.query("UPDATE trailers SET mot_expiry=?, next_inspection_due=? WHERE id=?", [at(-3), at(30), id]);
  const trailer = await listed(id, "trailers");
  same([trailer.dispatchBlockers, trailer.motDaysLeft], [["Annual test (MOT) expired"], -3]);
  assert.match(trailer.inspectionDue, /^Week of /);
  const one = await truck();
  const before = await listed(one);
  same([before.inspectionDue, before.complianceReasons.includes("Safety inspection not recorded")], ["—", true]);
  await db.query("INSERT INTO maintenance_jobs (job_number, vehicle_id, service_type, status, service_date, due_date) VALUES ('VT-1',?,'Safety inspection','completed',?,?)", [one, at(-7), at(-7)]);
  const after = await listed(one);
  assert.match(after.inspectionDue, /^Week of /);
  same((await page(one)).safetyInspection.inspectionDueRaw, after.inspectionDueRaw);
});

test("an edit form left open does not put back what changed meanwhile", async () => {
  const id = await truck({ current_location: "Yard", fuel_type: "Electric" });
  same((await saved(id)).current_location, "Yard", "typed on a new vehicle");
  await db.query("UPDATE vehicles SET status='in_transit', current_location='Near Stafford', odometer_reading=5000 WHERE id=?", [id]);
  ok(await office("PUT", `/vehicles/${id}`, { colour: "Red" }));
  const now = await saved(id);
  same([now.status, now.current_location, Number(now.odometer_reading), now.colour, now.fuel_type, String(now.mot_expiry).slice(0, 10)], ["in_transit", "Near Stafford", 5000, "Red", "electric", at(200)]);
});

test("planned, in transit and in use come from the job", async () => {
  const id = await truck(), trailer = 1;
  const set = status => office("PATCH", `/vehicles/${id}/status`, { status });
  const setTrailer = status => office("PATCH", `/vehicles/trolleys/${trailer}`, { status });
  for (const status of ["planned", "in_transit"]) same((await set(status)).status, 409, status);
  same((await office("POST", "/vehicles", { registration_number: "VT99Y", truck_type: "Tipper", status: "in_transit" })).status, 400);
  same((await office("POST", "/vehicles/trolleys", { registration_number: "VTR9", trailer_type: "Box", status: "in_use" })).status, 400);
  await db.query("UPDATE trips SET vehicle_id=?, trailer_id=?, dispatch_status='active' WHERE id=2", [id, trailer]);
  await db.query("UPDATE vehicles SET status='in_transit' WHERE id=?", [id]);
  await db.query("UPDATE trailers SET status='in_use' WHERE id=?", [trailer]);
  for (const status of ["planned", "available", "maintenance"]) {
    same((await set(status)).status, 409, status);
    same((await setTrailer(status)).status, 409, `trailer ${status}`);
  }
  await db.query("UPDATE vehicles SET status='maintenance' WHERE id=?", [id]);
  ok(await set("in_transit"));
});

test("a renewed MOT leaves no expired copy behind, amounts and deleted jobs stay out", async () => {
  const id = await truck({ mot_expiry: at(5), fitness_expiry: at(5) });
  same((await page(id)).fitness.raw, "", "copy of the MOT date");
  await db.query("INSERT INTO maintenance_records (vehicle_id, service_date, service_type, next_due_date) VALUES (?,?,'MOT',?),(?,?,'MOT',?)", [id, at(-360), at(5), id, at(-1), at(364)]);
  await db.query("UPDATE vehicles SET mot_expiry=? WHERE id=?", [at(364), id]);
  assert.ok(!(await listed(id)).complianceReasons.some(reason => /fitness/i.test(reason)));
  ok(await office("PATCH", `/vehicles/${id}/inline`, { fitnessExpiry: at(90) }));
  same((await page(id)).fitness.raw, at(90), "a real certificate still shows");
  ok(await log(id, { service_type: "Repair", cost_gbp: 77 }), 201);
  await db.query("UPDATE trips SET vehicle_id=?, freight_amount_gbp=555 WHERE id IN (1,4)", [id]);
  await db.query("UPDATE trips SET deleted_at=NOW() WHERE id=4");
  const seen = await page(id, planner), full = await page(id);
  same([seen.trips.length, seen.showMoney, /555|77\.00/.test(JSON.stringify(seen))], [1, false, false]);
  same([full.trips[0].freight, full.maintenance.some(item => item.costGbp === "£77.00")], ["£555.00", true]);
});

test("impossible values are refused", async () => {
  const id = await truck();
  const field = { nextServiceDue: "next_service_due", permitExpiry: "permit_expiry" };
  for (const key of Object.keys(field)) for (const value of ["0002-05-01", "9999-01-01", "2026-02-31"]) {
    same((await office("PATCH", `/vehicles/${id}/inline`, { [key]: value })).status, 400, `${key} ${value}`);
    same((await office("PUT", `/vehicles/${id}`, { [field[key]]: value })).status, 400, `PUT ${key} ${value}`);
    same((await office("POST", "/vehicles", { registration_number: "VT98Y", truck_type: "Tipper", [field[key]]: value })).status, 400, `POST ${key} ${value}`);
  }
  for (const body of [{ service_date: at(9) }, { cost_gbp: -5 }, { mileage: -1 }, { next_due_date: at(-9) }]) same((await log(id, { service_type: "Repair", ...body })).status, 400, JSON.stringify(body));
  same((await office("POST", "/vehicles", { registration_number: "VT97Y", truck_type: "Tipper", year_of_manufacture: 2090 })).status, 400);
  for (const [path, body] of [["maintenance", { service_date: at(-1), service_type: "Repair" }], ["defects", { defect_type: "Tyre" }], ["documents", { document_type: "Other", expiry_date: at(9) }]]) {
    same((await office("POST", `/vehicles/99999/${path}`, body)).status, 404, path);
  }
  same((await office("PUT", `/vehicles/${id}/documents/99999`, { document_type: "Other", expiry_date: at(9) })).status, 404);
});

test("every truck gets its own fleet code, and a truck without make is not called after its type twice", async () => {
  const make = registration_number => office("POST", "/vehicles", { registration_number, truck_type: "Tipper" });
  const a = ok(await make("AB12ZZZ"), 201).id, b = ok(await make("CB12ZZZ"), 201).id;
  same([(await saved(a)).fleet_code, (await saved(b)).fleet_code], ["TRK-B12ZZZ", "TRK-B12ZZZ-2"]);
  same((await office("PATCH", `/vehicles/${b}/inline`, { fleetCode: "TRK-B12ZZZ" })).status, 409);
  same((await office("PUT", `/vehicles/${b}`, { fleet_code: "TRK-B12ZZZ" })).status, 409);
  const shown = await listed(a);
  same([shown.make, shown.model, shown.modelName], ["—", "—", "Tipper"]);
});

(async () => {
  await new Promise(resolve => (httpServer.listening ? resolve() : httpServer.listen(0, resolve)));
  base = `http://127.0.0.1:${httpServer.address().port}/api`;
  admin = await login("admin@test.local");
  const [[{ password }]] = await db.query("SELECT password FROM users WHERE id=1");
  await db.query("INSERT INTO users (name,email,password,role,approval_status,workspace_role,access_modules) VALUES (?,?,?,?,?,?,?)", ["Planner", "planner@test.local", password, "employee", "active", "planner", JSON.stringify(["vehicles", "jobs"])]);
  planner = await login("planner@test.local");
  let failed = 0;
  for (const [name, run] of tests) {
    try { await run(); console.log(`ok  ${name}`); }
    catch (error) { failed += 1; console.error(`FAIL ${name}\n${error.stack}`); }
  }
  process.exit(failed ? 1 : 0);
})().catch(error => { console.error(error); process.exit(1); });
