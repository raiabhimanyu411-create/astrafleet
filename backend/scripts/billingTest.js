// Billing as an office uses it: one invoice for several jobs, sent invoices that stay as they are, credit notes, slips that
// are caught, who owes us, statements and VAT, end to end through the API.
// Runs ONLY against a database whose name ends in "_test" (npm test makes one).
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
const no = (res, status, pattern) => { same(res.status, status, JSON.stringify(res)); assert.match(JSON.stringify(res.body), pattern); return res.body; };
const inMins = mins => new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/London", dateStyle: "short", timeStyle: "short" }).format(new Date(Date.now() + mins * 60000)).replace(" ", "T");
async function job(client_name, price, days, extra = {}) {
  const start = days * 1440, created = ok(await office("POST", "/jobs", {
    client_name, pickup_address: "1 Road, Leicester LE1 1AA", drop_address: "2 Road, Birmingham B1 1AA", planned_departure: inMins(start - 300), loading_done_time: inMins(start - 240), calculated_arrival: inMins(start - 150),
    calculated_unload_end: inMins(start - 90), freight_amount: price, load_description: "Goods", stops: [], ...extra }));
  await db.query("UPDATE trips SET dispatch_status='completed', driver_job_status='delivered', primary_drop_status='completed', primary_drop_completed_at=? WHERE id=?", [`${at(days)} 12:00:00`, created.job.id]);
  return created.job.id;
}
const customer = (company_name, extra = {}) => office("POST", "/customers", { company_name, ...extra });
const billing = async () => ok(await office("GET", "/admin/billing"));
const row = async id => (await billing()).invoices.find(item => item.id === id);
const group = async client => (await billing()).readyToInvoice.find(item => item.client === client);
const detail = async id => ok(await office("GET", `/admin/billing/${id}`));
const fromJobs = (client, ids) => office("POST", "/admin/billing/from-jobs", { jobs: ids.map(tripId => ({ tripId, client })) });
const edit = async (id, extra) => office("PUT", `/admin/billing/${id}`, { ...(await detail(id)).form, ...extra });
const mark = (id, payment_status) => office("PATCH", `/admin/billing/${id}/status`, { payment_status });
const remove = id => office("DELETE", `/admin/billing/${id}`, why);
const credit = (id, amount_gbp, reason = "Damaged goods") => office("POST", `/admin/billing/${id}/credits`, { amount_gbp, reason });
let refs = 0;
const pay = (id, amount_gbp) => office("POST", `/admin/billing/${id}/payments`, { payment_date: at(0), amount_gbp, payment_method: "bank_transfer", payment_reference: `BACS-${++refs}` });
const make = (extra = {}) => office("POST", "/admin/billing", {
  client_name: "Alpha Foods Ltd", net_amount_gbp: 100, vat_treatment: "standard", vat_rate: 20, issued_at: at(0), due_date: at(14), payment_status: "sent", supply_date: at(-1),
  customer_address: "1 Road", supplier_name: "AstraFleet", supplier_address: "2 Road", service_description: "Haulage", supplier_vat_number: "GB123456789", ...extra });
const restore = async id => {
  const [[log]] = await db.query("SELECT id FROM activity_logs WHERE action_key='delete' AND entity_type='invoice' AND entity_id=? ORDER BY id DESC LIMIT 1", [String(id)]);
  return office("POST", `/admin/activity/${log.id}/restore`, {});
};
let week;

test("one invoice for a week of jobs, filled in from the customer", async () => {
  ok(await customer("Alpha Foods Ltd", { address: "1 Alpha St, Leeds LS1 1AA", billing_address: "Alpha Accounts, Leeds LS1 2AA", vat_number: "GB111111111", payment_terms_days: 14, phone: "0113 496 0001" }));
  ok(await customer("Bravo Timber"));
  const a = [await job("Alpha Foods Ltd", 600, -6), await job("Alpha Foods Ltd", 450, -5), await job("Alpha Foods Ltd", 300, -4)];
  const priceless = await job("Alpha Foods Ltd", null, -3), b = await job("Bravo Timber", 200, -3);
  const ready = await group("Alpha Foods Ltd");
  same([ready.jobs.length, ready.jobs[0].deliveredOn, ready.jobs[0].amountLabel, ready.jobs[3].amountLabel], [4, at(-6), "£600.00", "No price"]);
  no(await fromJobs("Alpha Foods Ltd", [a[0], priceless]), 400, /has no price/);
  no(await office("POST", "/admin/billing/from-jobs", { jobs: [{ tripId: a[0], client: "Alpha Foods Ltd" }, { tripId: b, client: "Bravo Timber" }] }), 400, /different customers/);
  no(await fromJobs("Alpha Foods Ltd", []), 400, /Tick/);
  week = ok(await fromJobs("Alpha Foods Ltd", a), 201);
  const seen = await detail(week.id);
  same([seen.netAmountFormatted, seen.amountFormatted, seen.customerAddress, seen.customerVatNumber, seen.form.due_date, seen.form.supply_date, seen.lines.length, seen.statusLabel],
    ["£1,350.00", "£1,620.00", "Alpha Accounts, Leeds LS1 2AA", "GB111111111", at(14), at(-4), 3, "Draft"]);
  same((await group("Alpha Foods Ltd")).jobs.map(item => item.tripId), [priceless], "billed jobs leave the list");
  no(await fromJobs("Alpha Foods Ltd", [a[1]]), 409, /already invoiced/);
  no(await make({ trip_id: a[2], confirmed: true }), 409, /already billed on invoice/);
  same((await row(week.id)).tripCode, "3 jobs");
  week.jobs = a;
});

test("a draft can be corrected line by line, extra charges too", async () => {
  const { form } = await detail(week.id);
  const lines = [...form.lines.slice(0, 2), { description: "Waiting time, 2 hours", net_amount_gbp: 80 }];
  no(await edit(week.id, { lines: [...lines, { trip_id: 999999, description: "x", net_amount_gbp: 1 }] }), 400, /Ready to invoice/);
  no(await edit(week.id, { lines: [] }), 400, /at least one line/);
  no(await edit(week.id, { lines: [{ ...lines[0], net_amount_gbp: 0 }] }), 400, /more than £0/);
  no(await edit(week.id, { lines: [lines[0], lines[0]] }), 400, /Ready to invoice/);
  ok(await edit(week.id, { lines }));
  same((await detail(week.id)).netAmountFormatted, "£1,130.00");
  assert.ok((await group("Alpha Foods Ltd")).jobs.some(item => item.tripId === week.jobs[2]), "the job taken off waits for an invoice again");
  ok(await edit(week.id, { lines: undefined, notes: "Checked" }));
  same((await detail(week.id)).lines.length, 3, "a save without lines keeps them");
});

test("a draft that misses something cannot go out by any button", async () => {
  no(await mark(week.id, "sent"), 400, /your company address/);
  no(await mark(week.id, "pending"), 400, /your company address/);
  no(await mark(week.id, "overdue"), 409, /not overdue yet/);
  no(await make({ payment_status: "overdue", confirmed: true }), 400, /not overdue yet/);
  ok(await edit(week.id, { supplier_address: "2 Yard Road, Derby", supplier_vat_number: "GB123456789" }));
  ok(await mark(week.id, "sent"));
  same((await row(week.id)).statusLabel, "Sent");
});

test("a sent invoice stays as it is", async () => {
  const { form } = await detail(week.id);
  for (const extra of [{ invoice_no: "XX-1" }, { client_name: "Bravo Timber" }, { vat_treatment: "zero", vat_rate: 0 }, { issued_at: at(-1) }, { customer_address: "Elsewhere" }, { service_description: "Other" }]) no(await edit(week.id, extra), 409, /has been sent/);
  ok(await edit(week.id, { lines: [{ ...form.lines[0], net_amount_gbp: 1 }] }));
  same((await detail(week.id)).amountFormatted, "£1,356.00", "lines of a sent invoice are not read");
  no(await edit(week.id, { payment_status: "draft" }), 409, /draft/); no(await mark(week.id, "draft"), 409, /draft/); no(await remove(week.id), 409, /stays in your records/);
  ok(await edit(week.id, { purchase_order_ref: "PO 77", notes: "PO came later", due_date: at(20) }));
  same((await detail(week.id)).purchaseOrderRef, "PO 77");
  const single = ok(await make({ net_amount_gbp: 333 }), 201).id;
  no(await edit(single, { net_amount_gbp: 334 }), 409, /amount/);
  await db.query("UPDATE invoices SET customer_address=NULL WHERE id=?", [single]);
  ok(await edit(single, { customer_address: "Added later" }), 200);
});

test("a short payment is closed with a credit note", async () => {
  no(await credit(week.id, 0), 400, /amount/); no(await credit(week.id, 20, ""), 400, /why/i); no(await credit(week.id, 5000), 400, /Only £1,356\.00/);
  ok(await pay(week.id, 1336), 201);
  same((await row(week.id)).statusLabel, "Part paid");
  assert.match(ok(await credit(week.id, 20), 201).message, /Nothing is owed/);
  const seen = await detail(week.id), listed = await row(week.id);
  same([seen.statusLabel, seen.balanceFormatted, seen.credits[0].number, seen.credits[0].net, seen.credits[0].vat, listed.balanceAmount], ["Paid", "£0.00", "CN-0001", "£16.67", "£3.33", "£0.00"]);
  no(await pay(week.id, 1), 400, /exceeds/); no(await credit(week.id, 1), 409, /Nothing is owed/);
  const remover = body => office("DELETE", `/admin/billing/${week.id}/credits/${seen.credits[0].id}`, body);
  no(await remover({}), 400, /reason/i);
  ok(await remover(why)); no(await remover(why), 404, /not found/i);
  same([(await detail(week.id)).balanceFormatted, (await row(week.id)).statusLabel], ["£20.00", "Part paid"]);
  ok(await credit(week.id, 20), 201);
  same((await detail(week.id)).credits[0].number, "CN-0002", "a credit note number is never reused");
});

test("a wrong invoice is credited in full, then the job is billed again, once", async () => {
  const id = await job("Bravo Timber", 500, -2);
  const first = ok(await fromJobs("Bravo Timber", [id]), 201).id;
  no(await credit(first, 10), 409, /still a draft/);
  ok(await edit(first, { customer_address: "9 Wood Lane", supplier_address: "2 Yard", supplier_vat_number: "GB123456789" })); ok(await mark(first, "sent"));
  ok(await credit(first, 600, "Wrong price"), 201);
  same((await row(first)).statusLabel, "Credited");
  const second = ok(await fromJobs("Bravo Timber", [id]), 201).id;
  no(await office("DELETE", `/admin/billing/${first}/credits/${(await detail(first)).credits[0].id}`, why), 409, /billed twice/);
  ok(await remove(second)); const third = ok(await fromJobs("Bravo Timber", [id]), 201).id;
  no(await restore(second), 409, /billed twice/);
  ok(await remove(third)); ok(await restore(second));
  no(await fromJobs("Bravo Timber", [id]), 409, /already invoiced/);
});

test("slips are shown first and can still be saved", async () => {
  const check = async (extra, pattern) => { const body = no(await make(extra), 409, pattern); same(body.code, "CHECK_FIRST"); return ok(await make({ ...extra, confirmed: true }), 201).id; };
  const next = ok(await office("GET", "/admin/billing/form-data")).nextInvoiceNo;
  same(next.startsWith("INV-"), true);
  ok(await make({ net_amount_gbp: 41 }), 201);
  await check({ net_amount_gbp: 41 }, /already has invoice .* same £49\.20/);
  await check({ client_name: "Alfa Foods", net_amount_gbp: 42 }, /Did you mean Alpha Foods Ltd/);
  no(await make({ net_amount_gbp: 43, invoice_no: "INV-90001" }), 409, /skips/);
  no(await make({ net_amount_gbp: 43, invoice_no: "BILL-1" }), 409, /new series/);
  no(await make({ net_amount_gbp: 43, invoice_no: "TEST", confirmed: true }), 400, /must end with a number/);
  const other = await job("Bravo Timber", 90, -2);
  no(await make({ trip_id: other }), 409, /is for Bravo Timber, not Alpha/);
  for (const extra of [{ issued_at: "2099-01-01", due_date: "2099-02-01" }, { supply_date: "0002-01-01" }, { issued_at: "0002-01-01", supply_date: "0001-01-01" }, { due_date: "2206-01-01" }]) no(await make({ ...extra, confirmed: true }), 400, /year/);
});

test("the form knows the delivery day of a job", async () => {
  const id = await job("Bravo Timber", 77, -9, { reference: "REF-9" });
  const trip = ok(await office("GET", "/admin/billing/form-data")).trips.find(item => item.id === id);
  same([trip.deliveredOn, trip.reference], [at(-9), "REF-9"]);
});

test("overdue follows the due date", async () => {
  const id = ok(await make({ net_amount_gbp: 61, issued_at: at(-40), due_date: at(-5), supply_date: at(-41), confirmed: true }), 201).id;
  same((await row(id)).statusLabel, "Overdue");
  ok(await edit(id, { due_date: at(10) }));
  same((await row(id)).statusLabel, "Sent", "more time was agreed");
  await db.query("UPDATE invoices SET payment_status='overdue' WHERE id=?", [id]);
  same((await row(id)).statusLabel, "Sent");
});

test("who owes us, the statement, and the same total everywhere", async () => {
  const late = ok(await make({ net_amount_gbp: 1000, issued_at: at(-50), due_date: at(-36), supply_date: at(-51), confirmed: true }), 201).id;
  ok(await pay(late, 200), 201); ok(await credit(late, 100), 201);
  const page = ok(await office("GET", "/admin/finance")), alpha = page.debtors.find(item => item.client === "Alpha Foods Ltd");
  same([alpha.late, alpha.daysLate, alpha.phone.replace(/\D/g, "").slice(-9)], ["£900.00", 36, "134960001"]);
  const total = page.debtors.reduce((sum, item) => sum + item.owedValue, 0), pounds = text => Number(text.replace(/[£,]/g, ""));
  same(Math.round(total * 100), Math.round(pounds(page.cashPosition[0].value) * 100));
  same((await billing()).amountSummary.find(item => item.label === "Outstanding").value, page.cashPosition[0].value);
  const statement = ok(await office("GET", `/admin/finance/statement?customer=${alpha.key}`));
  same([statement.owed, statement.late, statement.address], [alpha.owed, "£900.00", "Alpha Accounts, Leeds LS1 2AA"]);
  same(statement.ages.map(item => item.amount)[2], "£900.00");
  same(statement.invoices.find(item => item.id === late).credited, "£100.00");
  no(await office("GET", "/admin/finance/statement?customer=c999999"), 404, /owes nothing/);
  const list = ok(await office("GET", "/customers")), mine = (list.customers || list.rows || []).find(item => item.name === "Alpha Foods Ltd" || item.companyName === "Alpha Foods Ltd");
  if (mine) same([mine.outstandingValue, mine.overdueValue], [alpha.owedValue, alpha.lateValue], "Customers page");
});

test("VAT of a period: invoices sent, minus credit notes, no drafts", async () => {
  for (const table of ["invoice_payments", "invoice_credits", "invoice_lines", "invoices"]) await db.query(`DELETE FROM ${table}`);
  const sent = ok(await make({ net_amount_gbp: 1000, confirmed: true }), 201).id;
  ok(await make({ net_amount_gbp: 300, vat_treatment: "zero", vat_rate: 0, confirmed: true }), 201);
  ok(await make({ net_amount_gbp: 999, payment_status: "draft", confirmed: true }), 201);
  ok(await make({ net_amount_gbp: 50, issued_at: at(-100), supply_date: at(-100), due_date: at(-70), confirmed: true }), 201);
  ok(await credit(sent, 120), 201);
  const vat = ok(await office("GET", `/admin/finance/vat?from=${at(-30)}&to=${at(0)}`));
  same([vat.net, vat.vat, vat.rows.map(item => [item.label, item.vat])], ["£1,200.00", "£180.00", [["Standard rate 20%", "£200.00"], ["Zero-rated 0%", "£0.00"], ["Credit notes", "-£20.00"]]]);
  no(await office("GET", `/admin/finance/vat?from=${at(0)}&to=${at(-30)}`), 400, /before/);
  same((await call(books, "POST", `/admin/billing/${sent}/credits`, { amount_gbp: 1, reason: "no access" })).status, 403);
  same((await call(null, "GET", `/admin/finance/vat?from=${at(-30)}&to=${at(0)}`)).status, 401);
  ok(await credit(sent, 1080), 201);
  same(ok(await office("GET", "/admin/finance")).profit.received, "£0.00", "a credited invoice is not money received");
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
