// Checks Maintenance → Today, Next week (garage days), the DVLA check and the monthly PDF, through the API.
// DVLA is played by a small server in this file; no outside service is called.
// Runs ONLY against a database whose name ends in "_test" (npm test -- maintenanceOverviewTest).
require("dotenv").config();
const assert = require("assert");
const http = require("http");

if (!/_test$/i.test(process.env.DB_NAME || "")) {
  console.error("Refusing to run: set DB_NAME to a database ending in _test.");
  process.exit(1);
}
const db = require("../db/connection");
const { httpServer } = require("../server");
const { ukDateKey } = require("../utils/maintenanceDates");
const { mondayOf, addDays } = require("../utils/maintenanceOverview");
const { taxExpiryFromDue } = require("../utils/dvla");

const today = ukDateKey();
const day = (days) => addDays(today, days);
let base;
async function raw(user, method, path, body) {
  return fetch(base + path, {
    method,
    headers: { "content-type": "application/json", ...(user ? { "x-session-user-id": String(user.id), "x-session-token": user.sessionToken } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
}
async function call(...args) {
  const response = await raw(...args);
  const text = await response.text();
  try { return { status: response.status, body: JSON.parse(text) }; } catch (_error) { return { status: response.status, body: text }; }
}
const expect = (label, response, status) => {
  assert.equal(response.status, status, `${label}: expected ${status}, got ${response.status} ${JSON.stringify(response.body).slice(0, 300)}`);
  console.log(`ok  ${label}`);
  return response.body;
};
const same = (label, actual, expected) => {
  assert.deepEqual(actual, expected, `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  console.log(`ok  ${label}`);
};

let next = 9500;
async function newVehicle(values = {}) {
  const id = next++;
  const row = { mot_expiry: day(200), insurance_expiry: day(200), road_tax_expiry: day(200), tacho_calibration_expiry: day(400), ...values };
  await db.query(
    `INSERT INTO vehicles (id, registration_number, fleet_code, model_name, truck_type, status, mot_expiry, insurance_expiry, road_tax_expiry, tacho_calibration_expiry, inspection_frequency_weeks)
     VALUES (?,?,?,'Volvo FH','Rigid','available',?,?,?,?,6)`,
    [id, `OV${id}`, `OV-${id}`, row.mot_expiry, row.insurance_expiry, row.road_tax_expiry, row.tacho_calibration_expiry]
  );
  return id;
}
const inspected = (id, date) => db.query(
  "INSERT INTO maintenance_jobs (job_number, vehicle_id, service_type, due_date, service_date, status) VALUES (?,?,'Safety inspection',?,?,'completed')",
  [`OV-${id}-${date}`, id, date, date]
);
let trips = 0;
async function newTrip(vehicleId, start, end) {
  trips += 1;
  await db.query("INSERT INTO trips (trip_code, client_name, vehicle_id, dispatch_status, planned_departure, calculated_unload_end) VALUES (?,'Test',?,'planned',?,?)",
    [`OVT-${trips}`, vehicleId, start, end]);
  return `OVT-${trips}`;
}
const column = async (id, name) => (await db.query(`SELECT ${name} AS value FROM vehicles WHERE id=?`, [id]))[0][0].value;

async function run() {
  await new Promise((resolve) => httpServer.listen(0, resolve));
  base = `http://localhost:${httpServer.address().port}/api`;
  await require("../controllers/maintenanceController").initializeMaintenance();
  const admin = (await call(null, "POST", "/auth/login", { email: "admin@test.local", password: "Test@12345" })).body;
  const itemsOf = async (id) => {
    const { groups } = expect("today opens", await call(admin, "GET", "/maintenance/today"), 200);
    return groups.flatMap((group) => group.items.filter((item) => item.assetType === "vehicle" && item.assetId === id).map((item) => [group.key, item.what]));
  };
  const rowsOf = async (id, start) => (await call(admin, "GET", `/maintenance/week?start=${start}`)).body.rows.filter((row) => row.assetType === "vehicle" && row.assetId === id);
  const book = (id, date, extra = {}) => call(admin, "POST", "/maintenance/week/book", { asset_id: `vehicle:${id}`, service_type: "MOT", date, garage_name: "Midlands Garage", ...extra });

  console.log("\nToday");
  for (const path of ["/maintenance/today", "/maintenance/week", "/maintenance/monthly-report?month=2026-01", "/maintenance/dvla"]) {
    expect(`${path} needs a login`, await call(null, "GET", path), 401);
  }
  const expired = await newVehicle({ mot_expiry: day(-3), insurance_expiry: day(0), road_tax_expiry: day(30), tacho_calibration_expiry: day(31) });
  await inspected(expired, day(0));
  same("expired is late, today and 30 days are coming, 31 days is not listed", (await itemsOf(expired)).sort(),
    [["late", "MOT"], ["soon", "Insurance"], ["soon", "Road tax"]]);
  const never = await newVehicle();
  same("a truck never inspected is under dates not recorded", await itemsOf(never), [["missing", "Cannot be used on a job"]]);
  const weekLate = await newVehicle();
  await inspected(weekLate, addDays(mondayOf(today), -35));
  same("an inspection due this week is not late yet", await itemsOf(weekLate), [["soon", "Safety inspection"]]);
  const overdue = await newVehicle();
  await inspected(overdue, addDays(mondayOf(today), -42));
  same("an inspection due last week is late", await itemsOf(overdue), [["late", "Safety inspection"]]);

  console.log("\nNext week and garage days");
  const monday = addDays(mondayOf(today), 7);
  const truck = await newVehicle({ mot_expiry: addDays(monday, 4) });
  await inspected(truck, day(0));
  const trip = await newTrip(truck, `${addDays(monday, 1)} 08:00:00`, `${addDays(monday, 1)} 15:00:00`);
  await newTrip(truck, `${addDays(monday, 2)} 19:00:00`, `${addDays(monday, 2)} 23:00:00`);
  let [row] = await rowsOf(truck, monday);
  same("the week shows the MOT and the job", [row.what, row.dueBy, row.garageDate, row.jobs], ["MOT", addDays(monday, 4), "", { [addDays(monday, 1)]: [trip] }]);
  same("any day of the week gives the same week", (await call(admin, "GET", `/maintenance/week?start=${addDays(monday, 3)}`)).body.start, monday);
  expect("a wrong week is refused", await call(admin, "GET", "/maintenance/week?start=2026-02-31"), 400);
  expect("a day with a job is refused", await book(truck, addDays(monday, 1)), 409);
  expect("a past day is refused", await book(truck, day(-1)), 400);
  expect("a wrong date is refused", await book(truck, "2026-02-31"), 400);
  expect("insurance is not garage work", await book(truck, addDays(monday, 2), { service_type: "Insurance" }), 400);
  expect("an unknown truck is refused", await book(999999, addDays(monday, 2)), 404);
  expect("an evening job leaves the day free", await book(truck, addDays(monday, 2)), 200);
  [row] = await rowsOf(truck, monday);
  same("the garage day is saved, the due date stays", [row.garageDate, row.garageName, row.dueBy], [addDays(monday, 2), "Midlands Garage", addDays(monday, 4)]);
  same("the truck is not off road", await column(truck, "status"), "available");
  expect("refresh", await call(admin, "POST", "/maintenance/reconcile"), 200);
  [row] = await rowsOf(truck, monday);
  same("refresh keeps the garage day", row.garageDate, addDays(monday, 2));

  const { checkScheduleClashes, openWindows } = require("../utils/scheduleConflicts");
  const plan = (from, to) => ({ planned_departure: from, calculated_unload_end: to });
  const clash = await checkScheduleClashes(db, { vehicle: truck }, plan(`${addDays(monday, 2)} 09:00:00`, `${addDays(monday, 2)} 12:00:00`));
  same("a new job on the garage day is refused", [clash?.status, /at the garage/.test(clash?.body.message)], [409, true]);
  same("the evening before is fine", await checkScheduleClashes(db, { vehicle: truck }, plan(`${addDays(monday, 1)} 16:00:00`, `${addDays(monday, 2)} 05:00:00`)), null);
  same("pick-lists know the garage day", (await openWindows(db, "vehicle", [truck])).get(truck).map((item) => item.code).pop(), "Garage (MOT)");
  expect("the garage day can be taken away", await book(truck, ""), 200);
  same("then the day is free again", await checkScheduleClashes(db, { vehicle: truck }, plan(`${addDays(monday, 2)} 09:00:00`, `${addDays(monday, 2)} 12:00:00`)), null);

  const pmi = await newVehicle();
  await inspected(pmi, addDays(monday, -35));
  expect("an inspection cannot be booked after its week", await book(pmi, addDays(monday, 7), { service_type: "Safety inspection" }), 400);
  expect("the Sunday of its week is fine", await book(pmi, addDays(monday, 6), { service_type: "Safety inspection" }), 200);
  await inspected(pmi, today);
  same("a garage day ends when the work is done", (await rowsOf(pmi, monday)).filter((item) => item.garageDate).length, 0);
  expect("a late inspection may be booked on any coming day", await book(overdue, day(3), { service_type: "Safety inspection" }), 200);

  console.log("\nDVLA");
  expect("off without a key", await call(admin, "POST", "/maintenance/dvla/check", {}), 409);
  expect("the form lookup says so too", await call(admin, "POST", "/vehicles/dvla-lookup", { registration_number: "AB12CDE" }), 409);
  same("tax due on the 1st ends the day before", ["2027-03-01", "2027-01-01", "2028-03-01", "2027-06-30", "", "rubbish"].map(taxExpiryFromDue), ["2027-02-28", "2026-12-31", "2028-02-29", "2027-06-30", "", ""]);
  const answers = {};
  const asked = [];
  const dvla = http.createServer((req, res) => {
    let body = "";
    req.on("data", (part) => { body += part; });
    req.on("end", () => {
      const { registrationNumber } = JSON.parse(body);
      asked.push({ key: req.headers["x-api-key"], fields: Object.keys(JSON.parse(body)) });
      const answer = answers[registrationNumber] || { status: 404, body: {} };
      res.writeHead(answer.status, { "content-type": "application/json" }).end(JSON.stringify(answer.body));
    });
  });
  await new Promise((resolve) => dvla.listen(0, resolve));
  process.env.DVLA_API_KEY = "test-key";
  process.env.DVLA_API_URL = `http://localhost:${dvla.address().port}`;
  const answer = (id, body, status = 200) => { answers[`OV${id}`] = { status, body }; };
  const check = (id) => call(admin, "POST", "/maintenance/dvla/check", { vehicle_id: id });
  const firstOf = (months) => { const [y, m] = today.split("-").map(Number); return new Date(Date.UTC(y, m - 1 + months, 1)).toISOString().slice(0, 10); };
  const problems = async (id) => (await call(admin, "GET", "/maintenance/dvla")).body.problems.filter((item) => item.vehicleId === id).map((item) => item.what);

  const taxed = await newVehicle();
  answer(taxed, { taxStatus: "Taxed", taxDueDate: firstOf(4), motStatus: "Valid", motExpiryDate: day(250) });
  same("a new tax date is saved", expect("check one truck", await check(taxed), 200).roadTaxChanged, true);
  same("as the last day of the month", await column(taxed, "road_tax_expiry"), addDays(firstOf(4), -1));
  same("only the number is sent, with the key", asked[0], { key: "test-key", fields: ["registrationNumber"] });
  same("the MOT date is not changed", await column(taxed, "mot_expiry"), day(200));
  same("a different MOT date is shown", await problems(taxed), ["MOT"]);
  same("a second check changes nothing", (await check(taxed)).body.roadTaxChanged, false);
  await db.query("INSERT INTO maintenance_jobs (job_number, vehicle_id, service_type, due_date, service_date, status, road_tax_interval_months) VALUES (?,?,'Road Tax',?,?,'completed',6)", [`OV-T-${taxed}`, taxed, day(100), day(-1)]);
  await call(admin, "POST", "/maintenance/reconcile");
  await check(taxed);
  await call(admin, "POST", "/maintenance/reconcile");
  same("the DVLA date also wins over a counted one, after refresh", await column(taxed, "road_tax_expiry"), addDays(firstOf(4), -1));

  const sorn = await newVehicle();
  answer(sorn, { taxStatus: "SORN", taxDueDate: firstOf(6), motStatus: "No details held by DVLA" });
  await check(sorn);
  same("SORN never makes the tax longer", await column(sorn, "road_tax_expiry"), day(200));
  same("SORN is shown as a problem", await problems(sorn), ["Road tax"]);
  const untaxed = await newVehicle();
  answer(untaxed, { taxStatus: "Untaxed", taxDueDate: firstOf(-1) });
  await check(untaxed);
  same("tax that ran out is saved, so the truck is stopped", await column(untaxed, "road_tax_expiry"), addDays(firstOf(-1), -1));
  const unknown = await newVehicle();
  expect("an unknown number is not an error", await check(unknown), 200);
  same("but is shown", await problems(unknown), ["Not found"]);
  answer(unknown, {}, 403);
  expect("a refused key says so", await check(unknown), 502);
  answer(unknown, {}, 429);
  expect("too many checks says so", await check(unknown), 429);
  answers.AB12CDE = { status: 200, body: { make: "VOLVO", colour: "WHITE", yearOfManufacture: 2021, fuelType: "HEAVY OIL", taxStatus: "Taxed", taxDueDate: firstOf(4), motExpiryDate: day(90) } };
  const found = expect("the new truck form gets the details", await call(admin, "POST", "/vehicles/dvla-lookup", { registration_number: "ab12 cde" }), 200);
  same("make, year and dates", [found.make, found.year, found.taxExpiry, found.motExpiry], ["VOLVO", 2021, addDays(firstOf(4), -1), day(90)]);
  dvla.close();
  process.env.DVLA_API_KEY = "";

  console.log("\nMonthly report");
  const { monthlyReport } = require("../utils/maintenanceMonthlyReport");
  const reported = await newVehicle();
  await inspected(reported, "2025-01-06");
  await inspected(reported, "2025-02-16"); // the Sunday of week 6
  await inspected(reported, "2025-03-31"); // 6 weeks later by the Monday count: due by 23 March, 8 days late
  await db.query("UPDATE maintenance_jobs SET final_cost_gbp=120.50 WHERE vehicle_id=? AND service_date='2025-03-31'", [reported]);
  await db.query("INSERT INTO compliance_mot_tests (asset_type, asset_id, registration_snapshot, test_date, result, tester_name, provider_name) VALUES ('vehicle',?,'X','2025-03-10','fail','T','P')", [reported]);
  await db.query("INSERT INTO compliance_mot_tests (asset_type, asset_id, registration_snapshot, test_date, result, tester_name, provider_name, retest_of) VALUES ('vehicle',?,'X','2025-03-12','pass','T','P',LAST_INSERT_ID())", [reported]);
  await db.query("INSERT INTO vor_history (asset_type, asset_id, reason, since_date, actual_return_date) VALUES ('vehicle',?,'Brakes','2025-02-20','2025-03-04')", [reported]);
  const february = await monthlyReport("2025-02");
  same("February: on time on the last day", [february.inspections.done, february.inspections.onTime], [1, 1]);
  const march = await monthlyReport("2025-03");
  same("March: 8 days late", [march.inspections.rows[0].daysLate, march.inspections.onTime], [8, 0]);
  same("a retest is not a first-time pass", [march.mot.first, march.mot.firstPassed], [1, 0]);
  same("off road days inside the month only", [february.offRoad[0].days, march.offRoad[0].days], [9, 3]);
  const workshop = await newVehicle();
  await db.query("UPDATE vehicles SET status='maintenance' WHERE id=?", [workshop]);
  same("off road without a VOR record is still named", (await monthlyReport(today.slice(0, 7))).offRoad.find((item) => item.registration === `OV${workshop}`)?.days, null);
  same("cost", march.costs.rows.find((item) => item.registration === `OV${reported}`), { registration: `OV${reported}`, jobs: 1, cost: 120.5, unpriced: 0 });
  expect("a wrong month is refused", await call(admin, "GET", "/maintenance/monthly-report?month=2025-13"), 400);
  expect("a coming month is refused", await call(admin, "GET", `/maintenance/monthly-report?month=${firstOf(1).slice(0, 7)}`), 400);
  for (const month of ["2025-03", today.slice(0, 7), "2019-01"]) {
    const response = await raw(admin, "GET", `/maintenance/monthly-report?month=${month}`);
    const pdf = Buffer.from(await response.arrayBuffer());
    same(`${month} is a PDF`, [response.status, response.headers.get("content-type"), pdf.subarray(0, 5).toString()], [200, "application/pdf", "%PDF-"]);
  }
  console.log("\nAll maintenance overview checks passed.");
}

run()
  .catch((error) => { console.error(error.stack || error.message); process.exitCode = 1; })
  .finally(() => process.exit());
