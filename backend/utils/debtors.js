// Who owes us money, one row per customer, and the open invoices behind it (Finance, "Who owes us").
const db = require("../db/connection");
const { ensureFormerNames, formerNames } = require("./customerAccounts");
const { pounds, show } = require("./financeMoney");
const { ukDateKey } = require("./maintenanceDates");

const nameKey = value => String(value || "").trim().replace(/\s+/g, " ").toLowerCase();
const dayOf = value => (value ? new Date(new Date(value).getTime() - new Date(value).getTimezoneOffset() * 60000).toISOString().slice(0, 10) : "");
const daysLate = (due, today = ukDateKey()) => (due && due < today ? Math.round((Date.parse(today) - Date.parse(due)) / 86400000) : 0);

// A renamed customer keeps the invoices made under the old name.
async function accountFinder() {
  await ensureFormerNames();
  const [rows] = await db.query("SELECT id, company_name, former_names, contact_name, phone, email, billing_address, address FROM customers ORDER BY id DESC");
  const byName = new Map();
  for (const row of rows) for (const old of formerNames(row)) if (!byName.has(nameKey(old))) byName.set(nameKey(old), row);
  for (const row of rows) byName.set(nameKey(row.company_name), row);
  return name => byName.get(nameKey(name)) || null;
}
const keyOf = (account, name) => (account ? `c${account.id}` : `n${nameKey(name)}`);

// rows: invoices with client_name, balance_gbp, due_date, payment_status.
async function debtorList(rows, { withInvoices = false } = {}) {
  const find = await accountFinder(), today = ukDateKey(), map = new Map();
  for (const row of rows) {
    const balance = Number(row.balance_gbp || 0);
    if (balance <= 0.009 || ["draft", "paid"].includes(row.payment_status)) continue;
    const account = find(row.client_name), key = keyOf(account, row.client_name);
    if (!map.has(key)) map.set(key, { key, client: account?.company_name || row.client_name, contact: account?.contact_name || "", phone: account?.phone || "", owed: 0, late: 0, invoices: 0, daysLate: 0, ...(withInvoices ? { list: [] } : {}) });
    const item = map.get(key), late = daysLate(dayOf(row.due_date), today);
    item.owed += balance; item.invoices += 1; item.list?.push(row);
    if (late) { item.late += balance; item.daysLate = Math.max(item.daysLate, late); }
  }
  return [...map.values()].sort((a, b) => b.daysLate - a.daysLate || b.owed - a.owed)
    .map(item => ({ ...item, owedValue: pounds(item.owed), lateValue: pounds(item.late), owed: show(item.owed), late: show(item.late) }));
}

module.exports = { accountFinder, dayOf, daysLate, debtorList, keyOf };
