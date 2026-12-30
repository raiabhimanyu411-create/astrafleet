// One place for: which account a client name belongs to, whether it may be booked, and what it owes.
const db = require("../db/connection");
const { ensureJobGoodsSchema, sameName } = require("./jobGoods");

const cleanName = value => String(value || "").trim().replace(/\s+/g, " ");
const nameKey = value => cleanName(value).toLowerCase();

let namesReady = null;
function ensureFormerNames() {
  namesReady ||= (async () => {
    const [found] = await db.query("SHOW COLUMNS FROM customers LIKE 'former_names'");
    if (!found.length) await db.query("ALTER TABLE customers ADD COLUMN former_names TEXT DEFAULT NULL").catch(error => { if (error.code !== "ER_DUP_FIELDNAME") throw error; });
  })().catch(error => { namesReady = null; throw error; });
  return namesReady;
}
const formerNames = row => String(row.former_names || "").split("\n").filter(Boolean);

// The account with this name (case and spacing ignored), else the one that had it before it was renamed.
async function findCustomerByName(conn, name, exceptId = 0) {
  const clean = cleanName(name);
  if (!clean) return null;
  await ensureFormerNames();
  const [rows] = await conn.query(
    `SELECT id, company_name, account_status FROM customers
     WHERE LOWER(TRIM(REGEXP_REPLACE(company_name, '[[:space:]]+', ' '))) = LOWER(?) AND id <> ?
     ORDER BY account_status='active' DESC, id ASC LIMIT 1`,
    [clean, Number(exceptId) || 0]
  );
  if (rows.length) return rows[0];
  const [renamed] = await conn.query("SELECT id, company_name, account_status, former_names FROM customers WHERE former_names IS NOT NULL AND id <> ? ORDER BY id", [Number(exceptId) || 0]);
  return renamed.find(row => formerNames(row).some(old => sameName(old, clean))) || null;
}

// Why new work cannot be booked for these accounts, or null. already: accounts that are on the job, which may stay.
async function bookingBlock(conn, customerIds, already = []) {
  const kept = new Set(already.filter(Boolean).map(Number));
  const ids = [...new Set(customerIds.filter(Boolean).map(Number))].filter(id => !kept.has(id));
  if (!ids.length) return null;
  const [rows] = await conn.query("SELECT id, company_name, account_status FROM customers WHERE id IN (?)", [ids]);
  if (rows.length < ids.length) return { status: 400, body: { field: "client_name", message: "This customer account does not exist any more. Choose the customer again." } };
  const stopped = rows.find(row => row.account_status !== "active");
  return stopped ? {
    status: 409,
    body: { code: "CUSTOMER_NOT_ACTIVE", field: "client_name", message: `${stopped.company_name} is ${stopped.account_status}, so no new work can be booked. To book it, set the account to Active on the Customers page.` }
  } : null;
}

// What every account was billed and still owes, with its jobs. An invoice belongs to the client named on it: on a job
// with goods of several clients each has their own. Deleted invoices do not count; drafts are not owed yet.
async function customerLedgers(conn = db) {
  const { MONEY_SQL, ensureInvoiceTables, invoiceStatusLabel } = require("./invoiceRules");
  await ensureInvoiceTables();
  await ensureJobGoodsSchema();
  await ensureFormerNames();
  const [customers] = await conn.query("SELECT id, company_name, former_names FROM customers");
  const [trips] = await conn.query("SELECT id, customer_id, client_name, created_at, planned_departure FROM trips WHERE deleted_at IS NULL");
  const [lines] = await conn.query("SELECT g.trip_id, g.customer_id, g.client_name FROM job_goods g WHERE g.client_name IS NOT NULL");
  const [invoices] = await conn.query(
    `SELECT i.id, i.invoice_no, i.trip_id, i.client_name, i.amount_gbp, i.issued_at, i.due_date, i.payment_status, i.pod_verified, i.created_at,
            i.due_date < CURDATE() AS past_due, t.customer_id AS trip_customer_id, t.client_name AS trip_client,
            COALESCE(m.paid, 0) AS paid, COALESCE(m.credited, 0) AS credited
     FROM invoices i LEFT JOIN trips t ON t.id = i.trip_id LEFT JOIN ${MONEY_SQL} m ON m.invoice_id = i.id
     WHERE i.deleted_at IS NULL ORDER BY i.created_at DESC, i.id DESC`
  );
  const byName = new Map();
  for (const row of customers) for (const old of formerNames(row)) if (!byName.has(nameKey(old))) byName.set(nameKey(old), Number(row.id));
  for (const row of [...customers].reverse()) byName.set(nameKey(row.company_name), Number(row.id));
  const ledgers = new Map(customers.map(row => [Number(row.id), { jobs: new Set(), lastJobAt: null, invoices: [], billed: 0, outstanding: 0, overdue: 0 }]));
  const tripById = new Map(trips.map(row => [Number(row.id), row]));
  const linesOf = new Map();
  const addJob = (customerId, trip) => {
    const ledger = ledgers.get(Number(customerId));
    if (!ledger || !trip) return;
    ledger.jobs.add(Number(trip.id));
    if (!ledger.lastJobAt || trip.created_at > ledger.lastJobAt) ledger.lastJobAt = trip.created_at;
  };
  for (const trip of trips) addJob(trip.customer_id, trip);
  for (const line of lines) {
    addJob(line.customer_id, tripById.get(Number(line.trip_id)));
    linesOf.set(Number(line.trip_id), [...(linesOf.get(Number(line.trip_id)) || []), line]);
  }
  for (const invoice of invoices) {
    const goods = (linesOf.get(Number(invoice.trip_id)) || []).find(line => line.customer_id && sameName(line.client_name, invoice.client_name));
    const owner = (invoice.trip_customer_id && sameName(invoice.trip_client, invoice.client_name) && invoice.trip_customer_id)
      || goods?.customer_id || byName.get(nameKey(invoice.client_name)) || invoice.trip_customer_id;
    const ledger = ledgers.get(Number(owner));
    if (!ledger) continue;
    const amount = Number(invoice.amount_gbp || 0);
    const owed = ["paid", "draft"].includes(invoice.payment_status) ? 0 : Math.max(0, Math.round((amount - Number(invoice.paid) - Number(invoice.credited)) * 100) / 100);
    const late = owed > 0 && (invoice.payment_status === "overdue" || (Number(invoice.past_due) && ["sent", "pending"].includes(invoice.payment_status)));
    ledger.invoices.push({ ...invoice, owed, status: late ? "overdue" : invoice.payment_status, statusLabel: invoiceStatusLabel(late ? "overdue" : invoice.payment_status, { ...invoice, paid: Number(invoice.paid), credited: Number(invoice.credited), amount }) });
    if (invoice.payment_status !== "draft") ledger.billed += amount - Number(invoice.credited);
    ledger.outstanding += owed;
    if (late) ledger.overdue += owed;
  }
  for (const ledger of ledgers.values()) for (const key of ["billed", "outstanding", "overdue"]) ledger[key] = Math.round(ledger[key] * 100) / 100;
  return ledgers;
}

module.exports = { bookingBlock, cleanName, customerLedgers, ensureFormerNames, findCustomerByName, formerNames, sameName };
