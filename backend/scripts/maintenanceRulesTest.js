// Checks, through the API, that maintenance due dates always follow the latest real evidence (DVSA inspections, MOT
// certificates, insurance policies) and that no shortcut, Refresh or restart moves them.
// Runs ONLY against a database whose name ends in "_test". Seed it and start the server on it once first:
//   DB_NAME=AstraFleet_test node scripts/seedTestScenario.js
//   DB_NAME=AstraFleet_test node scripts/maintenanceRulesTest.js
require("dotenv").config();
const assert = require("assert");
const bcrypt = require("bcrypt");

if (!/_test$/i.test(process.env.DB_NAME || "")) {
  console.error("Refusing to run: set DB_NAME to a database ending in _test.");
  process.exit(1);
}
const db = require("../db/connection");
const { httpServer } = require("../server");
const { assetBlockers } = require("../utils/dispatchCompliance");
const { checklistFor } = require("../utils/maintenanceComplianceRules");

const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const { ukDateKey } = require("../utils/maintenanceDates");
const plus = (key, days) => {
  const date = new Date(`${key}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};
const day = (days) => plus(ukDateKey(), days);
// The Monday of the week the next inspection is due: the week it was done counts as week 1.
const dueWeek = (done, weeks) => plus(done, -((new Date(`${done}T12:00:00Z`).getUTCDay() + 6) % 7) + (weeks - 1) * 7);

let base;
async function call(user, method, path, body) {
  const response = await fetch(base + path, {
    method,
    headers: { "content-type": "application/json", ...(user ? { "x-session-user-id": String(user.id), "x-session-token": user.sessionToken } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await response.text();
  try { return { status: response.status, body: JSON.parse(text) }; } catch (_error) { return { status: response.status, body: text }; }
}
const login = async (email) => (await call(null, "POST", "/auth/login", { email, password: "Test@12345" })).body;
const expect = (label, response, status) => {
  assert.equal(response.status, status, `${label}: expected ${status}, got ${response.status} ${JSON.stringify(response.body).slice(0, 300)}`);
  console.log(`ok  ${label}`);
  return response.body;
};
const same = (label, actual, expected) => {
  assert.deepEqual(actual, expected, `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  console.log(`ok  ${label}`);
};

let next = 9000;
async function newVehicle({ weeks = 6, mot = day(200), insurance = day(200) } = {}) {
  const id = next++;
  await db.query(
    `INSERT INTO vehicles (id, registration_number, fleet_code, model_name, truck_type, status, mot_expiry, insurance_expiry, road_tax_expiry, inspection_frequency_weeks)
     VALUES (?,?,?,'Volvo FH','Rigid','available',?,?,?,?)`,
    [id, `MR${id}`, `MR-${id}`, mot, insurance, day(200), weeks]
  );
  return id;
}
async function newTrailer() {
  const id = next++;
  await db.query(
    `INSERT INTO trailers (id, trailer_code, registration_number, trailer_type, status, mot_expiry) VALUES (?,?,?,'Curtain','available',?)`,
    [id, `MRT-${id}`, `MRT${id}`, day(200)]
  );
  return id;
}
const reasons = async (id, type = "vehicle") => (await assetBlockers(db, type, [id])).get(id)?.all || [];
const jobs = async (id, serviceType, type = "vehicle") => (await db.query(
  `SELECT id, status, due_date, service_date, certificate_expiry FROM maintenance_jobs WHERE ${type}_id=? AND service_type=? AND status!='cancelled' ORDER BY id`,
  [id, serviceType]
))[0];
const openDue = async (id, serviceType, type) => (await jobs(id, serviceType, type)).filter((job) => job.status !== "completed").map((job) => job.due_date);
const column = async (id, name, table = "vehicles") => (await db.query(`SELECT ${name} AS value FROM ${table} WHERE id=?`, [id]))[0][0].value;

const inspection = (asset, date, extra = {}, items = {}) => ({
  asset_id: asset, inspection_kind: "safety", inspection_date: date, operator_name: "Astra", provider_name: "Garage",
  inspector_name: "Ian Inspector", inspector_signature: "Ian I", odometer_km: 100000, brake_method: "laden_roller",
  brake_result: "pass", brake_reference: "BR1", roadworthy_declared: true, inspection_document: PNG, brake_document: PNG,
  items: checklistFor(asset.split(":")[0]).map(({ key }) => ({ key, status: "pass", ...(items[key] || {}) })), ...extra
});
const mot = (asset, date, result, extra = {}) => ({
  asset_id: asset, test_date: date, result, certificate_number: "C1", tester_name: "Tina Tester", provider_name: "ATF",
  odometer_km: 100000, document: PNG, ...extra
});

async function run() {
  await new Promise((resolve) => httpServer.listen(0, resolve));
  base = `http://127.0.0.1:${httpServer.address().port}/api`;
  await db.query("DELETE FROM users WHERE email IN ('quinn@test.local','wendy@test.local')");
  const password = await bcrypt.hash("Test@12345", 10);
  await db.query(`INSERT INTO users (name, email, password, role, approval_status) VALUES ('Quinn Manager','quinn@test.local',?,'admin','active')`, [password]);
  await db.query(
    `INSERT INTO users (name, email, password, role, approval_status, access_modules)
     VALUES ('Wendy Workshop','wendy@test.local',?,'employee','active','["maintenance","vehicles"]')`,
    [password]
  );
  const admin = await login("admin@test.local");
  const quinn = await login("quinn@test.local");
  const wendy = await login("wendy@test.local");
  await call(admin, "GET", "/maintenance/compliance");
  await call(admin, "GET", "/maintenance");
  const refresh = async () => expect("refresh", await call(admin, "POST", "/maintenance/reconcile"), 200);
  const submit = (body) => call(admin, "POST", "/maintenance/compliance/inspections", body);
  const review = (id, action = "approve") => call(quinn, "PATCH", `/maintenance/compliance/inspections/${id}/review`, { action, qa_signature: "Quinn", qa_notes: "Checked" });
  const approved = async (asset, date, extra) => {
    const { id } = expect(`inspection ${date}`, await submit(inspection(asset, date, extra)), 201);
    expect("approved", await review(id), 200);
    return id;
  };

  console.log("\nMOT: a pass closes the planned MOT and keeps the certificate date");
  let truck = await newVehicle({ mot: day(-5) });
  expect("MOT planned from the last test", await call(admin, "POST", "/maintenance/jobs/bulk", { asset_id: `vehicle:${truck}`, service_date: day(-370), items: [{ service_type: "MOT" }] }), 201);
  same("expired MOT blocks", (await reasons(truck)).includes("MOT expired"), true);
  expect("pass recorded", await call(admin, "POST", "/maintenance/compliance/mot-tests", mot(`vehicle:${truck}`, day(-1), "pass", { expiry_date: day(390) })), 201);
  for (const step of ["at once", "after refresh"]) {
    same(`truck expiry ${step}`, await column(truck, "mot_expiry"), day(390));
    same(`one open MOT, due on the certificate date ${step}`, await openDue(truck, "MOT"), [day(390)]);
    same(`not blocked for MOT ${step}`, (await reasons(truck)).filter((reason) => /MOT/.test(reason)), []);
    if (step === "at once") await refresh();
  }
  expect("older pass typed in later", await call(admin, "POST", "/maintenance/compliance/mot-tests", mot(`vehicle:${truck}`, day(-366), "pass", { expiry_date: day(-2) })), 201);
  same("newer certificate still counts", await column(truck, "mot_expiry"), day(390));
  expect("old fail typed in later", await call(admin, "POST", "/maintenance/compliance/mot-tests", mot(`vehicle:${truck}`, day(-10), "fail", { failure_reason: "Brakes" })), 201);
  same("old fail does not take the truck off the road", await column(truck, "status"), "available");
  expect("new fail", await call(admin, "POST", "/maintenance/compliance/mot-tests", mot(`vehicle:${truck}`, day(0), "fail", { failure_reason: "Brakes" })), 201);
  same("new fail takes it off the road", await column(truck, "status"), "maintenance");

  console.log("\nInspections: only an approved sheet counts");
  truck = await newVehicle();
  const pending = expect("sheet submitted", await submit(inspection(`vehicle:${truck}`, day(-1))), 201).id;
  await require("../controllers/maintenanceController").__test.syncMaintenanceSchema();
  await refresh();
  same("a restart does not approve it", (await jobs(truck, "Safety inspection")).length, 0);
  same("truck still not recorded", (await reasons(truck)).includes("Safety inspection not recorded"), true);
  await db.query(
    `INSERT INTO maintenance_jobs (job_number, asset_type, vehicle_id, service_type, due_date, service_date, status, completion_notes)
     VALUES (?,'vehicle',?,'Safety inspection',?,?,'completed',?)`,
    [`MIG-VI-${truck}-1`, truck, day(-1), day(-1), `Compliance inspection #${pending}.`]
  );
  await refresh();
  same("a wrongly completed one from before is cancelled", (await reasons(truck)).includes("Safety inspection not recorded"), true);
  expect("approved", await review(pending), 200);
  same("now it counts", (await reasons(truck)).filter((reason) => /inspection/i.test(reason)), []);
  same("next inspection", await openDue(truck, "Safety inspection"), [dueWeek(day(-1), 6)]);
  same("brake test done with it", (await jobs(truck, "Brake test")).map((job) => job.status), ["completed", "planned"]);
  same("next brake test", await openDue(truck, "Brake test"), [dueWeek(day(-1), 6)]);
  await approved(`vehicle:${truck}`, day(-60));
  same("an older sheet does not move the date", await openDue(truck, "Safety inspection"), [dueWeek(day(-1), 6)]);

  console.log("\nUndo stays undone");
  const brake = (await jobs(truck, "Brake test")).find((job) => job.service_date === day(-1));
  expect("brake test undone", await call(admin, "PATCH", `/maintenance/events/${brake.id}/undo`, { reason: "Wrong truck" }), 200);
  await refresh();
  same("refresh does not bring it back", (await jobs(truck, "Brake test")).filter((job) => job.service_date === day(-1)).length, 0);

  console.log("\nA plan is not an inspection, and an overdue one cannot be moved away");
  truck = await newVehicle();
  expect("planned only", await call(admin, "POST", "/maintenance/jobs", { asset_id: `vehicle:${truck}`, service_type: "Safety inspection", due_date: day(20) }), 201);
  same("never inspected still blocks", (await reasons(truck)).includes("Safety inspection not recorded"), true);
  truck = await newVehicle();
  await approved(`vehicle:${truck}`, day(-70));
  same("overdue", (await reasons(truck)).includes("Safety inspection overdue"), true);
  const overdueJob = (await jobs(truck, "Safety inspection")).find((job) => job.status === "planned");
  const push = { asset_id: `vehicle:${truck}`, service_type: "Safety inspection", due_date: day(30), status: "planned" };
  for (const [who, user] of [["admin", admin], ["workshop", wendy]]) {
    expect(`${who} cannot push it by editing`, await call(user, "PUT", `/maintenance/jobs/${overdueJob.id}`, push), 400);
    expect(`${who} cannot push it with a new job`, await call(user, "POST", "/maintenance/jobs", push), 400);
    expect(`${who} cannot push it with a newer "last completed" date`, await call(user, "POST", "/maintenance/jobs/bulk", { asset_id: push.asset_id, service_date: day(0), items: [{ service_type: "Safety inspection" }] }), 400);
  }
  expect("other details can still be edited", await call(wendy, "PUT", `/maintenance/jobs/${overdueJob.id}`, { ...push, due_date: overdueJob.due_date, garage_name: "New Garage" }), 200);
  await db.query(`UPDATE maintenance_jobs SET due_date=? WHERE id=?`, [day(30), overdueJob.id]);
  same("a later plan in the database does not hide it either", (await reasons(truck)).includes("Safety inspection overdue"), true);
  await db.query(`UPDATE maintenance_jobs SET status='cancelled' WHERE id=?`, [overdueJob.id]);
  same("nor does cancelling the plan", (await reasons(truck)).includes("Safety inspection overdue"), true);
  truck = await newVehicle();
  const stated = { asset_id: `vehicle:${truck}`, service_date: day(-40), items: [{ service_type: "Safety inspection" }] };
  expect("last inspection date stated for a new truck", await call(wendy, "POST", "/maintenance/jobs/bulk", stated), 201);
  same("counts from it", (await reasons(truck)).filter((reason) => /not recorded/.test(reason)), []);
  expect("workshop cannot move it forward", await call(wendy, "POST", "/maintenance/jobs/bulk", { ...stated, service_date: day(0) }), 403);
  expect("admin can correct it", await call(admin, "POST", "/maintenance/jobs/bulk", { ...stated, service_date: day(-30) }), 201);
  same("corrected", await openDue(truck, "Safety inspection"), [dueWeek(day(-30), 6)]);
  const [[logged]] = await db.query(`SELECT COUNT(*) AS total FROM activity_logs WHERE module_key='maintenance' AND entity_type='maintenance_job' AND details LIKE '%previousDueDate%'`);
  same("date changes are logged", logged.total > 0, true);

  console.log("\nInspection frequency");
  const weeksChange = (asset, weeks, extra = {}) => ({ asset_id: asset, weeks, source_name: "VOL", licence_reference: "OB1", change_reason: "Licence condition", effective_from: day(0), ...extra });
  const frequency = (body) => call(admin, "POST", "/maintenance/compliance/frequencies", body);
  const trailer = await newTrailer();
  expect("trailer set to 8 weeks", await frequency(weeksChange(`trailer:${trailer}`, 8)), 200);
  await approved(`trailer:${trailer}`, day(-3));
  for (const step of ["at once", "after refresh"]) {
    same(`trailer due by its own 8 weeks ${step}`, await openDue(trailer, "Safety inspection", "trailer"), [dueWeek(day(-3), 8)]);
    same(`trailer page date ${step}`, await column(trailer, "next_inspection_due", "trailers"), dueWeek(day(-3), 8));
    if (step === "at once") {
      await require("../controllers/maintenanceController").__test.syncMaintenanceSchema();
      await refresh();
    }
  }
  truck = await newVehicle();
  await approved(`vehicle:${truck}`, day(-3));
  expect("future start refused", await frequency(weeksChange(`vehicle:${truck}`, 4, { effective_from: day(10) })), 400);
  expect("6 to 4 weeks", await frequency(weeksChange(`vehicle:${truck}`, 4)), 200);
  same("due date moves at once", await openDue(truck, "Safety inspection"), [dueWeek(day(-3), 4)]);
  same("brake test too", await openDue(truck, "Brake test"), [dueWeek(day(-3), 4)]);
  expect("less often from the truck page is refused", await call(admin, "PATCH", `/vehicles/${truck}/inline`, { inspectionFrequencyWeeks: 12 }), 403);
  expect("more often from the truck page", await call(admin, "PATCH", `/vehicles/${truck}/inline`, { inspectionFrequencyWeeks: 3 }), 200);
  same("due date moves at once", await openDue(truck, "Safety inspection"), [dueWeek(day(-3), 3)]);

  console.log("\nInsurance: the date on the policy");
  truck = await newVehicle();
  const insurance = { asset_id: `vehicle:${truck}`, service_type: "Insurance", service_date: day(-2) };
  expect("policy date is asked for", await call(admin, "POST", "/maintenance/events/done", insurance), 400);
  expect("before the start is refused", await call(admin, "POST", "/maintenance/events/done", { ...insurance, expiry_date: day(-3) }), 400);
  expect("ten years ahead is refused", await call(admin, "POST", "/maintenance/events/done", { ...insurance, expiry_date: day(3650) }), 400);
  const done = expect("done with the policy date", await call(admin, "POST", "/maintenance/events/done", { ...insurance, expiry_date: day(300) }), 200);
  await refresh();
  same("kept after refresh", [await column(truck, "insurance_expiry"), await openDue(truck, "Insurance")], [day(300), [day(300)]]);
  expect("corrected in Maintenance", await call(admin, "POST", "/maintenance/events/done", { ...insurance, expiry_date: day(310), completed_job_id: done.jobId }), 200);
  same("corrected date", await column(truck, "insurance_expiry"), day(310));
  expect("corrected on the truck page", await call(admin, "PATCH", `/vehicles/${truck}/inline`, { insuranceExpiry: day(280) }), 200);
  await refresh();
  same("typed date kept after refresh", [await column(truck, "insurance_expiry"), await openDue(truck, "Insurance")], [day(280), [day(280)]]);
  const planned = (await jobs(truck, "Insurance")).find((job) => job.status === "planned");
  expect("Mark complete asks for it too", await call(admin, "PATCH", `/maintenance/jobs/${planned.id}/complete`, { service_date: day(0) }), 400);
  expect("Mark complete with it", await call(admin, "PATCH", `/maintenance/jobs/${planned.id}/complete`, { service_date: day(0), expiry_date: day(365) }), 200);
  same("next renewal", await openDue(truck, "Insurance"), [day(365)]);

  console.log("\nRejected or brake-failed sheets can be entered again");
  truck = await newVehicle();
  const worn = { lights: { status: "fail", notes: "Lamp broken" } };
  const first = expect("failed sheet", await submit(inspection(`vehicle:${truck}`, day(0), {}, worn)), 201).id;
  expect("same day refused while it waits", await submit(inspection(`vehicle:${truck}`, day(0))), 409);
  expect("rejected", await review(first, "reject"), 200);
  expect("entered again", await submit(inspection(`vehicle:${truck}`, day(0), {}, worn)), 201);
  const [[defects]] = await db.query(`SELECT COUNT(*) AS total FROM defect_reports WHERE vehicle_id=?`, [truck]);
  same("defect reported once", defects.total, 1);
  expect("the replaced sheet cannot be approved", await review(first), 409);
  truck = await newVehicle();
  expect("brake fail", await submit(inspection(`vehicle:${truck}`, day(0), { brake_result: "fail" })), 201);
  const retest = expect("brake retest the same day", await submit(inspection(`vehicle:${truck}`, day(0))), 201).id;
  expect("retest approved", await review(retest), 200);
  same("back on the road", await column(truck, "status"), "available");

  console.log("\nOff road (VOR)");
  truck = await newVehicle();
  const vor = (body) => call(admin, "POST", "/maintenance/vor", { asset_id: `vehicle:${truck}`, reason: "Gearbox", ...body });
  expect("future date refused", await vor({ since: day(2) }), 400);
  expect("1990 refused", await vor({ since: "1990-01-01" }), 400);
  expect("unknown truck", await vor({ asset_id: "vehicle:999999" }), 404);
  expect("off road", await vor({ since: day(-3) }), 200);
  expect("details changed", await vor({ reason: "Gearbox and clutch" }), 200);
  const [periods] = await db.query(`SELECT reason, since_date FROM vor_history WHERE asset_type='vehicle' AND asset_id=?`, [truck]);
  same("one period", periods, [{ reason: "Gearbox and clutch", since_date: day(-3) }]);

  console.log("\nSmall checks");
  truck = await newVehicle();
  const plain = { asset_id: `vehicle:${truck}`, service_type: "Full Service", due_date: day(20) };
  expect("unknown service type", await call(admin, "POST", "/maintenance/jobs", { ...plain, service_type: "Safety check" }), 400);
  expect("unknown truck", await call(admin, "POST", "/maintenance/jobs", { ...plain, asset_id: "vehicle:999999" }), 404);
  expect("negative estimate", await call(admin, "POST", "/maintenance/jobs", { ...plain, estimated_cost_gbp: -5 }), 400);
  const service = expect("service planned", await call(admin, "POST", "/maintenance/jobs", plain), 201);
  const bill = (id, body) => call(admin, "PATCH", `/maintenance/jobs/${id}/bill`, body);
  expect("no bill to pay", await bill(service.id, { bill_status: "paid", bill_payment_status: "paid" }), 400);
  expect("unknown job", await bill(999999, { bill_status: "approved" }), 404);
  await db.query(`UPDATE maintenance_jobs SET bill_amount_gbp=120 WHERE id=?`, [service.id]);
  expect("bill approved", await bill(service.id, { bill_status: "approved" }), 200);
  expect("planned again with a cost and a document", await call(admin, "POST", "/maintenance/jobs/bulk", {
    asset_id: `vehicle:${truck}`, service_date: day(-10), estimated_cost_gbp: 450, bill_number: "INV-7", bill_attachment_data: PNG, items: [{ service_type: "Full Service" }]
  }), 201);
  const [[kept]] = await db.query(
    `SELECT estimated_cost_gbp AS cost, bill_number AS bill, bill_attachment_data=? AS document FROM maintenance_jobs WHERE id=?`, [PNG, service.id]
  );
  same("they are stored on the open job", { ...kept }, { cost: 450, bill: "INV-7", document: 1 });
  const [trailerDefect] = await db.query(
    `INSERT INTO defect_reports (trailer_id, asset_type, defect_type, description, severity, status) VALUES (?,'trailer','Tail lift','Leaking','high','open')`, [trailer]
  );
  const repair = expect("repair job for a trailer defect", await call(admin, "POST", `/maintenance/defects/${trailerDefect.insertId}/job`, { service_type: "Tail lift" }), 201);
  const repairBody = { asset_id: `trailer:${trailer}`, defect_id: trailerDefect.insertId, service_type: "Tail lift", due_date: day(3), status: "booked", garage_name: "Garage" };
  expect("it belongs to the trailer and can be edited", await call(admin, "PUT", `/maintenance/jobs/${repair.id}`, repairBody), 200);
  same("trailer in the workshop", await column(trailer, "status", "trailers"), "maintenance");
  const together = await Promise.all([1, 2, 3, 4].map(async () => call(admin, "POST", "/maintenance/jobs", { ...plain, asset_id: `vehicle:${await newVehicle()}` })));
  same("four people saving at once", together.map((response) => response.status), [201, 201, 201, 201]);
  await approved(`vehicle:${truck}`, day(-5));
  same("lower odometer is pointed out", /Check the odometer/.test(expect("inspection", await submit(inspection(`vehicle:${truck}`, day(0), { odometer_km: 90000 })), 201).warning), true);
  truck = await newVehicle();
  const tyres = (treadMm) => ({ tyre_readings: [{ position: "Front left", treadMm, pressurePsi: "110" }] });
  expect("tread below 1 mm cannot pass", await submit(inspection(`vehicle:${truck}`, day(0), tyres("0.8"))), 400);
  expect("tyre readings saved", await submit(inspection(`vehicle:${truck}`, day(0), tyres("6.5"))), 201);
  same("and in the audit pack", /Front left 6.5 mm 110 psi/.test((await call(admin, "GET", `/maintenance/compliance/assets/vehicle/${truck}/audit-pack`)).body), true);
  const recall = expect("recall", await call(admin, "POST", "/maintenance/compliance/recalls", { asset_id: `vehicle:${truck}`, recall_reference: "R1", description: "Airbag", issued_date: day(-5), due_date: day(5) }), 201);
  const recallWork = { action_details: "Replaced", verified_by: "Vera", verifier_signature: "Vera", evidence: PNG };
  expect("recall work before the recall", await call(admin, "PATCH", `/maintenance/compliance/recalls/${recall.id}/verify`, { ...recallWork, actioned_at: day(-9) }), 400);

  console.log("\nFull service: a date a person chose stays until the service is done");
  truck = await newVehicle();
  const serviced = (date) => call(admin, "POST", "/maintenance/events/done", { asset_id: `vehicle:${truck}`, service_type: "Full Service", service_date: date });
  assert.ok((await serviced(day(-10))).status < 300);
  const openPlan = async () => (await jobs(truck, "Full Service")).find((job) => job.status === "planned");
  const plan = { asset_id: `vehicle:${truck}`, service_type: "Full Service", status: "planned", garage_name: "Midlands" };
  expect("moved in the edit form", await call(admin, "PUT", `/maintenance/jobs/${(await openPlan()).id}`, { ...plan, due_date: day(33) }), 200);
  await refresh();
  same("kept after refresh", await openDue(truck, "Full Service"), [day(33)]);
  same("the truck shows it", await column(truck, "next_service_due"), day(33));
  expect("moved with Add maintenance", await call(admin, "POST", "/maintenance/jobs", { ...plan, due_date: day(44) }), 200);
  await refresh();
  same("kept as well", await openDue(truck, "Full Service"), [day(44)]);
  assert.ok((await serviced(day(-1))).status < 300);
  await refresh();
  same("a new service counts afresh", (await openDue(truck, "Full Service")).every((due) => due > day(150)), true);

  console.log("\nMark as Not Done: back to how it was before");
  truck = await newVehicle();
  const undo = async (jobId) => expect("undo", await call(admin, "PATCH", `/maintenance/events/${jobId}/undo`, { reason: "Wrong truck" }), 200);
  const firstService = expect("full service, never planned before", await serviced(day(0)), 200);
  await undo(firstService.jobId);
  for (const step of ["at once", "after refresh"]) {
    same(`nothing is planned ${step}`, await openDue(truck, "Full Service"), []);
    same(`the truck has no service date ${step}`, await column(truck, "next_service_due"), null);
    if (step === "at once") await refresh();
  }
  const again = expect("it can be marked done again", await serviced(day(0)), 200);
  await undo(again.jobId);
  await db.query("UPDATE vehicles SET insurance_expiry=? WHERE id=?", [day(70), truck]);
  const policy = expect("insurance done", await call(admin, "POST", "/maintenance/events/done", { ...insurance, asset_id: `vehicle:${truck}`, expiry_date: day(300) }), 200);
  await undo(policy.jobId);
  same("the real insurance date is back", await column(truck, "insurance_expiry"), day(70));

  console.log("\nMOT odometer: a lower reading is saved only after it is confirmed");
  truck = await newVehicle();
  const motUrl = "/maintenance/compliance/mot-tests";
  expect("first reading", await call(admin, "POST", motUrl, mot(`vehicle:${truck}`, day(-20), "pass", { expiry_date: day(340), odometer_km: 100000 })), 201);
  const lower = mot(`vehicle:${truck}`, day(-1), "pass", { expiry_date: day(360), odometer_km: 90 });
  const asked = expect("lower reading asks first", await call(admin, "POST", motUrl, lower), 409);
  same("and says so", [asked.confirm, /Check the odometer/.test(asked.message)], ["odometer", true]);
  same("nothing was saved", (await db.query("SELECT COUNT(*) AS total FROM compliance_mot_tests WHERE asset_type='vehicle' AND asset_id=?", [truck]))[0][0].total, 1);
  expect("confirmed reading is saved", await call(admin, "POST", motUrl, { ...lower, confirm_odometer: true }), 201);

  console.log("\nAll maintenance rule checks passed.");
}

run()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error.message || error);
    process.exit(1);
  });
