// Customers, end to end through the API: who owes what, who may see it, who may be booked, and which values are accepted.
// Runs ONLY against a database whose name ends in "_test" (npm test makes one). Postcodes and roads are made up here.
require("dotenv").config();
const assert = require("assert");
if (!/_test$/i.test(process.env.DB_NAME || "")) {
  console.error("Refusing to run: set DB_NAME to a database ending in _test.");
  process.exit(1);
}
const PLACES = { M171PG: [53.467, -2.32], B461AL: [52.523, -1.70], LS98AG: [53.77, -1.53], DE742TZ: [52.83, -1.31] };
const passOn = global.fetch;
const json = (status, body) => new Response(JSON.stringify(body), { status });
global.fetch = async (url, options) => {
  const text = String(url);
  if (text === "https://api.postcodes.io/postcodes") {
    return json(200, { status: 200, result: JSON.parse(options.body).postcodes.map(query => ({ query, result: PLACES[query] ? { latitude: PLACES[query][0], longitude: PLACES[query][1] } : null })) });
  }
  if (text.includes("api.postcodes.io")) {
    const code = decodeURIComponent(text.split("/").pop()).replace(/\s/g, "");
    return PLACES[code] ? json(200, { status: 200, result: { postcode: code, latitude: PLACES[code][0], longitude: PLACES[code][1] } }) : json(404, { status: 404 });
  }
  if (text.includes("router.project-osrm.org")) {
    const legs = text.split("/driving/")[1].split("?")[0].split(";").slice(1).map(() => ({ distance: 80467, duration: 3600 }));
    return json(200, { routes: [{ distance: 80467 * legs.length, duration: 3600 * legs.length, legs, geometry: { coordinates: [[-2.32, 53.467], [-1.7, 52.523]] } }] });
  }
  return passOn(url, options);
};

const db = require("../db/connection");
const { httpServer } = require("../server");
const { addWallMinutes, ukNowDateTimeKey } = require("../utils/jobDateTimes");

const A = "Trafford Park, Manchester M17 1PG", B = "Hams Hall, Birmingham B46 1AL", C = "Unit 1, Leeds LS9 8AG", D = "Unit 4, Derby DE74 2TZ";
const inMins = mins => addWallMinutes(ukNowDateTimeKey(), mins);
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
const asPlanner = path => ({ get: () => call(planner, "GET", path), patch: body => call(planner, "PATCH", path, body), put: body => call(planner, "PUT", path, body) });
const jobBody = extra => ({
  pickup_address: A, drop_address: B, planned_departure: inMins(3000), loading_done_time: inMins(3060), calculated_arrival: inMins(3150),
  calculated_unload_end: inMins(3210), freight_amount: 100, stops: [], ...extra
});
const book = extra => office("POST", "/jobs", jobBody(extra));
const add = (name, extra = {}) => office("POST", "/customers", { company_name: name, ...extra });
const customer = async (name, extra) => ok(await add(name, extra), 201).customer.id;
const row = async id => ok(await office("GET", "/customers")).customers.find(item => item.id === id);
const page = async id => ok(await office("GET", `/customers/${id}`));
let invoiceNo = 0;
async function invoice(tripId, client, amount, status, { due = 20, paid = 0 } = {}) {
  const [{ insertId }] = await db.query(
    "INSERT INTO invoices (invoice_no, trip_id, client_name, amount_gbp, issued_at, due_date, payment_status) VALUES (?,?,?,?,CURDATE()-INTERVAL 40 DAY,CURDATE()+INTERVAL ? DAY,?)",
    [`CT-${++invoiceNo}`, tripId, client, amount, due, status]);
  if (paid) await db.query("INSERT INTO invoice_payments SET ?", [{ invoice_id: insertId, amount_gbp: paid, payment_date: inMins(0).slice(0, 10), payment_reference: "BACS" }]);
  return insertId;
}
const line = (description, price, client) => ({ description, load_at: "pickup", unload_at: "drop-1", price_gbp: price, ...(client ? { client_name: client } : {}) });

test("each client on a shared job has their own invoices, jobs and balance", async () => {
  const one = await customer("Alpha Ltd"), two = await customer("Beta Ltd");
  const trip = ok(await book({ customer_id: one, goods: [line("5 pallets tiles", 300), line("3 pallets paper", 900, "beta  ltd")] }), 201).job.id;
  await invoice(trip, "Alpha Ltd", 300, "sent", { paid: 200 });
  await invoice(trip, "Beta Ltd", 900, "sent", { due: -5 });
  await invoice(null, "Beta Ltd", 50, "sent");
  await invoice(trip, "Alpha Ltd", 70, "draft");
  const gone = await invoice(trip, "Alpha Ltd", 999, "sent");
  await db.query("UPDATE invoices SET deleted_at=NOW() WHERE id=?", [gone]);
  const a = await row(one), b = await row(two);
  same([a.totalTrips, a.billedValue, a.outstandingValue, a.overdueValue], [1, 300, 100, 0], "part payment, draft and deleted");
  same([b.totalTrips, b.billedValue, b.outstandingValue, b.overdueValue], [1, 950, 950, 900], "other client and an invoice without a job");
  const list = (await page(two));
  same([list.trips.length, list.trips[0].freight, list.invoices.length, list.invoices.filter(item => item.status === "overdue").length], [1, "£900.00", 2, 1], "page of the client on the goods");
  assert.match(list.trips[0].lane, /Trafford Park.*→.*Hams Hall/);
  await db.query("UPDATE trips SET deleted_at=NOW() WHERE id=?", [trip]);
  same([(await page(one)).totalJobs, (await row(two)).totalTrips], [0, 0], "deleted job");
  await db.query("UPDATE trips SET deleted_at=NULL WHERE id=?", [trip]);
  const refused = await call(admin, "DELETE", `/customers/${two}/permanent`, { reason: "added by mistake" });
  same([refused.status, refused.body.code], [409, "CUSTOMER_HAS_HISTORY"], "a client on goods cannot be deleted");
});

test("roles without prices get no amounts and cannot change them", async () => {
  const id = await customer("Gamma Ltd", { credit_limit_gbp: 700, rate_contract: "£2 a mile" });
  await invoice(null, "Gamma Ltd", 1234.5, "sent");
  for (const path of ["/customers", `/customers/${id}`]) {
    const body = ok(await asPlanner(path).get());
    same(body.showMoney, false, path);
    assert.ok(!/£|1234|1,234|billed|outstanding|overdue|creditLimit|rateContract|2 a mile/i.test(JSON.stringify(body)), `amounts sent on ${path}: ${JSON.stringify(body).slice(0, 600)}`);
  }
  same((await asPlanner(`/customers/${id}/inline`).patch({ creditLimitGbp: 9 })).status, 403, "credit limit in the panel");
  ok(await asPlanner(`/customers/${id}`).put({ company_name: "Gamma Ltd", phone: "07911 123456" }));
  const [[saved]] = await db.query("SELECT credit_limit_gbp, rate_contract FROM customers WHERE id=?", [id]);
  same([Number(saved.credit_limit_gbp), saved.rate_contract], [700, "£2 a mile"], "kept when they save the page");
  const form = ok(await asPlanner("/jobs/form-data").get()).customers.find(item => item.id === id);
  same([form.over_limit, form.credit_limit_gbp, form.owed_gbp], [true, undefined, undefined], "warning without amounts");
  const full = ok(await office("GET", "/jobs/form-data")).customers.find(item => item.id === id);
  same([full.over_limit, full.credit_limit_gbp, full.owed_gbp], [true, 700, 1234.5], "warning with amounts");
  ok(await book({ customer_id: id, freight_amount: 5000 }), 201);
});

test("suspended and closed customers get no new work, jobs they already have can still be changed", async () => {
  const id = await customer("Delta Ltd"), other = await customer("Echo Ltd");
  const old = ok(await book({ customer_id: id }), 201).job.id;
  const free = ok(await book({ customer_id: other }), 201).job.id;
  for (const status of ["suspended", "closed"]) {
    ok(await office("PATCH", `/customers/${id}/status`, { account_status: status }));
    for (const extra of [{ customer_id: id }, { client_name: "delta  LTD" }, { customer_id: other, goods: [line("2 pallets", 50, "Delta Ltd")] }]) {
      const refused = await book(extra);
      same([refused.status, refused.body.field], [409, "client_name"], JSON.stringify([status, extra, refused.body]));
      assert.match(refused.body.message, new RegExp(`Delta Ltd is ${status}`));
    }
    same((await office("PUT", `/jobs/${free}`, jobBody({ customer_id: id }))).status, 409, "moving a job to them");
    ok(await office("PUT", `/jobs/${old}`, jobBody({ customer_id: id, special_instructions: "Ring the bell" })));
  }
  same((await book({ customer_id: 99999, client_name: "Ghost" })).status, 400, "unknown account");
  ok(await office("PATCH", `/customers/${id}/status`, { account_status: "active" }));
  ok(await book({ customer_id: id }), 201);
});

test("no double companies, and the old name still finds the account after a rename", async () => {
  const id = await customer("  Foxtrot   Ltd ");
  same((await row(id)).companyName, "Foxtrot Ltd", "spaces tidied");
  same([(await add("foxtrot ltd")).status, (await add("   ")).status], [409, 400], "double and empty name");
  const both = await Promise.all([add("Golf Ltd"), add("Golf Ltd")]);
  same(both.map(item => item.status).sort(), [201, 409], "two saves at the same moment");
  const golf = both.find(item => item.status === 201).body.customer.id;
  same((await office("PATCH", `/customers/${golf}/inline`, { companyName: "FOXTROT LTD" })).status, 409, "rename to a taken name");
  await invoice(null, "Foxtrot Ltd", 80, "sent");
  ok(await office("PATCH", `/customers/${id}/inline`, { companyName: "Foxtrot Group" }));
  const trip = ok(await book({ client_name: "Foxtrot Ltd" }), 201).job.id;
  const [[saved]] = await db.query("SELECT customer_id FROM trips WHERE id=?", [trip]);
  same([saved.customer_id, (await row(id)).outstandingValue, (await add("Foxtrot Ltd")).status], [id, 80, 409], "old name");
});

test("wrong values are refused everywhere and nothing is saved", async () => {
  const id = await customer("Hotel Ltd", { email: "a@hotel.co.uk", credit_limit_gbp: 0 });
  const bad = { email: ["abc"], paymentTermsDays: [-5, 0, "", "abc", 1.5], creditLimitGbp: [-1, "abc"], status: ["gone"], companyName: ["", "  ", "Z".repeat(300)] };
  const names = { paymentTermsDays: "payment_terms_days", creditLimitGbp: "credit_limit_gbp", companyName: "company_name", status: "account_status" };
  for (const [field, values] of Object.entries(bad)) for (const value of values) {
    const refused = await office("PATCH", `/customers/${id}/inline`, { [field]: value });
    same(refused.status, 400, `${field} ${value}: ${JSON.stringify(refused.body)}`);
    assert.ok(refused.body.message);
    if (value === "" || value === 0) continue; // on the forms an empty choice means the default
    same((await office("PUT", `/customers/${id}`, { company_name: "Hotel Ltd", [names[field] || field]: value })).status, 400, `PUT ${field} ${value}`);
    if (field !== "status") same((await add("New one", { [names[field] || field]: value })).status, 400, `POST ${field} ${value}`);
  }
  const now = await row(id);
  same([now.companyName, now.email, now.paymentTermsDays, Number(now.creditLimitRaw), now.status], ["Hotel Ltd", "a@hotel.co.uk", 30, 0, "active"], "unchanged");
});

test("the billing address follows the company address until it has its own", async () => {
  const id = await customer("India Ltd", { address: "1 Old Road", billing_address: "1 Old Road" });
  const billing = async () => (await db.query("SELECT address, billing_address FROM customers WHERE id=?", [id]))[0][0];
  same((await billing()).billing_address, null, "a copy is not stored");
  await db.query("UPDATE customers SET billing_address='1 Old Road' WHERE id=?", [id]); // as the old form saved it
  const shown = await page(id);
  same(shown.billingAddress, "", "shown as empty");
  ok(await office("PUT", `/customers/${id}`, { company_name: "India Ltd", address: "9 New Road", billing_address: shown.billingAddress }));
  same({ ...(await billing()) }, { address: "9 New Road", billing_address: null }, "old copy gone");
  ok(await office("PATCH", `/customers/${id}/inline`, { billingAddress: "PO Box 5" }));
  ok(await office("PATCH", `/customers/${id}/inline`, { address: "10 New Road" }));
  same({ ...(await billing()) }, { address: "10 New Road", billing_address: "PO Box 5" }, "own billing address stays");
});

(async () => {
  await new Promise(resolve => (httpServer.listening ? resolve() : httpServer.listen(0, resolve)));
  base = `http://127.0.0.1:${httpServer.address().port}/api`;
  admin = await login("admin@test.local");
  const [[{ password }]] = await db.query("SELECT password FROM users WHERE id=1");
  await db.query("INSERT INTO users (name,email,password,role,approval_status,workspace_role,access_modules) VALUES (?,?,?,?,?,?,?)", ["Planner", "planner@test.local", password, "employee", "active", "planner", JSON.stringify(["customers", "jobs"])]);
  planner = await login("planner@test.local");
  let failed = 0;
  for (const [name, run] of tests) {
    try { await run(); console.log(`ok  ${name}`); }
    catch (error) { failed += 1; console.error(`FAIL ${name}\n${error.stack}`); }
  }
  process.exit(failed ? 1 : 0);
})().catch(error => { console.error(error); process.exit(1); });
