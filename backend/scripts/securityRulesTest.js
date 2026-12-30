// Checks, through the API, the protections found missing in the security test of 28 Dec 2026.
// Runs ONLY against a database whose name ends in "_test". Seed it first:
//   DB_NAME=AstraFleet_test node scripts/seedTestScenario.js
//   DB_NAME=AstraFleet_test node scripts/securityRulesTest.js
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

const PASSWORD = "Test@12345";
const dataUrl = (type, content) => `data:${type};base64,${Buffer.from(content).toString("base64")}`;
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const PDF = dataUrl("application/pdf", "%PDF-1.4\n");
const WORD = dataUrl("application/vnd.openxmlformats-officedocument.wordprocessingml.document", "PK\u0003\u0004word");
const HTML = "<!doctype html><h1>Sign in again</h1>";
const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);

let base;
// Each address is a separate person for the login limits (the server trusts one proxy in front of it).
async function call(user, method, path, body, address = "10.0.0.1", headers = {}) {
  const response = await fetch(base + path, {
    method,
    headers: {
      "content-type": "application/json", "x-forwarded-for": address,
      ...(user ? { "x-session-user-id": String(user.id), "x-session-token": user.sessionToken } : {}), ...headers
    },
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}
const tryLogin = (email, password, address) => call(null, "POST", "/auth/login", { email, password }, address);
const login = async (email) => (await tryLogin(email, PASSWORD, "10.0.0.1")).body;
const expect = (label, response, status) => {
  assert.equal(response.status, status, `${label}: expected ${status}, got ${response.status} ${JSON.stringify(response.body)}`);
  console.log(`ok  ${label}`);
  return response.body;
};
const together = (count, action) => Promise.race([
  Promise.all(Array.from({ length: count }, (_, index) => action(index))),
  new Promise((_, reject) => setTimeout(() => reject(new Error("the server froze")), 25000).unref())
]);

async function run() {
  await ensureComplianceSchema();
  await require("../controllers/authController").ensureEmployeeAuthSchema();
  await new Promise((resolve) => httpServer.listen(0, resolve));
  base = `http://127.0.0.1:${httpServer.address().port}/api`;
  const hash = await bcrypt.hash(PASSWORD, 10);
  await db.query("DELETE FROM users WHERE email LIKE 'sec-%@test.local'");
  for (const [name, role, modules] of [
    ["planner", "planner", ["jobs", "drivers", "vehicles", "maintenance"]],
    ["accounts", "finance", ["billing", "finance", "drivers"]],
    ["norole", null, ["drivers"]]
  ]) {
    await db.query(
      `INSERT INTO users (name, email, password, role, approval_status, workspace_role, access_modules) VALUES (?, ?, ?, 'employee', 'active', ?, ?)`,
      [`Sec ${name}`, `sec-${name}@test.local`, hash, role, JSON.stringify(modules)]
    );
  }
  const admin = await login("admin@test.local");
  const planner = await login("sec-planner@test.local");
  const accounts = await login("sec-accounts@test.local");
  const noRole = await login("sec-norole@test.local");
  const [[driverRow]] = await db.query("SELECT d.id, u.email FROM drivers d JOIN users u ON u.id=d.user_id ORDER BY d.id LIMIT 1");
  const driver = await login(driverRow.email);
  await call(admin, "GET", `/drivers/${driverRow.id}`);

  // Bank account and National Insurance number.
  await db.query("UPDATE drivers SET bank_sort_code='112233', bank_account_number='87654321', national_insurance='QQ123456C' WHERE id=?", [driverRow.id]);
  for (const [who, user, sees] of [["admin", admin, true], ["accounts", accounts, true], ["planner", planner, false], ["employee without a job role", noRole, false]]) {
    const profile = expect(`${who} opens the driver`, await call(user, "GET", `/drivers/${driverRow.id}`), 200);
    assert.equal(/87654321|112233|QQ123456C/.test(JSON.stringify(profile)), sees, `${who} ${sees ? "sees" : "must not see"} bank details`);
  }
  const edit = { full_name: "Bank Test", bank_account_number: "66666666", national_insurance: "AA000000A" };
  const stored = async () => (await db.query("SELECT bank_account_number AS bank, national_insurance AS ni FROM drivers WHERE id=?", [driverRow.id]))[0][0];
  expect("planner saves the driver", await call(planner, "PUT", `/drivers/${driverRow.id}`, edit), 200);
  assert.deepEqual({ ...(await stored()) }, { bank: "87654321", ni: "QQ123456C" }, "a planner cannot change bank details");
  expect("admin changes the bank account", await call(admin, "PUT", `/drivers/${driverRow.id}`, edit), 200);
  assert.equal((await stored()).bank, "66666666");
  const [[audit]] = await db.query("SELECT details FROM activity_logs WHERE module_key='drivers' AND action_key='update' ORDER BY id DESC LIMIT 1");
  const auditText = JSON.stringify(audit.details);
  assert.match(auditText, /bank_account_number/, "the change is in the activity report");
  assert.doesNotMatch(auditText, /66666666|87654321|QQ123456C/, "without the full number");

  // Files.
  const upload = (file, n) => call(planner, "POST", "/maintenance/jobs", {
    asset_type: "vehicle", vehicle_id: 1, service_type: "Full Service", status: "planned", due_date: day(300 + n), bill_attachment_data: file
  });
  let n = 0;
  for (const [name, file] of [
    ["web page", dataUrl("text/html", HTML)], ["web page named as a PDF", dataUrl("application/pdf", HTML)], ["web page starting like a photo", dataUrl("text/html", "GIF89a" + HTML)],
    ["SVG", dataUrl("image/svg+xml", "<svg xmlns='http://www.w3.org/2000/svg'><script>1</script></svg>")],
    ["program", dataUrl("application/x-msdownload", "MZ")], ["web link", "https://example.com/login"], ["script link", "javascript:alert(1)"]
  ]) expect(`${name} is refused`, await upload(file, n += 1), 400);
  for (const [name, file] of [["photo", PNG], ["PDF", PDF], ["Word file", WORD]]) {
    assert.ok((await upload(file, n += 1)).status < 300, `${name} is accepted`);
  }
  const expense = (receiptData) => call(driver, "POST", "/drivers/me/expenses", { expenseType: "parking", amount: 5, receiptData });
  expect("web page as a receipt is refused", await expense(dataUrl("text/html", HTML)), 400);
  expect("photo receipt is accepted", await expense(PNG), 201);
  expect("expense without a receipt is accepted", await expense(undefined), 201);

  // A damaged photo must not stop the server.
  for (const file of [dataUrl("image/jpeg", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 1, 2])), dataUrl("image/png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2])), PDF]) {
    const result = expect("damaged file is reported", await call(planner, "POST", "/maintenance/documents/extract", { attachmentData: file }), 200);
    assert.equal(result.status, "unreadable");
  }
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect("server still runs, and reads the next photo", await call(planner, "POST", "/maintenance/documents/extract", { attachmentData: PNG }), 200);

  // More saves at once than there are database connections.
  const checks = await together(30, (i) => call(planner, "POST", "/maintenance/compliance/daily-checks", {
    asset_id: "vehicle:1", check_date: day(0), driver_name: `Driver ${i}`, result: "nil_defect", declaration: true, signature: "DD"
  }));
  assert.ok(checks.every((response) => response.status === 201), "30 daily checks saved together");
  console.log("ok  30 daily checks saved together");

  // Defects and messages.
  const [[otherTruck]] = await db.query(
    `SELECT id FROM vehicles v WHERE NOT EXISTS (SELECT 1 FROM trips t WHERE t.vehicle_id=v.id AND t.driver_id=?)
       AND v.id <> COALESCE((SELECT assigned_vehicle_id FROM drivers WHERE id=?), 0) LIMIT 1`, [driverRow.id, driverRow.id]);
  expect("defect on another driver's truck is refused", await call(driver, "POST", "/drivers/me/defects", { vehicleId: otherTruck.id, severity: "critical", description: "test" }), 403);
  await db.query("UPDATE drivers SET assigned_vehicle_id=? WHERE id=?", [otherTruck.id, driverRow.id]);
  expect("defect on their own truck is saved", await call(driver, "POST", "/drivers/me/defects", { vehicleId: otherTruck.id, severity: "low", description: "test" }), 201);

  // Logout entries.
  const logouts = async () => (await db.query("SELECT COUNT(*) AS n FROM activity_logs WHERE action_key='logout'"))[0][0].n;
  const before = await logouts();
  await call(null, "POST", "/auth/logout", {}, "10.0.0.1", { "x-session-user-id": String(admin.id), "x-session-role": "admin" });
  assert.equal(await logouts(), before, "a logout without a login is not logged");
  await call(noRole, "POST", "/auth/logout", {}, "10.0.0.1", { "x-session-user-id": String(admin.id) });
  const [[lastLogout]] = await db.query("SELECT actor_user_id FROM activity_logs WHERE action_key='logout' ORDER BY id DESC LIMIT 1");
  assert.equal(await logouts(), before + 1);
  assert.equal(lastLogout.actor_user_id, noRole.id, "it names the person who really logged out");
  expect("the login is closed", await call(noRole, "GET", "/drivers"), 401);

  // Password guessing.
  const email = "sec-accounts@test.local";
  const guesses = await together(40, (i) => tryLogin(email, `wrong${i}`, "10.0.0.66"));
  assert.ok(guesses.filter((response) => response.status === 401).length <= 5, "at most 5 of 40 guesses sent together are checked");
  expect("the guesser is paused", await tryLogin(email, PASSWORD, "10.0.0.66"), 429);
  expect("the real person can still sign in", await tryLogin(email, PASSWORD, "10.0.0.7"), 200);
  const crowd = await together(60, () => tryLogin(driverRow.email, PASSWORD, "10.0.0.8"));
  assert.ok(crowd.some((response) => response.status === 200));
  expect("right passwords never lock an account", await tryLogin(driverRow.email, PASSWORD, "10.0.0.8"), 200);

  // Access requests.
  const request = (address, mail) => call(null, "POST", "/auth/employees/register", { name: "New Person", email: mail, password: PASSWORD, department: "jobs", jobTitle: "Clerk" }, address);
  const fresh = expect("access request", await request("10.0.0.9", "sec-new@test.local"), 201);
  const known = expect("access request with a known email", await request("10.0.0.9", "admin@test.local"), 201);
  assert.deepEqual(known, fresh, "the answer does not tell who has an account");
  assert.equal((await db.query("SELECT approval_status FROM users WHERE email='sec-new@test.local'"))[0][0].approval_status, "pending");
  expect("the known account is untouched", await tryLogin("admin@test.local", PASSWORD, "10.0.0.10"), 200);
  const spam = await together(20, (i) => request("10.0.0.11", `sec-spam${i}@test.local`));
  assert.equal(spam.filter((response) => response.status === 201).length, 10, "10 requests an hour from one address");

  console.log("Security rules passed.");
}

run()
  .catch((error) => { console.error(error.stack || error.message); process.exitCode = 1; })
  .finally(() => process.exit());
