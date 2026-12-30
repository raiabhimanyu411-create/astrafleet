// Activity Report: everything is recorded with old and new value, the record check finds changed rows, filters and sessions.
// Runs ONLY against a database whose name ends in "_test" (npm test makes one).
require("dotenv").config();
const assert = require("assert");
if (!/_test$/i.test(process.env.DB_NAME || "")) {
  console.error("Refusing to run: set DB_NAME to a database ending in _test.");
  process.exit(1);
}
const bcrypt = require("bcrypt");
const db = require("../db/connection");
const { httpServer } = require("../server");
const { describeActivity } = require("../utils/activityText");

const PASS = "Test@12345";
let base;
async function call(user, method, path, body) {
  const response = await fetch(base + path, {
    method, headers: { "content-type": "application/json", ...(user ? { "x-session-user-id": String(user.id), "x-session-token": user.sessionToken } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}
const ok = (res, status) => { assert.ok(status ? res.status === status : res.status < 300, JSON.stringify(res)); return res.body; };
const signIn = (email, password = PASS) => call(null, "POST", "/auth/login", { email, password });

async function run() {
  await new Promise(resolve => httpServer.listen(0, resolve));
  base = `http://127.0.0.1:${httpServer.address().port}/api`;
  await signIn("nobody@test.local", "typed-by-mistake");
  const hash = await bcrypt.hash(PASS, 4);
  await db.query("INSERT INTO users (name,email,password,role,approval_status) VALUES ('Act Admin','act-admin@test.local',?,'admin','active')", [hash]);
  await signIn("act-admin@test.local", "wrong");
  const admin = ok(await signIn("act-admin@test.local"));
  const office = (method, path, body) => call(admin, method, path, body);
  const report = async (query = "") => ok(await office("GET", `/admin/activity?${query}`));
  const newest = async (query = "") => (await report(query)).logs[0];
  const changed = (row, label) => row.changes.find(item => item.label === label);

  // Wrong passwords: known account by name, unknown one without what was typed.
  const wrong = (await report("kind=signin")).logs.filter(row => row.action === "login_failed");
  assert.deepEqual(wrong.map(row => row.text), ["Wrong password for Act Admin", "Wrong password for an unknown email"]);
  assert.ok(!JSON.stringify((await db.query("SELECT * FROM activity_logs"))[0]).includes("typed-by-mistake") && !JSON.stringify(wrong).includes("nobody@"));
  assert.equal((await report(`person=${admin.id}&kind=signin`)).logs.length, 2, "the wrong password and the sign-in of this person");

  // Settings, parts, routes, chat: recorded, with old and new.
  ok(await office("PUT", "/settings", { mpg: 9.5 }));
  let row = await newest();
  assert.equal(row.text, "Changed the settings");
  assert.equal(row.changes[0].label, "Fuel economy");
  assert.equal(row.changes[0].to, "9.5");
  const part = ok(await office("POST", "/maintenance/inventory", { part_name: "Air filter", stock_qty: 3, reorder_level: 1, unit_cost_gbp: 10 }), 201);
  ok(await office("PUT", `/maintenance/inventory/${part.id}`, { part_name: "Air filter", stock_qty: 8, reorder_level: 1, unit_cost_gbp: 10 }));
  row = await newest("area=maintenance");
  assert.equal(row.text, "Changed part Air filter");
  assert.deepEqual([row.changes.length, changed(row, "Stock").to], [1, "8"]);
  ok(await office("DELETE", `/maintenance/inventory/${part.id}`));
  assert.equal((await newest("kind=deleted")).text, "Deleted part Air filter");
  ok(await office("POST", "/admin/routes", { route_code: "ACT-1", origin_hub: "Leeds", destination_hub: "Derby", distance_km: 120 }), 201);
  assert.equal((await newest("kind=added")).text, "Added saved route ACT-1");
  const [[someDriver]] = await db.query("SELECT d.id, d.full_name, u.email FROM drivers d JOIN users u ON u.id=d.user_id LIMIT 1");
  ok(await office("POST", `/admin/drivers/${someDriver.id}/messages`, { body: "secret chat text" }), 201);
  row = await newest();
  assert.equal(row.text, `Sent a chat message to ${someDriver.full_name}`);
  assert.ok(!JSON.stringify(row).includes("secret chat text"));

  // The driver's own reports.
  const driver = ok(await signIn(someDriver.email));
  await call(driver, "POST", "/drivers/me/shift/end", {});
  ok(await call(driver, "POST", "/drivers/me/shift/start", {}));
  assert.equal((await newest("area=drivers")).text, "Started their shift");
  ok(await call(driver, "POST", "/drivers/me/expenses", { expenseType: "toll", amount: 12.5 }), 201);
  row = await newest("area=drivers");
  assert.deepEqual([row.actorName, row.text, row.facts.find(item => item.label === "Amount").value], [someDriver.full_name, "Sent an expense", "£12.50"]);

  await office("GET", "/customers");   // adds its columns, as on a server where the page was opened before
  // A job: status, edit and delete name the job and say what changed.
  const [[job]] = await db.query("SELECT id, trip_code FROM trips WHERE dispatch_status='planned' AND deleted_at IS NULL LIMIT 1");
  const before = (await report("area=jobs")).counts.all;
  ok(await office("PUT", `/jobs/${job.id}`, { special_instructions: "Ring the bell", reference: "REF-77" }));
  row = await newest("area=jobs");
  assert.equal(row.text, `Changed job ${job.trip_code}`);
  assert.deepEqual([changed(row, "Instructions").to, changed(row, "Reference").to], ["Ring the bell", "REF-77"]);
  ok(await office("PATCH", `/jobs/${job.id}/status`, { status: "cancelled", reason: "Customer rang" }));
  row = await newest("area=jobs");
  assert.equal(row.text, `Changed the status of job ${job.trip_code}`);
  assert.deepEqual([changed(row, "Status").from, changed(row, "Status").to, row.reason], ["Planned", "Cancelled", "Customer rang"]);
  assert.equal((await report("area=jobs")).counts.all, before + 2, "one entry for one change");
  assert.equal((await office("PATCH", `/jobs/${job.id}/status`, { status: "nonsense" })).status, 400);
  ok(await office("POST", `/jobs/${job.id}/delete`, { reason: "Entered twice", reasonCategory: "duplicate" }));
  row = await newest("kind=deleted");
  assert.deepEqual([row.text, row.canRestore, row.reasonCategory], [`Deleted job ${job.trip_code}`, true, "Duplicate"]);
  ok(await office("POST", `/admin/activity/${row.id}/restore`, {}));
  assert.equal((await report("kind=deleted")).logs.find(item => item.id === row.id).canRestore, false, "no Restore button once it is back");
  assert.equal((await newest("area=jobs")).text, `Brought back job ${job.trip_code}`);

  // Filters work on everything that was saved, not on the newest page only.
  await db.query("INSERT INTO activity_logs (actor_user_id,actor_name,actor_role,module_key,action_key,entity_type,entity_label,created_at) VALUES ?",
    [Array.from({ length: 350 }, (_, i) => [admin.id, "Act Admin", "admin", "customers", i ? "update" : "delete", "customer", i ? `Filler ${i}` : "Old Customer", "2026-01-05 10:00:00"])]);
  const wide = await report();
  assert.equal(wide.logs.length, 100);
  assert.ok(wide.total > 350);
  assert.ok((await report("kind=deleted")).logs.some(item => item.text === "Deleted customer Old Customer"));
  assert.equal((await report("from=2026-01-05&to=2026-01-05")).total, 350);
  assert.equal((await report("from=2026-01-05&to=2026-01-05&limit=1000")).logs.length, 350);
  assert.equal((await report("q=ring%20the%20bell")).total, 1);
  assert.equal((await report("q=100%25")).logs.filter(item => item.text.includes("Filler")).length, 0, "% is a letter here, not a wildcard");
  const sum = wide.counts;
  assert.equal(sum.signin + sum.added + sum.changed + sum.deleted, sum.all);
  assert.equal((await office("GET", "/admin/activity?from=2026-02-02&to=2026-01-01")).status, 400);
  assert.ok(wide.people.some(item => item.id === admin.id && item.role === "admin") && wide.people.some(item => item.role === "driver"));

  // The record check: untouched rows pass, a row edited in the database does not, nor does the one after a removed row.
  const recent = (await report("limit=1000&from=2026-01-06&views=1")).logs;
  assert.ok(recent.length > 10 && recent.every(item => item.check === "ok"), JSON.stringify(recent.filter(item => item.check !== "ok")));
  assert.equal((await report("from=2026-01-05&to=2026-01-05")).logs[0].check, "old");
  const checkOf = async id => (await report("limit=1000&views=1")).logs.find(item => item.id === id).check;
  const target = recent[4];
  await db.query("UPDATE activity_logs SET entity_label='Somebody else' WHERE id=?", [target.id]);
  assert.equal(await checkOf(target.id), "changed");
  const removed = recent[8], after = recent[7];
  await db.query("DELETE FROM activity_logs WHERE id=?", [removed.id]);
  assert.equal(await checkOf(after.id), "gap");
  // Many at the same moment still follow each other.
  await Promise.all(Array.from({ length: 20 }, () => office("GET", "/jobs")));
  const [links] = await db.query("SELECT previous_hash, COUNT(*) AS n FROM activity_logs WHERE hash_version=2 GROUP BY previous_hash HAVING n > 1");
  assert.equal(links.length, 0);

  // Sessions: filters, and a login that ran out is not active.
  await db.query("INSERT INTO user_sessions (user_id,session_token_hash,role,login_at,last_activity_at) VALUES (?,'x','admin',NOW()-INTERVAL 9 DAY,NOW()-INTERVAL 9 DAY + INTERVAL 30 MINUTE)", [admin.id]);
  const sessions = ok(await office("GET", `/admin/activity/sessions?person=${admin.id}`));
  assert.deepEqual(sessions.sessions.map(item => [item.state, item.minutes >= 0]), [["expired", true], ["active", true]]);
  assert.equal(sessions.sessions[0].minutes, 30);
  assert.equal(ok(await office("GET", "/admin/activity/sessions?q=nobody-like-this")).total, 0);
  assert.equal((await call(driver, "GET", "/admin/activity")).status, 403);
  assert.equal((await call(null, "GET", "/admin/activity/sessions")).status, 401);

  // Older shapes and values read well too, and secrets never show.
  const text = describeActivity({ module_key: "vehicles", action_key: "inline_update", entity_type: "vehicle", entity_label: "AB12CDE", details: { changes: { mot_expiry: { before: "2026-01-02", after: "2027-01-02T00:00:00.000Z" }, status: { before: "available", after: "maintenance" }, portal_password: { before: "a", after: "b" } } } });
  assert.equal(text.text, "Changed truck AB12CDE");
  assert.deepEqual(text.changes, [{ label: "MOT expiry", from: "02 Jan 2026", to: "02 Jan 2027" }, { label: "Status", from: "Available", to: "Maintenance" }, { label: "Portal password", from: null, to: "changed" }]);
  console.log("Activity report passed.");
}

run()
  .catch(error => { console.error(error.stack || error.message); process.exitCode = 1; })
  .finally(() => process.exit());
