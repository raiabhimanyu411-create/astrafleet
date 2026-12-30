// Alerts page, bell and red banner as an office uses them: one row per problem, everybody sees who is on it, rows that go by
// themselves, late jobs, no hidden rows, and each role only what it can work on.
// Runs ONLY against a database whose name ends in "_test" (npm test makes one).
require("dotenv").config();
const assert = require("assert");
if (!/_test$/i.test(process.env.DB_NAME || "")) {
  console.error("Refusing to run: set DB_NAME to a database ending in _test.");
  process.exit(1);
}
const passOn = global.fetch;
global.fetch = async (url, options) => (/postcodes\.io|osrm/.test(String(url)) ? new Response("{}", { status: 404 }) : passOn(url, options));
const db = require("../db/connection");
const { httpServer } = require("../server");
const { addWallMinutes, ukNowDateTimeKey } = require("../utils/jobDateTimes");

let base, admin, second, planner, workshop, books, jack;
async function call(user, method, path, body) {
  const response = await fetch(base + path, {
    method, headers: { "content-type": "application/json", ...(user ? { "x-session-user-id": String(user.id), "x-session-token": user.sessionToken } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await response.text();
  try { return { status: response.status, body: JSON.parse(text) }; } catch { return { status: response.status, body: text }; }
}
const login = async email => { const { body } = await call(null, "POST", "/auth/login", { email, password: "Test@12345" }); return { ...body, id: body.id || body.user?.id }; };
const ok = res => { assert.ok(res.status < 300, JSON.stringify(res)); return res.body; };
const same = assert.deepEqual;
const inMins = mins => addWallMinutes(ukNowDateTimeKey(), mins);
const office = (method, path, body) => call(admin, method, path, body);
const driver = (method, path, body) => call(jack, method, `/drivers/me${path}`, body);
const alerts = async (user = admin) => ok(await call(user, "GET", "/admin/alerts"));
const list = async user => (await alerts(user)).alerts;
const find = async (key, user) => (await list(user)).find(row => row.key === key);
const bell = async (user = admin) => ok(await call(user, "GET", "/admin/notifications")).notifications;
const handle = (user, key, on = true) => call(user, "POST", `/admin/alerts/${key}/handle`, { on });
const override = { compliance_override_reason: "Test run only" };
async function job(start, extra = {}) {
  return ok(await office("POST", "/jobs", { client_name: "Alpha Foods Ltd", pickup_address: "Yard LE4 8HP", drop_address: "Aston B6 7EU", planned_departure: inMins(start), loading_done_time: inMins(start + 45),
    calculated_arrival: inMins(start + 115), calculated_unload_end: inMins(start + 160), stops: [], freight_amount: 400, ...extra })).job.id;
}
const step = async (id, status, extra = {}) => ok(await driver("PATCH", `/jobs/${id}/status`, { status, ...extra }));
const tests = [];
const test = (name, run) => tests.push([name, run]);

test("an illegal truck is one row, also with a defect and a job on it", async () => {
  await db.query("UPDATE vehicles SET mot_expiry=CURDATE() - INTERVAL 3 DAY WHERE id=2");
  await db.query("INSERT INTO defect_reports (vehicle_id, defect_type, description, severity, reported_by, status) VALUES (2,'Brakes','Pedal soft','critical','Jack Turner','open'),(2,'Wiper','Worn','low','Jack Turner','open')");
  const id = await job(600);
  await db.query("UPDATE trips SET vehicle_id=2 WHERE id=?", [id]);
  const rows = (await list()).filter(row => /NJ71BFZ/.test(row.title + row.body));
  same(rows.map(row => [row.key, row.tone]), [["vehicle-2", "danger"]]);
  assert.match(rows[0].body, /MOT expired.*Brakes: Pedal soft \(critical defect, Jack Turner\).*Wiper.*It is on .*choose another truck/);
  same(rows[0].links.map(link => link.to), [`/admin/jobs/${id}`, "/admin/maintenance?vehicle=2"]);
  await db.query("UPDATE trips SET vehicle_id=NULL WHERE id=?", [id]);
});

test("a truck taken off the road on purpose is no alert, until it is put on a job", async () => {
  await db.query("UPDATE vehicles SET status='maintenance', mot_expiry=CURDATE() + INTERVAL 90 DAY, insurance_expiry=CURDATE() + INTERVAL 90 DAY, road_tax_expiry=CURDATE() + INTERVAL 90 DAY WHERE id=6");
  same(await find("vehicle-6"), undefined);
  const id = await job(900);
  await db.query("UPDATE trips SET vehicle_id=6 WHERE id=?", [id]);
  assert.match((await find("vehicle-6")).body, /^Off the road\. It is on .*choose another truck\.$/);
  await db.query("UPDATE trips SET vehicle_id=NULL WHERE id=?", [id]);
});

test("everybody sees who is on it, and can take it over when it is given back", async () => {
  ok(await handle(planner, "vehicle-2").then(res => (res.status === 404 ? handle(admin, "vehicle-2") : res)));
  const name = (await find("vehicle-2")).handledBy;
  assert.ok(name);
  for (const user of [second, workshop]) same((await find("vehicle-2", user)).handledBy, name);
  const item = (await bell(second)).find(row => row.alertKey === "vehicle-2");
  same([item.acknowledged, item.isRead, item.handledBy], [true, true, name], "no red banner for the other admin");
  ok(await handle(second, "vehicle-2", false));
  same((await find("vehicle-2")).handledBy, "");
});

test("an open problem cannot be deleted from All updates; news can", async () => {
  const items = await bell(), open = items.find(row => row.alertKey === "vehicle-2");
  same((await office("DELETE", `/admin/notifications/${encodeURIComponent(open.id)}`)).status, 409);
  assert.ok(await find("vehicle-2"));
  ok(await driver("POST", "/expenses", { category: "toll", amount: 12.5 }));
  const news = (await bell()).find(row => row.id.startsWith("expense-"));
  same(news.type, "info");
  ok(await office("DELETE", `/admin/notifications/${encodeURIComponent(news.id)}`));
  assert.ok(!(await bell()).some(row => row.id === news.id));
  assert.ok(!(await list()).some(row => /xpense/.test(row.title)), "an expense is news, not a task");
});

test("a fixed truck leaves the list by itself and shows under Closed", async () => {
  await db.query("UPDATE vehicles SET mot_expiry=CURDATE() + INTERVAL 200 DAY, insurance_expiry=CURDATE() + INTERVAL 200 DAY, road_tax_expiry=CURDATE() + INTERVAL 200 DAY WHERE id=2");
  await db.query("UPDATE defect_reports SET status='resolved' WHERE vehicle_id=2");
  same(await find("vehicle-2"), undefined);
  const row = (await alerts()).closed.find(item => item.key === "vehicle-2");
  same([row.closedBy, Boolean(row.closedAt)], ["", true]);
});

let late;
test("a late job shows by itself, says when the reason is missing, then gives it", async () => {
  await db.query("UPDATE vehicles SET truck_type='Rigid' WHERE id=4");
  late = await job(-40, { driver_id: 1, vehicle_id: 4, ...override });
  // Just after midnight this start was yesterday: then it is a missed collection, not a late one.
  if (inMins(-210).slice(0, 10) !== inMins(0).slice(0, 10)) { ok(await driver("POST", "/shift/start", {})); return; }
  let row = await find(`late-${late}`);
  same(row.tone, "warning");
  assert.match(row.body, /Collection is 4\d min late\. Driver Jack Turner\. No reason given yet/);
  await db.query("UPDATE trips SET planned_departure=planned_departure - INTERVAL 160 MINUTE WHERE id=?", [late]);
  row = await find(`late-${late}`);
  same(row.tone, "danger", "over an hour is urgent");
  assert.match(row.body, /3 h 2\d min late/);
  assert.ok((await bell()).some(item => item.alertKey === `late-${late}` && item.type === "danger"));
  ok(await driver("POST", "/shift/start", {}));
  ok(await driver("POST", `/jobs/${late}/late-reason`, { reason: "Traffic on M6" }));
  assert.match((await find(`late-${late}`)).body, /Reason: Traffic on M6/);
});

test("a new arrival time is news and never fills the list", async () => {
  for (const status of ["arrived_pickup", "loaded", "in_transit"]) await step(late, status);
  const before = (await list()).length;
  for (const mins of [60, 80, 100]) ok(await driver("PATCH", `/jobs/${late}/eta`, { eta: inMins(mins) }));
  assert.ok((await list()).length <= before + 1);
  same((await db.query("SELECT COUNT(*) AS n FROM control_room_alerts WHERE title LIKE 'Driver ETA%'"))[0][0].n, 0);
  assert.ok((await bell()).some(item => item.id.startsWith(`eta-${late}-`) && item.type === "info"));
});

test("a driver's message opens the chat and goes once somebody reads it", async () => {
  for (const body of ["Gate is closed", "What do I do?"]) ok(await driver("POST", "/messages", { body, tripId: late }));
  const row = await find("chat-1");
  same([row.links[0].to, row.type], ["/admin/drivers?chat=1", "Drivers"]);
  assert.match(row.body, /^2 unread\. Last: What do I do\?$/);
  same((await bell()).find(item => item.alertKey === "chat-1").chat, true);
  ok(await office("GET", "/admin/drivers/1/messages"));
  same(await find("chat-1"), undefined);
  assert.ok((await alerts()).closed.some(item => item.key === "chat-1"));
  ok(await driver("POST", "/messages", { body: "And now?" }));
  const again = await find("chat-1");
  same([again.body, again.handledBy], ["And now?", ""], "opens again as new");
  ok(await office("GET", "/admin/drivers/1/messages"));
});

test("a failed delivery is one row and goes when the job is cancelled", async () => {
  await step(late, "failed_delivery", { reason: "Customer closed" });
  const rows = (await list()).filter(row => row.links.some(link => link.to === `/admin/jobs/${late}`));
  same(rows.map(row => row.key), [`failed-${late}`]);
  assert.match(rows[0].body, /Customer closed/);
  ok(await handle(planner, `failed-${late}`));
  ok(await office("PATCH", `/jobs/${late}/status`, { status: "cancelled", reason: "New job made" }));
  same(await find(`failed-${late}`), undefined);
  same((await alerts()).closed.find(item => item.key === `failed-${late}`).handledBy, "Pia Planner");
});

test("a skipped drop waits for a decision about its goods; without goods it is closed with Done", async () => {
  const id = await job(-200, { driver_id: 1, vehicle_id: 4, ...override });
  await db.query("UPDATE trips SET dispatch_status='active', driver_job_status='in_transit', primary_drop_status='skipped', pickup_arrived_at=NOW(), actual_departure=NOW() WHERE id=?", [id]);
  await db.query("DELETE FROM job_goods WHERE trip_id=?", [id]);
  await db.query("INSERT INTO job_drop_outcomes (trip_id, driver_id, drop_key, outcome, notes, recorded_at) VALUES (?,1,'drop-1','failed','Gate locked',NOW())", [id]);
  const key = `drop-${id}-drop-1`;
  same([(await find(key)).canClose, /Gate locked/.test((await find(key)).body)], [true, true]);
  ok(await call(planner, "POST", `/admin/alerts/${key}/close`));
  same(await find(key), undefined);
  same(await find(key), undefined, "stays closed");
  same((await alerts()).closed.find(item => item.key === key).closedBy, "Pia Planner");
  same((await call(planner, "POST", `/admin/alerts/${key}/close`)).status, 404);
  await db.query("INSERT INTO job_goods (trip_id, line_no, description, load_point, unload_point) VALUES (?,1,'6 pallets','pickup','drop-1')", [id]);
  await db.query("UPDATE job_drop_outcomes SET recorded_at=NOW() + INTERVAL 1 MINUTE WHERE trip_id=?", [id]);
  same((await find(key)).canClose, false);
  same((await call(admin, "POST", `/admin/alerts/${key}/close`)).status, 409);
  await db.query("UPDATE job_goods SET resolution='yard' WHERE trip_id=?", [id]);
  same(await find(key), undefined);
  await db.query("UPDATE trips SET deleted_at=NOW() WHERE id=?", [id]);
});

test("nothing is left out: 12 failed deliveries and 9 trucks with critical defects all show", async () => {
  for (let i = 1; i <= 12; i++) await db.query("INSERT INTO trips (trip_code, client_name, dispatch_status, driver_job_status, planned_departure) VALUES (?, 'C', 'blocked', 'failed_delivery', NOW())", [`FAIL-${i}`]);
  for (let i = 1; i <= 9; i++) {
    const [{ insertId }] = await db.query("INSERT INTO vehicles (registration_number, fleet_code, model_name, truck_type, status) VALUES (?, ?, 'DAF', 'Rigid', 'available')", [`ZZ${i}0TST`, `ZZ-${i}`]);
    await db.query("INSERT INTO defect_reports (vehicle_id, defect_type, description, severity, reported_by, status) VALUES (?,'Tyre','Cut','critical','x','open')", [insertId]);
  }
  const rows = await list();
  same([rows.filter(row => /FAIL-/.test(row.title)).length, rows.filter(row => /ZZ\d0TST/.test(row.title)).length], [12, 9]);
  same((await bell()).filter(item => item.alertKey).length, rows.length, "the bell has the same problems");
  await db.query("DELETE FROM trips WHERE trip_code LIKE 'FAIL-%'");
  await db.query("DELETE d FROM defect_reports d JOIN vehicles v ON v.id=d.vehicle_id WHERE v.registration_number LIKE 'ZZ%0TST'");
  await db.query("DELETE FROM vehicles WHERE registration_number LIKE 'ZZ%0TST'");
});

test("an overdue invoice shows without opening Billing first, with what is really owed, one row per customer", async () => {
  const add = (no, amount, status, due) => db.query("INSERT INTO invoices (invoice_no, client_name, amount_gbp, net_amount_gbp, vat_amount_gbp, issued_at, due_date, payment_status) VALUES (?, 'Slow Payer Ltd', ?, ?, 0, CURDATE() - INTERVAL 60 DAY, CURDATE() - INTERVAL ? DAY, ?)", [no, amount, amount, due, status]);
  const [{ insertId }] = await add("SP-1", 1200, "sent", 30);
  await db.query("INSERT INTO invoice_payments (invoice_id, payment_date, amount_gbp, payment_method, payment_reference) VALUES (?, CURDATE(), 700, 'bank_transfer', 'x')", [insertId]);
  await add("SP-2", 900, "draft", 30); await add("SP-3", 50, "sent", -5);
  const slow = async user => (await list(user)).filter(row => /Slow Payer/.test(row.title));
  let [row, ...more] = await slow();
  same(more, []);
  assert.match(row.body, /£500\.00 from SP-1, 30 days late/);
  same(row.links[0].to, `/admin/billing/${insertId}`);
  await add("SP-4", 100, "sent", 10);
  [row] = await slow();
  assert.match(row.body, /£600\.00 from 2 invoices, the oldest 30 days late/);
  same([(await slow(books)).length, (await slow(planner)).length, (await slow(workshop)).length], [1, 0, 0]);
  await db.query("DELETE FROM invoice_payments WHERE invoice_id=?", [insertId]);
  await db.query("DELETE FROM invoices WHERE invoice_no LIKE 'SP-%'");
});

test("each role gets only what it can open and do", async () => {
  await db.query("INSERT INTO trips (trip_code, client_name, dispatch_status, driver_job_status, planned_departure) VALUES ('ROLE-1', 'C', 'blocked', 'failed_delivery', NOW())");
  await db.query("UPDATE vehicles SET insurance_expiry=CURDATE() - INTERVAL 1 DAY WHERE id=5");
  await db.query("INSERT INTO users (name, email, password, role, approval_status) VALUES ('New Person','new@test.local','x','employee','pending')");
  const [boss, plan, fix] = [await list(), await list(planner), await list(workshop)];
  assert.ok(boss.some(row => /New Person wants a login/.test(row.title)) && !plan.some(row => /New Person/.test(row.title)));
  assert.ok(plan.some(row => /ROLE-1/.test(row.title)) && !fix.some(row => /ROLE-1/.test(row.title)));
  assert.ok(fix.some(row => row.key === "vehicle-5"));
  for (const [rows, pages] of [[plan, /^\/admin\/(jobs|trips|tracking|drivers)/], [fix, /^\/admin\/(vehicles|maintenance)/]]) for (const row of rows) for (const link of row.links) assert.match(link.to, pages, row.title);
  const hidden = boss.find(row => /ROLE-1/.test(row.title)).key;
  same((await handle(workshop, hidden)).status, 404, "cannot take what they cannot see");
  same((await call(null, "GET", "/admin/alerts")).status, 401);
  same((await call(planner, "GET", "/admin/notifications")).status, 403);
  await db.query("DELETE FROM trips WHERE trip_code='ROLE-1'"); await db.query("DELETE FROM users WHERE email='new@test.local'");
});

test("missed collections are one row; a longer list is open for everybody again", async () => {
  const add = code => db.query("INSERT INTO trips (trip_code, client_name, dispatch_status, planned_departure) VALUES (?, 'C', 'planned', NOW() - INTERVAL 2 DAY)", [code]);
  await add("MISS-1");
  ok(await handle(planner, "missed-jobs"));
  same((await find("missed-jobs")).handledBy, "Pia Planner");
  await add("MISS-2");
  const row = await find("missed-jobs");
  assert.match(row.body, /MISS-1.*MISS-2|MISS-2.*MISS-1/);
  same(row.handledBy, "");
  await db.query("DELETE FROM trips WHERE trip_code LIKE 'MISS-%'");
});

test("old saved alerts of the driver app are cleared, other ones close with Done", async () => {
  await db.query("INSERT INTO control_room_alerts (alert_code, module_name, severity, title, description, driver_id, alert_status) VALUES ('T-1','alerts','high','Defect reported, no truck known','Jack: tyre',1,'open')");
  const row = (await list()).find(item => /no truck known/.test(item.title));
  same(row.canClose, true);
  ok(await office("POST", `/admin/alerts/${row.key}/close`));
  same((await db.query("SELECT alert_status, owner_name FROM control_room_alerts WHERE alert_code='T-1'"))[0][0].alert_status, "resolved");
  assert.ok(!(await list()).some(item => item.key === row.key));
});

test("two people reading at the same moment get the same list", async () => {
  await db.query("DELETE FROM office_alerts");
  const [a, b] = await Promise.all([list(), list(second), list(planner), bell(), list(workshop), bell(second), list(books), bell()]);
  same(a.map(row => row.key).sort(), b.map(row => row.key).sort());
  same((await db.query("SELECT COUNT(*) AS n FROM office_alerts WHERE closed_at IS NULL"))[0][0].n, a.length);
});

test("Clean database takes the names out of the alerts too", async () => {
  await db.query("INSERT INTO trips (trip_code, client_name, dispatch_status, driver_job_status, planned_departure) VALUES ('CLEAN-1', 'Secret Client', 'blocked', 'failed_delivery', NOW())");
  await list();
  const [[trip]] = await db.query("SELECT id FROM trips WHERE trip_code='CLEAN-1'");
  const { applyPlan, buildPlan, ensureCleanupSchema } = require("../utils/dataCleanup");
  await ensureCleanupSchema(db);
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    await applyPlan(conn, await buildPlan(conn, { chosen: { jobs: [trip.id] } }), { actor: { name: "T" }, now: new Date(), everything: false });
    await conn.commit();
  } finally { conn.release(); }
  assert.ok(!JSON.stringify(await alerts()).includes("Secret Client"));
});

(async () => {
  await new Promise(resolve => httpServer.listening ? resolve() : httpServer.listen(0, resolve));
  base = `http://localhost:${httpServer.address().port}/api`;
  const [[{ password }]] = await db.query("SELECT password FROM users WHERE email='admin@test.local'");
  for (const [name, email, role, pages] of [["Second Admin", "admin2@test.local", "admin", null], ["Pia Planner", "planner@test.local", "employee", ["jobs", "trips", "tracking", "drivers", "alerts"]],
    ["Wes Workshop", "workshop@test.local", "employee", ["vehicles", "maintenance", "alerts"]], ["Bo Books", "books@test.local", "employee", ["billing", "finance", "alerts"]]]) {
    await db.query("INSERT INTO users (name, email, password, role, approval_status, access_modules) VALUES (?,?,?,?,'active',?)", [name, email, password, role, pages && JSON.stringify(pages)]);
  }
  [admin, second, planner, workshop, books, jack] = [await login("admin@test.local"), await login("admin2@test.local"), await login("planner@test.local"), await login("workshop@test.local"), await login("books@test.local"), await login("jack@test.local")];
  let failed = 0;
  for (const [name, run] of tests) {
    try { await run(); console.log(`ok    ${name}`); } catch (error) { failed++; console.log(`FAIL  ${name}\n${error.stack}`); }
  }
  console.log(failed ? `${failed} of ${tests.length} failed.` : `All ${tests.length} alert checks passed.`);
  process.exit(failed ? 1 : 0);
})().catch(error => { console.error(error); process.exit(1); });
