// Checks, through the API, that a truck that is not safe or legal cannot be put on the road by a shortcut.
// Runs ONLY against a database whose name ends in "_test". Seed it and start the server on it once first:
//   DB_NAME=AstraFleet_test node scripts/seedTestScenario.js
//   DB_NAME=AstraFleet_test node scripts/safetyRulesTest.js
require("dotenv").config();
const assert = require("assert");
const bcrypt = require("bcrypt");

if (!/_test$/i.test(process.env.DB_NAME || "")) {
  console.error("Refusing to run: set DB_NAME to a database ending in _test.");
  process.exit(1);
}
const db = require("../db/connection");
const { httpServer } = require("../server");
const { ensureComplianceSchema } = require("../utils/complianceSchema");

const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const ITEMS = "registration cab_controls mirrors_glass lights steering brakes wheels_tyres suspension axles chassis coupling fuel_exhaust speed_limiter tachograph safety_equipment".split(" ");
const REPAIR = { repair_notes: "Pads and discs replaced", repaired_by: "Mike Mechanic" };
const { ukDateKey } = require("../utils/maintenanceDates");
const day = (n) => ukDateKey(new Date(Date.now() + n * 864e5));

let base;
async function call(user, method, path, body) {
  const response = await fetch(base + path, {
    method,
    headers: { "content-type": "application/json", ...(user ? { "x-session-user-id": String(user.id), "x-session-token": user.sessionToken } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}
const login = async (email) => (await call(null, "POST", "/auth/login", { email, password: "Test@12345" })).body;
const expect = (label, response, status) => {
  assert.equal(response.status, status, `${label}: expected ${status}, got ${response.status} ${JSON.stringify(response.body)}`);
  console.log(`ok  ${label}`);
  return response.body;
};

let jobDay = 20;
const job = (extra) => {
  jobDay += 2;
  return {
    client_name: "Tesco Distribution", pickup_address: "Trafford Park, M17 1PG", drop_address: "Hams Hall, B46 1AL",
    planned_departure: `${day(jobDay)}T08:00`, loading_done_time: `${day(jobDay)}T09:00`,
    calculated_arrival: `${day(jobDay)}T12:00`, calculated_unload_end: `${day(jobDay)}T13:00`, freight_amount: 500, ...extra
  };
};
const statusOf = async (id, table = "vehicles") => (await db.query(`SELECT status, vor_marked_at FROM ${table} WHERE id=?`, [id]))[0][0];
const inspection = (kind, extra = {}, items = {}) => ({
  asset_id: "vehicle:1", inspection_kind: kind, inspection_date: day(0), operator_name: "Astra", provider_name: "Garage",
  inspector_name: "Ian Inspector", inspector_signature: "Ian I", odometer_km: 100000, brake_method: "laden_roller",
  brake_result: "pass", brake_reference: "BR1", roadworthy_declared: true, inspection_document: PNG, brake_document: PNG,
  items: ITEMS.map((key) => ({ key, status: "pass", ...(items[key] || {}) })), ...extra
});

async function run() {
  await ensureComplianceSchema();
  await new Promise((resolve) => httpServer.listen(0, resolve));
  base = `http://127.0.0.1:${httpServer.address().port}/api`;
  await db.query("DELETE FROM users WHERE email IN ('planner@test.local','quinn@test.local')");
  // A second manager: an inspection is approved by someone other than the person who submitted it.
  await db.query(
    `INSERT INTO users (name, email, password, role, approval_status) VALUES ('Quinn Manager','quinn@test.local',?,'admin','active')`,
    [await bcrypt.hash("Test@12345", 10)]
  );
  await db.query(
    `INSERT INTO users (name, email, password, role, approval_status, access_modules)
     VALUES ('Pat Planner','planner@test.local',?,'employee','active','["jobs","trips","vehicles","maintenance","drivers"]')`,
    [await bcrypt.hash("Test@12345", 10)]
  );
  const admin = await login("admin@test.local");
  const planner = await login("planner@test.local");
  const quinn = await login("quinn@test.local");
  await call(admin, "GET", "/maintenance/compliance");
  await call(admin, "GET", "/maintenance");

  // Only an admin overrides a compliance block (truck 4: safety inspection overdue).
  const reason = { compliance_override_reason: "checked in person" };
  const refused = expect("planner cannot override", await call(planner, "POST", "/jobs", job({ vehicle_id: 4, ...reason })), 409);
  assert.equal(refused.code, "COMPLIANCE_ADMIN_REQUIRED");
  expect("admin is asked for a reason", await call(admin, "POST", "/jobs", job({ vehicle_id: 4 })), 409);
  const approved = expect("admin can override", await call(admin, "POST", "/jobs", job({ vehicle_id: 4, ...reason })), 201);
  expect("admin cannot override an expired MOT", await call(admin, "POST", "/jobs", job({ vehicle_id: 2, ...reason })), 409);
  const clean = expect("planner books a legal truck", await call(planner, "POST", "/jobs", job({ vehicle_id: 1, trailer_id: 1, ...reason })), 201);
  const [[saved]] = await db.query("SELECT compliance_override_reason AS reason FROM trips WHERE id=?", [clean.job.id]);
  assert.equal(saved.reason, null, "a planner's reason must not be stored as an approval");
  const { checkJobStartable } = require("../utils/dispatchCompliance");
  assert.equal(await checkJobStartable(db, { headers: {}, body: {} }, approved.job.id, { allowOverride: false }), null, "a driver can start a job the admin approved");

  // Blocking needs a reason, on both routes.
  expect("job cannot be blocked without a reason", await call(admin, "PATCH", `/jobs/${approved.job.id}/status`, { status: "blocked" }), 400);
  expect("trip cannot be blocked without a reason", await call(admin, "PATCH", `/admin/trips/${approved.job.id}/status`, { status: "blocked" }), 400);

  // Drivers saved at the same moment get different codes; a real duplicate is still refused.
  const addDriver = (name, extra = {}) => call(admin, "POST", "/drivers", { full_name: name, ...extra });
  const together = await Promise.all([1, 2, 3, 4].map(n => addDriver(`Together ${n}`)));
  together.forEach((response, index) => expect(`driver ${index + 1} of 4 saved together`, response, 201));
  const [codes] = await db.query("SELECT DISTINCT employee_code FROM drivers WHERE id IN (?)", [together.map(response => response.body.id)]);
  assert.equal(codes.length, 4, "each driver has their own code");
  // More saves at once than the server has database connections (10): it must not freeze.
  const crowd = await Promise.race([
    Promise.all(Array.from({ length: 15 }, (_, n) => addDriver(`Crowd ${n + 1}`))),
    new Promise((_, reject) => setTimeout(() => reject(new Error("server froze when 15 drivers were saved at once")), 20000).unref())
  ]);
  assert.ok(crowd.every(response => response.status === 201), "15 drivers saved together are all saved");
  expect("a used employee code is refused", await addDriver("Same Code", { employee_code: codes[0].employee_code }), 409);

  // Maintenance shows the expiry typed on the truck, the one dispatch blocks on.
  const portal = expect("maintenance page", await call(admin, "GET", "/maintenance"), 200);
  const expiredTruck = portal.vehicleProfiles.find(profile => profile.assetType !== "trailer" && Number(profile.vehicleId) === 2);
  assert.ok(expiredTruck.items.find(item => item.type === "MOT").daysLeft < 0, "the expired MOT is shown as expired");

  // Never-inspected truck.
  await db.query("DELETE FROM vehicles WHERE registration_number='NW26XYZ'");
  const fresh = expect("add a truck", await call(admin, "POST", "/vehicles", {
    registration_number: "NW26XYZ", truck_type: "Rigid HGV", mot_expiry: day(200), insurance_expiry: day(200), road_tax_expiry: day(200)
  }), 201);
  const missing = expect("truck with no safety inspection is blocked", await call(admin, "POST", "/jobs", job({ vehicle_id: fresh.id })), 409);
  assert.match(missing.message, /Safety inspection not recorded/);
  const [assigned] = await db.query("INSERT INTO trips (trip_code, vehicle_id, driver_id, dispatch_status, client_name, planned_departure) VALUES (?,?,1,'planned','X',NOW())", [`OLD-${Date.now() % 1e6}`, fresh.id]);
  assert.equal(await checkJobStartable(db, { headers: {}, body: {} }, assigned.insertId, { allowOverride: false }), null, "a job assigned before the rule still starts");
  await db.query("DELETE FROM trips WHERE id=?", [assigned.insertId]);

  // Legal dates typed by hand.
  expect("planner cannot extend an expired MOT", await call(planner, "PATCH", "/vehicles/2/inline", { motExpiry: day(300) }), 403);
  expect("planner cannot extend road tax by logging a service", await call(planner, "POST", "/vehicles/2/maintenance", { service_date: day(0), service_type: "Road Tax", next_due_date: day(300) }), 403);
  expect("planner can edit other fields", await call(planner, "PATCH", "/vehicles/2/inline", { colour: "Red" }), 200);
  expect("admin cannot type a later MOT date without the certificate", await call(admin, "PATCH", "/vehicles/3/inline", { motExpiry: day(150) }), 403);
  expect("admin cannot log a later MOT date as a service", await call(admin, "POST", "/vehicles/3/maintenance", { service_date: day(0), service_type: "MOT", next_due_date: day(300) }), 403);
  expect("admin can bring an MOT date earlier", await call(admin, "PATCH", "/vehicles/3/inline", { motExpiry: day(100) }), 200);
  expect("admin can correct a road tax date", await call(admin, "PATCH", "/vehicles/3/inline", { roadTaxExpiry: day(150) }), 200);
  const motCert = { asset_type: "vehicle", asset_id: 3, test_date: day(-1), result: "pass", certificate_number: "MOT-1", tester_name: "Tom", provider_name: "Test Centre", document: "data:application/pdf;base64,JVBERi0xLjQK" };
  expect("MOT certificate 10 years ahead is refused", await call(admin, "POST", "/maintenance/compliance/mot-tests", { ...motCert, expiry_date: day(3650) }), 400);
  expect("MOT result with its certificate sets the date", await call(admin, "POST", "/maintenance/compliance/mot-tests", { ...motCert, expiry_date: day(360) }), 201);
  assert.equal(String((await db.query("SELECT mot_expiry FROM vehicles WHERE id=3"))[0][0].mot_expiry).slice(0, 10), day(360));

  // Defects need a repair record.
  const defect = expect("report a critical defect", await call(planner, "POST", "/vehicles/1/defects", { defect_type: "Brakes", severity: "critical" }), 201);
  expect("one-click resolve is refused", await call(planner, "PATCH", `/vehicles/1/defects/${defect.id}`, { status: "resolved" }), 400);
  expect("one-click fixed is refused", await call(planner, "PATCH", `/maintenance/defects/${defect.id}/workflow`, { workflow_status: "fixed" }), 400);
  const repairJob = expect("create the repair job", await call(planner, "POST", `/maintenance/defects/${defect.id}/job`, {}), 201);
  expect("truck in the workshop is not free by hand", await call(planner, "PATCH", "/vehicles/1/status", { status: "available" }), 409);
  expect("repair job needs repair details", await call(planner, "PATCH", `/maintenance/jobs/${repairJob.id}/complete`, {}), 400);
  expect("repair dated before the defect is refused", await call(planner, "PATCH", `/maintenance/jobs/${repairJob.id}/complete`, { service_date: day(-3), completion_notes: REPAIR.repair_notes, repaired_by: REPAIR.repaired_by }), 400);
  expect("repair job completes with details", await call(planner, "PATCH", `/maintenance/jobs/${repairJob.id}/complete`, { completion_notes: REPAIR.repair_notes, repaired_by: REPAIR.repaired_by }), 200);
  expect("editing the repair to before the defect is refused", await call(planner, "PUT", `/maintenance/jobs/${repairJob.id}`, { asset_type: "vehicle", vehicle_id: 1, service_type: "Repair", status: "completed", service_date: day(-3) }), 400);
  const [[closed]] = await db.query("SELECT status, repaired_by, verified_by FROM defect_reports WHERE id=?", [defect.id]);
  assert.deepEqual({ ...closed }, { status: "resolved", repaired_by: "Mike Mechanic", verified_by: "Pat Planner" });
  assert.notEqual((await statusOf(1)).status, "maintenance", "a repaired truck returns to the road");

  // Failed inspection on the Vehicles page.
  const log = { inspection_date: day(0), inspection_type: "Routine", result: "fail", inspector_name: "Ian", notes: "Brakes worn" };
  expect("future inspection is refused", await call(planner, "POST", "/vehicles/1/inspections", { ...log, inspection_date: day(5) }), 400);
  expect("inspection needs an inspector", await call(planner, "POST", "/vehicles/1/inspections", { ...log, inspector_name: "" }), 400);
  expect("log a failed inspection", await call(planner, "POST", "/vehicles/1/inspections", log), 201);
  assert.equal((await statusOf(1)).status, "maintenance");
  expect("failed truck cannot be dispatched", await call(admin, "POST", "/jobs", job({ vehicle_id: 1, trailer_id: 1, ...reason })), 409);
  expect("failed truck is not one click from available", await call(admin, "PATCH", "/vehicles/1/inline", { status: "available" }), 409);
  const [[failedDefect]] = await db.query("SELECT id FROM defect_reports WHERE vehicle_id=1 AND status<>'resolved'");
  expect("close it with repair details", await call(planner, "PATCH", `/vehicles/1/defects/${failedDefect.id}`, { status: "resolved", ...REPAIR }), 200);
  expect("repaired truck can go back", await call(planner, "PATCH", "/vehicles/1/status", { status: "available" }), 200);

  // Failed DVSA inspection: off the road until its repair is verified and it is approved.
  const failed = expect("submit a failed DVSA inspection", await call(admin, "POST", "/maintenance/compliance/inspections",
    inspection("safety", { overall_result: "fail" }, { brakes: { status: "fail", severity: "high", notes: "pads worn" } })), 201);
  expect("not back by Vehicles status", await call(admin, "PATCH", "/vehicles/1/status", { status: "available" }), 409);
  expect("not back by Back on road", await call(admin, "POST", "/maintenance/vor", { asset_id: "vehicle:1", on_road: true }), 409);
  const [[item]] = await db.query("SELECT id, defect_id FROM compliance_inspection_items WHERE inspection_id=? AND item_status='fail'", [failed.id]);
  expect("its defect is closed only on the inspection", await call(admin, "PATCH", `/vehicles/1/defects/${item.defect_id}`, { status: "resolved", ...REPAIR }), 409);
  expect("record the repair evidence", await call(admin, "PATCH", `/maintenance/compliance/inspection-items/${item.id}/repair`, {
    repair_description: "new pads", repaired_by: "Mike", repaired_at: day(0), verifier_name: "Vera", verifier_signature: "VV", repair_document: PNG }), 200);
  expect("still not back before approval", await call(admin, "PATCH", "/vehicles/1/status", { status: "available" }), 409);
  expect("submitter cannot approve their own inspection", await call(admin, "PATCH", `/maintenance/compliance/inspections/${failed.id}/review`, { action: "approve", qa_by: "Someone Else", qa_signature: "QQ" }), 409);
  expect("approve the inspection", await call(quinn, "PATCH", `/maintenance/compliance/inspections/${failed.id}/review`, { action: "approve", qa_signature: "QQ" }), 200);
  assert.equal((await statusOf(1)).status, "available", "an approved inspection puts the truck back");

  // Breakdown: Replace truck.
  const [[driver]] = await db.query("SELECT id FROM drivers ORDER BY id LIMIT 1");
  await db.query("UPDATE trips SET driver_id=? WHERE id=?", [driver.id, clean.job.id]);
  expect("replace a broken-down truck", await call(admin, "PATCH", `/jobs/${clean.job.id}/replace-vehicle`, { vehicle_id: 5, reason: "Engine failure", ...reason }), 200);
  const broken = await statusOf(1);
  assert.equal(broken.status, "maintenance");
  assert.ok(broken.vor_marked_at, "the broken-down truck has a VOR date");
  expect("broken-down truck is not one click from available", await call(admin, "PATCH", "/vehicles/1/status", { status: "available" }), 409);
  const [[breakdownJob]] = await db.query("SELECT id FROM maintenance_jobs WHERE vehicle_id=1 AND service_type='Breakdown' ORDER BY id DESC LIMIT 1");
  expect("finish the breakdown repair", await call(admin, "PATCH", `/maintenance/jobs/${breakdownJob.id}/complete`, { completion_notes: "Engine rebuilt", repaired_by: "Mike" }), 200);
  assert.equal((await statusOf(1)).status, "maintenance", "a repair alone does not end VOR");
  const rts = expect("return-to-service inspection", await call(admin, "POST", "/maintenance/compliance/inspections", inspection("return_to_service")), 201);
  expect("approve it", await call(quinn, "PATCH", `/maintenance/compliance/inspections/${rts.id}/review`, { action: "approve", qa_signature: "QQ" }), 200);
  expect("back on road", await call(admin, "POST", "/maintenance/vor", { asset_id: "vehicle:1", on_road: true }), 200);
  assert.equal((await statusOf(1)).status, "available");

  // Trailers follow the same rule.
  await db.query("UPDATE trailers SET status='maintenance', vor_marked_at=CURDATE() WHERE id=1");
  expect("VOR trailer is not one click from available", await call(admin, "PATCH", "/vehicles/trolleys/1", { status: "available" }), 409);
  await db.query("UPDATE trailers SET status='available', vor_marked_at=NULL WHERE id=1");
  console.log("Safety rules passed.");
}

run()
  .catch((error) => { console.error(error.stack || error.message); process.exitCode = 1; })
  .finally(() => process.exit());
