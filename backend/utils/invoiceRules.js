// Rules of a customer invoice, shared by Billing, Finance, Customers and the dashboards (test: scripts/billingTest.js):
// its job lines and credit notes, what is still owed, when it is locked, and what to check before saving.
const db = require("../db/connection");
const { findCustomerByName, sameName } = require("./customerAccounts");
const { isDate, pounds, show, yearsFrom } = require("./financeMoney");
const { ukDateKey } = require("./maintenanceDates");

let tablesReady = null;
function ensureInvoiceTables() {
  tablesReady ||= (async () => {
    // One row per job (or extra charge) on an invoice made from "Ready to invoice". An invoice without rows here is
    // the older kind: one job (invoices.trip_id) or none, with its description and amount on the invoice itself.
    await db.query(`CREATE TABLE IF NOT EXISTS invoice_lines (
      id INT AUTO_INCREMENT PRIMARY KEY, invoice_id INT NOT NULL, line_no INT NOT NULL DEFAULT 1, trip_id INT DEFAULT NULL,
      client_name VARCHAR(160) DEFAULT NULL, supply_date DATE DEFAULT NULL, description VARCHAR(500) NOT NULL, net_amount_gbp DECIMAL(12,2) NOT NULL,
      INDEX idx_invoice_lines_trip (trip_id),
      CONSTRAINT fk_invoice_lines_invoice FOREIGN KEY (invoice_id) REFERENCES invoices (id) ON DELETE CASCADE,
      CONSTRAINT fk_invoice_lines_trip FOREIGN KEY (trip_id) REFERENCES trips (id) ON DELETE SET NULL) ENGINE=InnoDB`);
    // A credit note lowers what a customer owes on a sent invoice. A removed one stays here, so its number is never reused.
    await db.query(`CREATE TABLE IF NOT EXISTS invoice_credits (
      id INT AUTO_INCREMENT PRIMARY KEY, invoice_id INT NOT NULL, credit_no VARCHAR(40) NOT NULL UNIQUE, credit_date DATE NOT NULL,
      reason VARCHAR(255) NOT NULL, net_amount_gbp DECIMAL(12,2) NOT NULL, vat_amount_gbp DECIMAL(12,2) NOT NULL, amount_gbp DECIMAL(12,2) NOT NULL,
      created_by VARCHAR(120) DEFAULT NULL, created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, removed_at DATETIME DEFAULT NULL,
      INDEX idx_invoice_credits_invoice (invoice_id),
      CONSTRAINT fk_invoice_credits_invoice FOREIGN KEY (invoice_id) REFERENCES invoices (id) ON DELETE CASCADE) ENGINE=InnoDB`);
  })().catch(error => { tablesReady = null; throw error; });
  return tablesReady;
}

// "LEFT JOIN ${MONEY_SQL} m ON m.invoice_id=i.id": paid = money received, credited = credit notes, settled = both.
const MONEY_SQL = `(SELECT invoice_id, SUM(paid) AS paid, SUM(credited) AS credited, SUM(paid) + SUM(credited) AS settled, MAX(has_payment) AS has_payment
  FROM (SELECT invoice_id, amount_gbp AS paid, 0 AS credited, 1 AS has_payment FROM invoice_payments
        UNION ALL SELECT invoice_id, 0, amount_gbp, 0 FROM invoice_credits WHERE removed_at IS NULL) money
  GROUP BY invoice_id)`;

// Live invoices with each of their jobs. An invoice credited in full no longer bills its jobs: they can be invoiced again.
const BILLED_JOBS_SQL = `(SELECT i.id, i.invoice_no, x.trip_id, x.client_name
  FROM (SELECT id AS invoice_id, trip_id, client_name FROM invoices v WHERE trip_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM invoice_lines n WHERE n.invoice_id=v.id)
        UNION ALL SELECT invoice_id, trip_id, client_name FROM invoice_lines WHERE trip_id IS NOT NULL) x
  JOIN invoices i ON i.id=x.invoice_id AND i.deleted_at IS NULL
  LEFT JOIN (SELECT invoice_id, SUM(amount_gbp) AS total FROM invoice_credits WHERE removed_at IS NULL GROUP BY invoice_id) c ON c.invoice_id=i.id
  WHERE COALESCE(c.total, 0) = 0 OR c.total + 0.009 < i.amount_gbp)`;

async function moneyOn(conn, invoiceId) {
  const [[row]] = await conn.query(`SELECT m.paid, m.credited FROM ${MONEY_SQL} m WHERE m.invoice_id=?`, [invoiceId]);
  const paid = pounds(row?.paid), credited = pounds(row?.credited);
  return { paid, credited, settled: pounds(paid + credited) };
}

// Once the customer has it, an invoice is a tax document: it is corrected with a credit note, not by changing it.
const isLocked = invoice => invoice.payment_status !== "draft" && !(invoice.payment_status === "hold" && invoice.held_from === "draft");

// The word the office sees. "pending" is an older name for sent; a part payment sets it too.
function invoiceStatusLabel(status, { paid = 0, credited = 0, amount = 0 } = {}) {
  if (status === "paid") return credited > 0 && credited + 0.009 >= amount ? "Credited" : "Paid";
  if (status === "sent" || status === "pending") return paid > 0 ? "Part paid" : "Sent";
  return { draft: "Draft", overdue: "Overdue", hold: "On hold" }[status] || status;
}

const LOCKED_FIELDS = [
  ["invoice_no", "number"], ["client_name", "customer"], ["net_amount_gbp", "amount"], ["vat_treatment", "VAT"], ["trip_id", "job"], ["issued_at", "issued date"],
  ["supply_date", "supply date"], ["customer_address", "customer address"], ["customer_vat_number", "customer VAT number"], ["supplier_name", "supplier name"],
  ["supplier_address", "supplier address"], ["supplier_vat_number", "supplier VAT number"], ["service_description", "description"], ["bank_details", "bank details"]
];
const tidy = value => String(value ?? "").trim().replace(/\r\n/g, "\n");
// before / after: the same keys, dates as YYYY-MM-DD. A box that was empty may still be filled in.
function lockedChange(before, after) {
  const changed = LOCKED_FIELDS.find(([key]) => {
    if (!tidy(before[key])) return false;
    if (key === "net_amount_gbp") return Math.abs(Number(before[key]) - Number(after[key])) > 0.009;
    return tidy(before[key]).toUpperCase() !== tidy(after[key]).toUpperCase();
  });
  return changed ? { field: changed[0], message: `This invoice has been sent, so its ${changed[1]} cannot be changed. To correct it, give a credit note and make a new invoice.` } : null;
}

// changed: only dates the user has just typed are checked, so an old invoice can still be saved.
function invoiceDateIssue({ issued_at, supply_date, due_date }, changed = () => true) {
  const today = ukDateKey();
  for (const [field, value, what] of [["issued_at", issued_at, "issued"], ["supply_date", supply_date, "supply"], ["due_date", due_date, "due"]]) {
    if (value && changed(field) && !isDate(value)) return { field, message: `Enter the ${what} date as a real date.` };
  }
  const monthAhead = new Date(Date.now() + 31 * 86400000).toISOString().slice(0, 10);
  if (issued_at && changed("issued_at") && (issued_at > monthAhead || issued_at < yearsFrom(today, -2))) return { field: "issued_at", message: "Check the year of the issued date. It can be up to 31 days ahead and up to 2 years back." };
  if (supply_date && changed("supply_date") && supply_date < yearsFrom(today, -4)) return { field: "supply_date", message: "Check the year of the supply date. It is more than 4 years ago." };
  if (due_date && issued_at && changed("due_date") && due_date > yearsFrom(issued_at, 2)) return { field: "due_date", message: "Check the year of the due date. It is more than 2 years after the issued date." };
  return null;
}

const series = number => String(number || "").trim().toUpperCase().match(/^(.*?)(\d+)$/);
// How many letters differ (Levenshtein), to suggest the customer that was probably meant.
function distance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}
const plainName = name => String(name || "").toLowerCase().replace(/\b(ltd|limited|plc|llp|uk|co)\b/g, "").replace(/[^a-z0-9]/g, "");

// Things that are allowed but usually a slip. The user reads them and can save anyway.
async function invoiceWarnings(conn, { invoiceNo, nextNumber, clientName, tripId, jobClient, amount, issuedAt, exceptId = 0, checkNumber = true, checkClient = true }) {
  const warnings = [];
  const typed = series(invoiceNo), next = series(nextNumber);
  const [[{ made }]] = await conn.query("SELECT COUNT(*) AS made FROM invoices");
  if (checkNumber && Number(made) && typed && next) {
    if (typed[1] !== next[1]) warnings.push(`The next number is ${nextNumber}. ${invoiceNo} starts a new series, and later invoices will follow it.`);
    else if (Number(typed[2]) > Number(next[2])) warnings.push(`The next number is ${nextNumber}. ${invoiceNo} skips ${(Number(typed[2]) - Number(next[2])).toLocaleString("en-GB")} number(s), and later invoices will follow it.`);
  }
  if (checkClient) {
    if (jobClient && !sameName(jobClient, clientName)) warnings.push(`The job on this invoice is for ${jobClient}, not ${clientName}.`);
    else if (!(await findCustomerByName(conn, clientName))) {
      const [rows] = await conn.query("SELECT company_name FROM customers");
      const wanted = plainName(clientName);
      const close = rows.map(row => [row.company_name, distance(plainName(row.company_name), wanted)]).sort((a, b) => a[1] - b[1])[0];
      warnings.push(`${clientName} is not on your Customers page, so this invoice will not show on any customer.${close && close[1] <= Math.max(2, Math.floor(wanted.length / 5)) ? ` Did you mean ${close[0]}?` : ""}`);
    }
  }
  if (!tripId && !exceptId) {
    const [twins] = await conn.query(
      `SELECT invoice_no, client_name, DATE_FORMAT(issued_at, '%d %b %Y') AS issued FROM invoices
       WHERE deleted_at IS NULL AND trip_id IS NULL AND ABS(amount_gbp - ?) < 0.01 AND ABS(DATEDIFF(issued_at, ?)) < 7 ORDER BY id DESC LIMIT 200`, [amount, issuedAt]);
    const twin = twins.find(row => sameName(row.client_name, clientName));
    if (twin) warnings.push(`${clientName} already has invoice ${twin.invoice_no} for the same ${show(amount)}, issued ${twin.issued}. Check that this is not the same work.`);
  }
  return warnings;
}

// The jobs of these invoices that another live invoice bills now, as "INV-0005 (JOB-1)".
async function billedElsewhere(conn, invoiceIds) {
  if (!invoiceIds.length) return [];
  const { JOB_FIELDS, billingByTrip } = require("./jobBilling");
  const clash = [];
  for (const invoiceId of invoiceIds) {
    const [jobs] = await conn.query(
      `SELECT trip_id, client_name FROM invoice_lines WHERE invoice_id=? AND trip_id IS NOT NULL
       UNION SELECT trip_id, client_name FROM invoices v WHERE v.id=? AND trip_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM invoice_lines n WHERE n.invoice_id=v.id)`, [invoiceId, invoiceId]);
    if (!jobs.length) continue;
    const [trips] = await conn.query(`SELECT ${JOB_FIELDS} FROM trips t WHERE t.id IN (?)`, [jobs.map(job => job.trip_id)]);
    const parties = await billingByTrip(trips, invoiceId);
    for (const job of jobs) {
      const all = parties.get(Number(job.trip_id)) || [];
      const party = all.length === 1 ? all[0] : all.find(item => sameName(item.client, job.client_name));
      if (party?.invoiceNo) clash.push({ invoiceId, invoiceNo: party.invoiceNo, code: trips.find(trip => trip.id === job.trip_id)?.trip_code });
    }
  }
  return clash;
}

module.exports = { BILLED_JOBS_SQL, MONEY_SQL, billedElsewhere, ensureInvoiceTables, invoiceDateIssue, invoiceStatusLabel, invoiceWarnings, isLocked, lockedChange, moneyOn, series };
