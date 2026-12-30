// Office logins: add, correct, delete, access, passwords, and that nothing leaks once access is off.
// Runs ONLY against a database whose name ends in "_test" (npm test makes one).
require("dotenv").config();
const assert = require("assert");
if (!/_test$/i.test(process.env.DB_NAME || "")) {
  console.error("Refusing to run: set DB_NAME to a database ending in _test.");
  process.exit(1);
}
const EventEmitter = require("events");
const bcrypt = require("bcrypt");
const db = require("../db/connection");
const { httpServer } = require("../server");
const { getRealtimeServer } = require("../realtime");
const { alertsFor } = require("../utils/officeAlerts");

const PASS = "Test@12345";
let base;
async function call(user, method, path, body) {
  const response = await fetch(base + path, {
    method, headers: { "content-type": "application/json", ...(user ? { "x-session-user-id": String(user.id), "x-session-token": user.sessionToken } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}
const signIn = (email, password = PASS) => call(null, "POST", "/auth/login", { email, password });
const login = async (email, password) => ok(await signIn(email, password));
const ok = (res, status) => { assert.ok(status ? res.status === status : res.status < 300, JSON.stringify(res)); return res.body; };
const no = (res, status, words) => { assert.equal(res.status, status, JSON.stringify(res)); assert.match(res.body.message || res.body.error, words); };

// A connection as Socket.IO keeps it: a login token and the rooms it is in.
function connection(user, rooms) {
  const socket = Object.assign(new EventEmitter(), { id: `test-${user.id}-${Math.random()}`, handshake: { auth: { token: user.sessionToken } }, leave: room => socket.rooms.delete(room) });
  socket.rooms = new Set([socket.id, ...rooms]);
  getRealtimeServer().sockets.sockets.set(socket.id, socket);
  return { rooms: () => [...socket.rooms].filter(room => room !== socket.id).sort(), close: () => getRealtimeServer().sockets.sockets.delete(socket.id) };
}

async function run() {
  await new Promise(resolve => httpServer.listen(0, resolve));
  base = `http://127.0.0.1:${httpServer.address().port}/api`;
  await signIn("nobody@test.local");   // the server adds its columns at the first login
  await db.query("INSERT INTO users (name,email,password,role,approval_status) VALUES ('Emp Admin','emp-admin@test.local',?,'admin','active')", [await bcrypt.hash(PASS, 4)]);
  const admin = await login("emp-admin@test.local");
  const office = (method, path, body) => call(admin, method, `/admin/employees${path}`, body);
  const list = async () => ok(await office("GET", "")).employees;
  const find = async email => (await list()).find(row => row.email === email);
  const lastLog = async (action, id) => (await db.query("SELECT * FROM activity_logs WHERE module_key='employees' AND action_key=? AND entity_id=? ORDER BY id DESC LIMIT 1", [action, String(id)]))[0][0];
  const changesOf = row => (typeof row.details === "string" ? JSON.parse(row.details) : row.details).changes;

  // Access request form: the same limits as everywhere, nothing ends in a server error.
  const ask = extra => call(null, "POST", "/auth/employees/register", { name: "Rita Request", email: "rita@test.local", password: PASS, phone: "07911123456", department: "maintenance", jobTitle: "Workshop Clerk", ...extra });
  no(await ask({ name: "x".repeat(300) }), 400, /100 characters/);
  no(await ask({ phone: "0".repeat(60) }), 400, /too long/);
  no(await ask({ jobTitle: "x".repeat(200) }), 400, /120 characters/);
  no(await ask({ password: "        " }), 400, /at least 8/);
  no(await ask({ password: "short1" }), 400, /at least 8/);
  no(await ask({ department: "anything" }), 400, /work area/);
  ok(await ask({}), 201);
  const rita = await find("rita@test.local");
  assert.deepEqual([rita.approvalStatus, rita.department, rita.phone, rita.lastLogin], ["pending", "Maintenance", "07911 123456", null]);
  assert.equal((await lastLog("access_request", rita.id)).entity_label, "Rita Request");

  // The admin adds somebody: works at once with the pages of the role.
  const tom = { name: "Tom Manager", email: "tom@test.local", password: PASS, workspaceRole: "transport_manager" };
  no(await office("POST", "", { ...tom, workspaceRole: "" }), 400, /job role/);
  no(await office("POST", "", { ...tom, password: "12345" }), 400, /at least 8/);
  ok(await office("POST", "", tom), 201);
  no(await office("POST", "", { ...tom, name: "Second Tom" }), 409, /already has an account/);
  let user = await login("tom@test.local");
  let row = await find("tom@test.local");
  assert.ok(row.lastLogin && row.employeeCode && row.accessModules.includes("maintenance"));
  no(await call(user, "GET", "/admin/employees"), 403, /Admin/);
  no(await call(user, "POST", "/admin/employees", tom), 403, /Admin/);
  no(await call(user, "DELETE", `/admin/employees/${rita.id}`, { reason: "not allowed", reasonCategory: "other" }), 403, /Admin/);

  // Corrections, with the old and the new value in the activity report.
  ok(await office("PATCH", `/${row.id}`, { name: "Tom Smith", email: "tom.smith@test.local", phone: "07911 123456", department: "drivers", jobTitle: "Transport Manager" }));
  let entry = await lastLog("update", row.id);
  assert.equal(entry.entity_label, "Tom Smith");
  assert.deepEqual(changesOf(entry).name, { before: "Tom Manager", after: "Tom Smith" });
  assert.equal(changesOf(entry).department.after, "Driver Management");
  no(await office("PATCH", `/${row.id}`, { name: "Tom Smith", email: "rita@test.local" }), 409, /already has an account/);
  await login("tom.smith@test.local");

  // Own password: the current one is needed, other devices are signed out, wrong tries are paused.
  const other = await login("tom.smith@test.local");
  no(await call(user, "POST", "/auth/password", { currentPassword: "wrong", newPassword: "Better@12345" }), 400, /Current password/);
  no(await call(user, "POST", "/auth/password", { currentPassword: PASS, newPassword: "short" }), 400, /at least 8/);
  no(await call(user, "POST", "/auth/password", { currentPassword: PASS, newPassword: PASS }), 400, /not using now/);
  ok(await call(user, "POST", "/auth/password", { currentPassword: PASS, newPassword: "Better@12345" }));
  assert.equal((await call(other, "GET", "/auth/session")).status, 401);
  assert.equal((await call(user, "GET", "/auth/session")).status, 200);
  assert.equal((await call(null, "POST", "/auth/password", { currentPassword: PASS, newPassword: "Better@12345" })).status, 401);
  for (let i = 0; i < 5; i += 1) await call(user, "POST", "/auth/password", { currentPassword: "wrong", newPassword: "Another@12345" });
  no(await call(user, "POST", "/auth/password", { currentPassword: "Better@12345", newPassword: "Another@12345" }), 429, /Try again/);

  // Locked out after 5 wrong passwords; the admin's reset lets the person in at once.
  for (let i = 0; i < 5; i += 1) await signIn("tom.smith@test.local", "wrong");
  assert.equal((await signIn("tom.smith@test.local", "Better@12345")).status, 429);
  no(await office("POST", `/${row.id}/password`, { password: "         " }), 400, /at least 8/);
  ok(await office("POST", `/${row.id}/password`, { password: PASS }));
  user = await login("tom.smith@test.local");
  assert.equal((await lastLog("password_reset", row.id)).entity_label, "Tom Smith");

  // Live connections lose only what was taken away, at once.
  const live = connection(user, ["admin-chat", "admin-drivers", "admin-jobs", "driver-chat:1"]);
  ok(await office("PATCH", `/${row.id}/access`, { approvalStatus: "active", accessModules: ["jobs", "alerts", "vehicles"] }));
  assert.deepEqual(live.rooms(), ["admin-jobs"], "no driver chat without the Drivers page");
  entry = await lastLog("access_update", row.id);
  assert.equal(entry.entity_label, "Tom Smith");
  assert.equal(changesOf(entry).pages.after, "Jobs, Vehicles, Alerts");

  // An alert they took is free again once their access is off.
  await db.query("INSERT INTO vehicles (fleet_code, registration_number, model_name, truck_type, mot_expiry) VALUES ('EMP-T1','EM70ABC','DAF XF','tractor', CURDATE() - INTERVAL 5 DAY)");
  const mine = (await alertsFor({ id: admin.id, role: "admin" })).find(item => item.title.includes("EM70ABC") || item.body.includes("EM70ABC"));
  assert.ok(mine, "the truck without MOT is an alert");
  const held = async () => (await alertsFor({ id: admin.id, role: "admin" })).find(item => item.key === mine.key).handledBy;
  await require("../utils/officeAlerts").setHandled({ id: row.id, name: "Tom Smith", role: "employee", accessModules: ["vehicles", "alerts"], workspaceRole: "transport_manager" }, mine.key, true);
  assert.equal(await held(), "Tom Smith");
  ok(await office("PATCH", `/${row.id}/access`, { approvalStatus: "rejected", accessModules: ["jobs", "vehicles", "alerts"] }));
  assert.equal(await held(), "");
  assert.deepEqual(live.rooms(), [], "access off: no live events");
  live.close();
  assert.equal((await call(user, "GET", "/jobs")).status, 401);
  assert.equal(changesOf(await lastLog("access_update", row.id)).login_status.after, "Access Off");

  // Logging out ends the live connection too.
  ok(await office("PATCH", `/${row.id}/access`, { approvalStatus: "active", accessModules: ["drivers", "finance", "jobs"] }));
  user = await login("tom.smith@test.local");
  const second = connection(user, ["admin-chat"]);
  assert.deepEqual(second.rooms(), ["admin-chat"]);

  // Profit: only for roles that may see it, also on the Finance page; no role = no profit.
  assert.equal(ok(await call(user, "GET", "/admin/finance")).profit, null);
  ok(await office("PATCH", `/${row.id}/access`, { approvalStatus: "active", accessModules: ["finance", "jobs", "drivers"], workspaceRole: null }));
  assert.equal(ok(await call(user, "GET", "/admin/finance")).profit, null);
  assert.equal(ok(await call(user, "GET", "/settings")).margin_pct, undefined);
  ok(await office("PATCH", `/${row.id}/access`, { approvalStatus: "active", accessModules: ["finance", "jobs", "drivers"], workspaceRole: "finance" }));
  assert.ok(ok(await call(user, "GET", "/admin/finance")).profit.total);
  assert.ok(ok(await call(admin, "GET", "/admin/finance")).profit.total);
  ok(await call(user, "POST", "/auth/logout"));
  assert.deepEqual(second.rooms(), []);
  second.close();

  // Delete: with a reason, and the record of it stays.
  no(await office("DELETE", `/${rita.id}`, {}), 400, /reason/);
  ok(await office("DELETE", `/${rita.id}`, { reason: "Wrong person asked", reasonCategory: "other" }));
  assert.equal(await find("rita@test.local"), undefined);
  assert.equal((await lastLog("delete", rita.id)).entity_label, "Rita Request");
  assert.equal((await office("DELETE", `/${admin.id}`, { reason: "Not an employee", reasonCategory: "other" })).status, 404);
  assert.equal((await office("POST", `/${admin.id}/password`, { password: "Better@12345" })).status, 404);

  console.log("Employees passed.");
}

run()
  .catch(error => { console.error(error.stack || error.message); process.exitCode = 1; })
  .finally(() => process.exit());
