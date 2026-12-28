// Checks the Maintenance sheet through the API: what can be typed, who may type it, what survives a Refresh, and
// that two people changing the same cell never overwrite each other unnoticed.
// Runs ONLY against a database whose name ends in "_test":  npm test -- maintenanceSheetTest
require("dotenv").config({ quiet: true });
const assert = require("assert");
const bcrypt = require("bcrypt");

if (!/_test$/i.test(process.env.DB_NAME || "")) {
  console.error("Refusing to run: set DB_NAME to a database ending in _test.");
  process.exit(1);
}
const db = require("../db/connection");
const { httpServer } = require("../server");
const { ukDateKey, ukDisplayDate } = require("../utils/maintenanceDates");

const day = (n) => ukDateKey(new Date(Date.now() + n * 864e5));
let base;
async function call(user, method, path, body) {
  const response = await fetch(base + path, {
    method,
    headers: { "content-type": "application/json", ...(user ? { "x-session-user-id": String(user.id), "x-session-token": user.sessionToken } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: response.status, body: await response.json() };
}
const login = async (email) => (await call(null, "POST", "/auth/login", { email, password: "Test@12345" })).body;
const same = (label, actual, expected) => {
  assert.deepEqual(actual, expected, `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  console.log(`ok  ${label}`);
};

async function run() {
  await new Promise((resolve) => httpServer.listen(0, resolve));
  base = `http://127.0.0.1:${httpServer.address().port}/api`;
  const password = await bcrypt.hash("Test@12345", 10);
  for (const [name, email, modules] of [["Wendy Workshop", "wendy@test.local", '["maintenance"]'], ["Paul Planner", "paul@test.local", '["jobs"]']]) {
    await db.query(
      `INSERT INTO users (name, email, password, role, approval_status, access_modules) VALUES (?,?,?,'employee','active',?)`,
      [name, email, password, modules]
    );
  }
  const admin = await login("admin@test.local");
  const wendy = await login("wendy@test.local");
  const paul = await login("paul@test.local");

  const sheet = async (user = admin) => (await call(user, "GET", "/maintenance/sheet")).body;
  const row = async (key) => (await sheet()).rows.find((item) => item.key === key);
  const save = async (user, changes) => {
    const response = await call(user, "POST", "/maintenance/sheet", { changes });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body;
  };
  // Types one cell the way the screen does: with the value that was in it.
  const type = async (user, key, field, value) => (await save(user, [{ row: key, field, value, from: (await row(key)).values[field] }])).results[0];
  const refresh = async () => assert.equal((await call(admin, "POST", "/maintenance/reconcile")).status, 200);

  console.log("\nWho may open it");
  same("without login", (await call(null, "GET", "/maintenance/sheet")).status, 401);
  same("without the maintenance page", (await call(paul, "GET", "/maintenance/sheet")).status, 403);
  same("cannot save either", (await call(paul, "POST", "/maintenance/sheet", { changes: [] })).status, 403);
  same("workshop employee", (await call(wendy, "GET", "/maintenance/sheet")).status, 200);

  console.log("\nWhat it shows");
  const all = await sheet();
  same("every truck and trailer", all.rows.length, 8);
  const t2 = all.rows.find((item) => item.key === "vehicle:2");
  same("dates as dispatch sees them", [t2.values.mot, t2.values.insurance, t2.values.road_tax], [day(-25), day(150), day(-34)]);
  same("and the same reasons", t2.blockers.filter((reason) => /expired/.test(reason)), ["MOT expired", "Road tax expired"]);
  same("a trailer has only inspection and MOT", Object.keys(all.rows.find((item) => item.type === "trailer").values).sort(), ["inspection", "mot"]);

  console.log("\nSigned work cannot be typed");
  for (const field of ["inspection", "brake", "mot", "registration", "__proto__", "constructor"]) {
    same(`"${field}" is refused`, (await save(admin, [{ row: "vehicle:1", field, value: day(300), from: "" }])).results[0].ok, false);
  }
  same("MOT stayed", (await row("vehicle:2")).values.mot, day(-25));

  console.log("\nRenewal dates");
  same("admin renews insurance", (await type(admin, "vehicle:3", "insurance", day(340))).ok, true);
  same("the block is gone at once", (await row("vehicle:3")).blockers.includes("Insurance expired"), false);
  await refresh();
  same("still there after Refresh", (await row("vehicle:3")).values.insurance, day(340));
  same("employee cannot extend insurance", /Only an admin/.test((await type(wendy, "vehicle:3", "insurance", day(350))).message), true);
  same("employee cannot extend road tax", /Only an admin/.test((await type(wendy, "vehicle:2", "road_tax", day(100))).message), true);
  same("employee cannot extend tacho", /Only an admin/.test((await type(wendy, "vehicle:2", "tacho", day(100))).message), true);
  same("employee may enter an earlier date", (await type(wendy, "vehicle:3", "insurance", day(330))).ok, true);
  same("a typo of 10 years is refused", (await type(admin, "vehicle:3", "insurance", day(3650))).ok, false);
  same("a date that does not exist", (await type(admin, "vehicle:3", "insurance", "2027-02-30")).ok, false);
  same("a date cannot be emptied", (await type(admin, "vehicle:3", "insurance", "")).ok, false);
  same("so it is unchanged", (await row("vehicle:3")).values.insurance, day(330));

  console.log("\nRenewal dates when the work was recorded before");
  for (const [service, extra] of [["Insurance", { expiry_date: day(300) }], ["Road Tax", { road_tax_interval_months: 12 }], ["Tacho Calibration", {}]]) {
    const done = await call(admin, "POST", "/maintenance/events/done", { asset_id: "vehicle:1", service_type: service, service_date: day(-20), ...extra });
    assert.ok(done.status < 300, JSON.stringify(done.body));
  }
  for (const field of ["insurance", "road_tax", "tacho"]) {
    same(`${field} corrected`, (await type(admin, "vehicle:1", field, day(250))).ok, true);
    await refresh();
    same(`${field} kept after Refresh`, (await row("vehicle:1")).values[field], day(250));
  }
  const late = await type(admin, "vehicle:1", "tacho", day(729));
  same("tacho never past 2 years from the last calibration", [late.ok, late.message.includes(ukDisplayDate(day(-20)))], [false, true]);

  console.log("\nNext full service");
  const none = await type(wendy, "vehicle:4", "garage", "Midlands Trucks");
  same("a garage needs a service date", [none.ok, /service date first/.test(none.message)], [false, true]);
  const pasted = await save(wendy, [
    { row: "vehicle:4", field: "notes", value: "Bring the spare key", from: "" },
    { row: "vehicle:4", field: "cost", value: "£1,250.50", from: "" },
    { row: "vehicle:4", field: "garage", value: "Midlands Trucks", from: "" },
    { row: "vehicle:4", field: "service_due", value: day(40), from: "" }
  ]);
  same("a pasted row is saved whatever its order", pasted.results.map((result) => result.ok), [true, true, true, true]);
  const { service_due: due, garage, cost, notes } = pasted.rows[0].values;
  same("and comes back", [due, garage, cost, notes], [day(40), "Midlands Trucks", "1250.5", "Bring the spare key"]);
  same("one plan, not four", (await db.query("SELECT COUNT(*) AS n FROM maintenance_jobs WHERE vehicle_id=4 AND service_type='Full Service'"))[0][0].n, 1);
  same("negative cost", (await type(wendy, "vehicle:4", "cost", "-5")).ok, false);
  same("text as cost", (await type(wendy, "vehicle:4", "cost", "abc")).ok, false);
  same("too long a garage name", (await type(wendy, "vehicle:4", "garage", "x".repeat(121))).ok, false);
  same("longest garage name fits", (await type(wendy, "vehicle:4", "garage", "x".repeat(120))).ok, true);
  same("notes can be emptied", [(await type(wendy, "vehicle:4", "notes", "")).ok, (await row("vehicle:4")).values.notes], [true, ""]);
  same("a plan with details cannot be emptied", /Empty those first/.test((await type(wendy, "vehicle:4", "service_due", "")).message), true);
  const kept = (await row("vehicle:4")).values;
  const undone = await save(wendy, ["service_due", "garage", "cost"].map((field) => ({ row: "vehicle:4", field, value: "", from: kept[field] })));
  same("undo of the whole row takes the plan back", [undone.results.map(({ ok }) => ok), undone.rows[0].values.service_due], [[true, true, true], ""]);
  same("and it can be planned again", (await type(wendy, "vehicle:4", "service_due", day(41))).ok, true);
  same("not for trailers", (await save(admin, [{ row: "trailer:1", field: "garage", value: "x", from: "" }])).results[0].ok, false);

  console.log("\nA chosen service date stays until the service is done");
  assert.ok((await call(admin, "POST", "/maintenance/events/done", { asset_id: "vehicle:1", service_type: "Full Service", service_date: day(-10) })).status < 300);
  const counted = (await row("vehicle:1")).values.service_due;
  assert.ok(counted, "a done service plans the next one");
  same("moved in the sheet", (await type(wendy, "vehicle:1", "service_due", day(33))).ok, true);
  await refresh();
  same("kept after Refresh", (await row("vehicle:1")).values.service_due, day(33));
  same("a counted service date cannot be emptied", /counted from the last one/.test((await type(wendy, "vehicle:1", "service_due", "")).message), true);
  same("the truck shows it too", String((await db.query("SELECT next_service_due AS d FROM vehicles WHERE id=1"))[0][0].d).slice(0, 10), day(33));
  assert.ok((await call(admin, "POST", "/maintenance/events/done", { asset_id: "vehicle:1", service_type: "Full Service", service_date: day(-1) })).status < 300);
  await refresh();
  const after = (await row("vehicle:1")).values.service_due;
  same("a new service counts afresh", after > day(33) && after !== counted, true);

  console.log("\nTwo people, one cell");
  const seen = (await row("vehicle:4")).values.garage;
  same("first one saves", (await save(wendy, [{ row: "vehicle:4", field: "garage", value: "Wendy's choice", from: seen }])).results[0].ok, true);
  const [clash] = (await save(admin, [{ row: "vehicle:4", field: "garage", value: "Admin's choice", from: seen }])).results;
  same("second one is told, nothing is overwritten", clash, { ok: false, conflict: true, current: "Wendy's choice", changedBy: "Wendy Workshop" });
  same("same value typed by both is fine", (await save(admin, [{ row: "vehicle:4", field: "garage", value: "Wendy's choice", from: seen }])).results[0].ok, true);
  const race = await Promise.all(Array.from({ length: 8 }, (_, i) => save(admin, [{ row: "vehicle:4", field: "garage", value: `Garage ${i}`, from: "Wendy's choice" }])));
  same("8 at the same moment: exactly one wins", race.filter(({ results }) => results[0].ok).length, 1);
  same("the other 7 are told", race.filter(({ results }) => results[0].conflict).length, 7);
  const plans = await Promise.all(Array.from({ length: 6 }, (_, i) => save(admin, [{ row: "vehicle:6", field: "service_due", value: day(50 + i), from: "" }])));
  same("6 first plans at once: one job", [plans.filter(({ results }) => results[0].ok).length, (await db.query("SELECT COUNT(*) AS n FROM maintenance_jobs WHERE vehicle_id=6 AND service_type='Full Service'"))[0][0].n], [1, 1]);

  console.log("\nHistory and limits");
  const history = (await call(wendy, "GET", "/maintenance/sheet/history?row=vehicle:3&field=insurance")).body.changes;
  same("who, from, to", history.map(({ by, from, to }) => [by, from, to]), [["Wendy Workshop", day(340), day(330)], [admin.name, day(-19), day(340)]]);
  same("history of a closed column", (await call(wendy, "GET", "/maintenance/sheet/history?row=vehicle:3&field=mot")).status, 400);
  same("nothing to save", (await call(admin, "POST", "/maintenance/sheet", { changes: [] })).status, 400);
  same("too many cells", (await call(admin, "POST", "/maintenance/sheet", { changes: Array(501).fill({}) })).status, 400);
  same("broken changes get an answer each", (await save(admin, [null, {}, { row: "vehicle:999999", field: "garage", value: "x", from: "" }, { row: "vehicle:1 OR 1=1", field: "garage", value: "x" }])).results.map(({ ok }) => ok), [false, false, false, false]);

  console.log("\nAll maintenance sheet checks passed.");
}

run()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error.message || error);
    process.exit(1);
  });
