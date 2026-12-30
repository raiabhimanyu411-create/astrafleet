// Finance: money in, supplier payments, wrong payments, holds and profit, end to end through the API.
// Runs ONLY against a database whose name ends in "_test" (npm test makes one). Postcodes and roads are made up here.
require("dotenv").config();
const assert = require("assert");
if (!/_test$/i.test(process.env.DB_NAME || "")) {
  console.error("Refusing to run: set DB_NAME to a database ending in _test.");
  process.exit(1);
}
const db = require("../db/connection");
const { httpServer } = require("../server");

let base, admin, books;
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
const why = { reason: "Typed by mistake", reasonCategory: "data_correction" };
const finance = async (user = admin) => ok(await call(user, "GET", "/admin/finance"));
const inRow = async id => (await finance()).collections.find(item => item.id === id);
const outRow = async id => (await finance()).payouts.find(item => item.id === id);
const invoice = async (extra = {}) => ok(await office("POST", "/admin/billing", {
  client_name: "Acme Ltd", net_amount_gbp: 100, vat_treatment: "standard", vat_rate: 20, issued_at: at(-40), due_date: at(10), payment_status: "sent", supply_date: at(-41),
  customer_address: "1 Road", supplier_name: "AstraFleet", supplier_address: "2 Road", service_description: "Haulage", supplier_vat_number: "GB123456789", ...extra
}), 201).id;
const detail = async id => ok(await office("GET", `/admin/billing/${id}`));
let refs = 0;
const pay = (id, amount_gbp, extra = {}) => office("POST", `/admin/billing/${id}/payments`, { payment_date: at(0), amount_gbp, payment_method: "bank_transfer", payment_reference: `BACS-${++refs}`, ...extra });
const mark = (id, payment_status) => office("PATCH", `/admin/billing/${id}/status`, { payment_status });
const edit = async (id, extra) => office("PUT", `/admin/billing/${id}`, { ...(await detail(id)).form, ...extra });
const bill = extra => office("POST", "/admin/finance/payouts", { payout_reference: `PAY-${++refs}`, vendor_name: "Shell", amount_gbp: 100, due_date: at(5), ...extra });
const billMark = (id, payout_status) => office("PATCH", `/admin/finance/payouts/${id}/status`, { payout_status });

test("both lists are complete, and a row shows what is still owed", async () => {
  const ids = []; for (let i = 0; i < 12; i++) ids.push(await invoice());
  for (let i = 0; i < 12; i++) ok(await bill(), 201);
  ok(await pay(ids[0], 50), 201);
  const page = await finance();
  assert.ok(ids.every(id => page.collections.some(item => item.id === id)) && page.payouts.length >= 12);
  const row = page.collections.find(item => item.id === ids[0]);
  same([row.amount, row.balance], ["£120.00", "£70.00"]);
});

test("the total of a paid invoice cannot hide money", async () => {
  const id = await invoice();
  ok(await pay(id, 120), 201);
  same((await inRow(id)).status, "paid");
  same((await edit(id, { net_amount_gbp: 10 })).status, 400, "below what was received");
  for (const status of ["draft", "sent", "hold"]) same((await mark(id, status)).status, 409, status);
  same(ok(await edit(id, { notes: "Checked" })).status, "paid", "other edits keep it paid");
  assert.match(ok(await edit(id, { net_amount_gbp: 500 })).message, /£480\.00 is still owed/);
  same([(await inRow(id)).status, (await inRow(id)).balance], ["pending", "£480.00"]);
  same(ok(await edit(id, { net_amount_gbp: 100 })).status, "paid", "back to the paid total");
});

test("an invoice marked paid before payments were recorded stays paid when it is edited", async () => {
  const id = await invoice();
  await db.query("UPDATE invoices SET payment_status='paid' WHERE id=?", [id]);
  same(ok(await edit(id, { notes: "Old one" })).status, "paid");
});

test("a wrong payment is removed with a reason and stays in the activity report", async () => {
  const id = await invoice({ due_date: at(-3) });
  ok(await pay(id, 120), 201);
  const [payment] = (await detail(id)).payments;
  const remove = body => office("DELETE", `/admin/billing/${id}/payments/${payment.id}`, body);
  same((await remove({})).status, 400);
  same((await call(books, "DELETE", `/admin/billing/${id}/payments/${payment.id}`, why)).status, 403);
  same((await office("DELETE", `/admin/billing/${await invoice()}/payments/${payment.id}`, why)).status, 404, "another invoice");
  ok(await remove(why));
  same((await remove(why)).status, 404, "only once");
  same([(await inRow(id)).status, (await inRow(id)).balance], ["overdue", "£120.00"]);
  const [[log]] = await db.query("SELECT details, reason FROM activity_logs WHERE action_key='payment_removed' AND entity_id=?", [String(id)]);
  assert.match(JSON.stringify(log), /BACS-/);
});

test("payment dates, drafts and holds", async () => {
  const id = await invoice();
  for (const payment_date of ["1990-01-01", "2026-02-31", at(2)]) same((await pay(id, 10, { payment_date })).status, 400, payment_date);
  same((await pay(id, 0.001)).status, 400);
  const draft = await invoice({ payment_status: "draft" });
  same((await pay(draft, 10)).status, 409, "a draft takes no payment");
  ok(await mark(id, "hold"));
  ok(await pay(id, 20), 201);
  same((await inRow(id)).status, "hold", "a part payment keeps the hold");
  ok(await mark(id, "release"));
  same((await inRow(id)).status, "pending");
  ok(await mark(draft, "hold")); ok(await mark(draft, "release"));
  same((await inRow(draft)).status, "draft", "a held draft is a draft again");
  const sent = await invoice(); ok(await mark(sent, "hold")); ok(await mark(sent, "release"));
  same((await inRow(sent)).status, "sent");
  same((await mark(sent, "release")).status, 409);
});

test("supplier payments: real amounts and dates, and a paid one is locked", async () => {
  for (const body of [{ amount_gbp: 0 }, { amount_gbp: -500 }, { amount_gbp: 0.001 }, { due_date: "0002-05-01" }, { due_date: "2206-05-01" }]) same((await bill(body)).status, 400, JSON.stringify(body));
  const reference = `LOCK-${++refs}`, id = ok(await bill({ payout_reference: reference, vendor_name: "Volvo", amount_gbp: 250 }), 201).id;
  const save = extra => office("PUT", `/admin/finance/payouts/${id}`, { payout_reference: reference, vendor_name: "Volvo", amount_gbp: 250, due_date: at(5), payout_status: "paid", ...extra });
  ok(await billMark(id, "paid"));
  assert.match((await outRow(id)).due, /^Paid /);
  for (const extra of [{ amount_gbp: 9 }, { vendor_name: "Other" }, { due_date: at(6) }, { payout_status: "hold" }]) same((await save(extra)).status, 409, JSON.stringify(extra));
  ok(await save({ notes: "Receipt filed" }));
  same((await office("DELETE", `/admin/finance/payouts/${id}`, why)).status, 409);
  ok(await billMark(id, "scheduled"));
  ok(await save({ amount_gbp: 260, payout_status: "scheduled" }));
  same([(await outRow(id)).amount, /^Due /.test((await outRow(id)).due)], ["£260.00", true]);
  ok(await office("DELETE", `/admin/finance/payouts/${id}`, why));
});

test("profit is without VAT, and a garage bill counts once", async () => {
  for (const table of ["invoice_payments", "invoices", "vendor_payouts", "driver_expenses", "maintenance_records", "trailer_maintenance_records"]) await db.query(`DELETE FROM ${table}`);
  const id = await invoice({ net_amount_gbp: 1000 });
  ok(await pay(id, 600), 201);
  const [[truck]] = await db.query("SELECT id FROM vehicles LIMIT 1"), [[driver]] = await db.query("SELECT id FROM drivers LIMIT 1");
  await db.query("INSERT INTO maintenance_records (vehicle_id, service_date, service_type, cost_gbp, garage_name) VALUES (?, CURDATE(), 'Repair', 80, 'Volvo Leeds')", [truck.id]);
  await db.query("INSERT INTO driver_expenses (driver_id, expense_type, amount_gbp) VALUES (?, 'toll', 20)", [driver.id]);
  const paid = async body => ok(await billMark(ok(await bill(body), 201).id, "paid"));
  await paid({ vendor_name: "volvo leeds", amount_gbp: 80 });
  await paid({ vendor_name: "Garage group", amount_gbp: 96, already_recorded: true });
  await paid({ vendor_name: "Insurer", amount_gbp: 50 });
  ok(await bill({ vendor_name: "Not paid yet", amount_gbp: 999 }), 201);
  const { profit } = await finance();
  same(profit, { received: "£500.00", drivers: "£20.00", repairs: "£80.00", suppliers: "£50.00", total: "£350.00", loss: false });
  same(ok(await office("GET", "/admin/overview")).stats.find(item => item.label === "Profit / loss").value, "£350.00");
});

(async () => {
  await new Promise(resolve => (httpServer.listening ? resolve() : httpServer.listen(0, resolve)));
  base = `http://127.0.0.1:${httpServer.address().port}/api`;
  admin = await login("admin@test.local");
  const [[{ password }]] = await db.query("SELECT password FROM users WHERE id=1");
  await db.query("INSERT INTO users (name,email,password,role,approval_status,workspace_role,access_modules) VALUES (?,?,?,?,?,?,?)", ["Books", "books@test.local", password, "employee", "active", "finance", JSON.stringify(["finance"])]);
  books = await login("books@test.local");
  let failed = 0;
  for (const [name, run] of tests) {
    try { await run(); console.log(`ok  ${name}`); }
    catch (error) { failed += 1; console.error(`FAIL ${name}\n${error.stack}`); }
  }
  process.exit(failed ? 1 : 0);
})().catch(error => { console.error(error); process.exit(1); });
