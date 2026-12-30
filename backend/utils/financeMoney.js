// Money rules shared by Finance, Billing and the Overview card (test: scripts/financeTest.js).
const { ukDateKey } = require("./maintenanceDates");

const pounds = value => Math.round((Number(value) || 0) * 100) / 100;
const show = value => `£${pounds(value).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const isDate = value => /^\d{4}-\d{2}-\d{2}$/.test(String(value || "")) && !Number.isNaN(Date.parse(`${value}T12:00:00Z`));
const yearsFrom = (key, years) => `${String(Number(key.slice(0, 4)) + years).padStart(4, "0")}${key.slice(4, 10)}`;

async function receivedOn(conn, invoiceId) {
  const [[row]] = await conn.query("SELECT COALESCE(SUM(amount_gbp), 0) AS total FROM invoice_payments WHERE invoice_id=?", [invoiceId]);
  return pounds(row.total);
}

// The status an invoice may take given the money already received, as { status } or { error }.
// existing: the saved row; amount: the total after this save.
function invoiceStatusWithMoney(existing, wanted, amount, received) {
  const settled = received > 0 && received + 0.009 >= amount;
  if (received > amount + 0.009) {
    return { error: { field: "net_amount_gbp", message: `${show(received)} has already been received on this invoice, so its total cannot be ${show(amount)}. If a payment was wrong, remove it first.` } };
  }
  if (settled) {
    if (wanted === existing.payment_status || wanted === "paid" || existing.payment_status !== "paid") return { status: "paid" };
    return { error: { field: "payment_status", message: "This invoice is fully paid. If a payment was wrong, remove it and the invoice opens again." } };
  }
  if (received > 0 && wanted === "draft") {
    return { error: { field: "payment_status", message: `${show(received)} has already been received, so this invoice cannot go back to draft.` } };
  }
  // The total went up after it was paid: the difference is still owed.
  if (wanted === "paid" && existing.payment_status === "paid" && amount > pounds(existing.amount_gbp) + 0.009) return { status: "pending", reopened: true };
  return { status: wanted };
}

// First thing wrong with a supplier payment, as { field, message }, or null.
function payoutIssue({ amount_gbp, due_date }) {
  const amount = Number(amount_gbp);
  if (!Number.isFinite(amount) || pounds(amount) <= 0) return { field: "amount_gbp", message: "Enter the amount in pounds. It must be more than £0." };
  const today = ukDateKey();
  if (!isDate(due_date) || due_date < yearsFrom(today, -5) || due_date > yearsFrom(today, 5)) return { field: "due_date", message: "Check the year of the due date." };
  return null;
}

async function total(conn, sql) {
  try {
    const [[row]] = await conn.query(sql);
    return pounds(row.total);
  } catch (error) {
    if (["ER_NO_SUCH_TABLE", "ER_BAD_FIELD_ERROR"].includes(error.code)) return 0;
    throw error;
  }
}

// Money received without VAT, minus what was spent. Wages are not in the system.
// A garage bill can be both on the truck (Maintenance) and a supplier payment: it counts once. It is left out here when
// the office ticked "already recorded", or when the garage name and the amount are the same.
async function profitSoFar(conn) {
  const received = await total(conn, `
    SELECT SUM(money * CASE WHEN amount_gbp > 0 THEN COALESCE(net_amount_gbp, amount_gbp) / amount_gbp ELSE 1 END) AS total
    FROM (SELECT i.amount_gbp, i.net_amount_gbp,
                 CASE WHEN p.paid IS NULL AND i.payment_status='paid' THEN i.amount_gbp ELSE COALESCE(p.paid, 0) END AS money
          FROM invoices i
          LEFT JOIN (SELECT invoice_id, SUM(amount_gbp) AS paid FROM invoice_payments GROUP BY invoice_id) p ON p.invoice_id=i.id
          WHERE i.deleted_at IS NULL) x`);
  const drivers = await total(conn, "SELECT SUM(amount_gbp) AS total FROM driver_expenses");
  const repairs = pounds(await total(conn, "SELECT SUM(cost_gbp) AS total FROM maintenance_records")
    + await total(conn, "SELECT SUM(cost_gbp) AS total FROM trailer_maintenance_records"));
  const same = table => `NOT EXISTS (SELECT 1 FROM ${table} m WHERE m.cost_gbp=v.amount_gbp AND LOWER(TRIM(m.garage_name))=LOWER(TRIM(v.vendor_name)))`;
  const suppliers = await total(conn, `SELECT SUM(v.amount_gbp) AS total FROM vendor_payouts v
    WHERE v.deleted_at IS NULL AND v.payout_status='paid' AND v.already_recorded=0
      AND ${same("maintenance_records")} AND ${same("trailer_maintenance_records")}`);
  return { received, drivers, repairs, suppliers, profit: pounds(received - drivers - repairs - suppliers) };
}

module.exports = { invoiceStatusWithMoney, isDate, payoutIssue, pounds, profitSoFar, receivedOn, show, yearsFrom };
