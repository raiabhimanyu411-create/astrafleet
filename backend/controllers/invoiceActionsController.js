// Billing and Finance actions on top of the invoice itself: one invoice from the ticked jobs, credit notes, a customer
// statement and the VAT of a period (test: scripts/billingTest.js).
const db = require("../db/connection");
const { logActivity, requireDeleteReason } = require("../utils/auditLogger");
const { accountFinder, dayOf, daysLate, keyOf } = require("../utils/debtors");
const { isDate, pounds, show } = require("../utils/financeMoney");
const { MONEY_SQL, billedElsewhere, isLocked, moneyOn } = require("../utils/invoiceRules");
const { jobsToInvoice } = require("../utils/jobBilling");
const { sameName } = require("../utils/jobGoods");
const { ukDateKey } = require("../utils/maintenanceDates");
const { getSettingsMap, settingNumber, settingText } = require("./settingsController");
const { VAT_TREATMENTS, ensureInvoiceComplianceSchema, fmtAmount, fmtDate, markOverdueInvoices, nextInvoiceNumber, resolveVat, roundMoney, saveInvoiceLines } = require("./adminController").billingHelpers;

const plusDays = (key, days) => new Date(Date.parse(`${key}T12:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
const answer = (label, run) => async (req, res) => {
  try { await run(req, res); } catch (error) {
    console.error(`[Billing] ${label}:`, error.message);
    res.status(500).json({ message: `${label} error`, error: error.message });
  }
};

// Your company as it is printed on invoices: Settings, else what the last invoice used.
async function supplierDetails() {
  await getSettingsMap();
  const [[last]] = await db.query("SELECT supplier_name, supplier_address, supplier_vat_number, bank_details FROM invoices WHERE supplier_vat_number IS NOT NULL AND supplier_vat_number <> '' ORDER BY id DESC LIMIT 1");
  return {
    name: settingText("company_legal_name") || last?.supplier_name || "AstraFleet", address: settingText("company_address") || last?.supplier_address || "",
    vatNumber: settingText("company_vat_number") || last?.supplier_vat_number || "", bankDetails: settingText("company_bank_details") || last?.bank_details || "", contact: settingText("company_contact")
  };
}

// POST /admin/billing/from-jobs { jobs: [{ tripId, client }] }: one draft invoice for the ticked jobs of one customer.
exports.createFromJobs = answer("Invoice create", async (req, res) => {
  await ensureInvoiceComplianceSchema();
  const wanted = Array.isArray(req.body?.jobs) ? req.body.jobs : [];
  if (!wanted.length) return res.status(400).json({ message: "Tick at least one job." });
  if (wanted.length > 200) return res.status(400).json({ message: "Tick up to 200 jobs for one invoice." });
  const waiting = await jobsToInvoice("AND t.id IN (?)", [wanted.map(item => Number(item.tripId) || 0)]);
  const jobs = [];
  for (const item of wanted) {
    const job = waiting.find(row => row.tripId === Number(item.tripId) && sameName(row.client, item.client));
    if (!job) return res.status(409).json({ message: "One of these jobs is already invoiced or was changed. Refresh the page and tick again." });
    if (!(job.amount > 0)) return res.status(400).json({ message: `Job ${job.code} has no price. Untick it, or make its invoice with the price typed in.` });
    if (!jobs.includes(job)) jobs.push(job);
  }
  const [first] = jobs;
  if (jobs.some(job => (first.customerId || job.customerId ? job.customerId !== first.customerId : !sameName(job.client, first.client)))) {
    return res.status(400).json({ message: "These jobs are for different customers. One invoice is for one customer." });
  }
  const [[customer]] = first.customerId ? await db.query("SELECT company_name, billing_address, address, vat_number, payment_terms_days FROM customers WHERE id=?", [first.customerId]) : [[]];
  const supplier = await supplierDetails();
  const vat = resolveVat(null, null) || { treatment: "standard", rate: 20 };
  const terms = Number(customer?.payment_terms_days) || Number(settingNumber("invoice_payment_terms_days")) || 30;
  const today = ukDateKey();
  jobs.sort((a, b) => a.deliveredOn.localeCompare(b.deliveredOn) || a.tripId - b.tripId);
  const lines = jobs.map(job => ({
    trip_id: job.tripId, client_name: job.client, supply_date: job.deliveredOn, net_amount_gbp: pounds(job.amount),
    description: [`Road freight transport · ${job.code}`, job.lane, job.clientsOnJob > 1 && job.goods, job.reference && `Ref ${job.reference}`].filter(Boolean).join(" · ").slice(0, 500)
  }));
  const net = roundMoney(lines.reduce((sum, line) => sum + line.net_amount_gbp, 0)), vatAmount = roundMoney(net * vat.rate / 100), gross = roundMoney(net + vatAmount);
  const invoiceNo = await nextInvoiceNumber(), client = customer?.company_name || first.client;
  const [result] = await db.query("INSERT INTO invoices SET ?", [{
    invoice_no: invoiceNo, trip_id: jobs[0].tripId, client_name: client, amount_gbp: gross, net_amount_gbp: net, vat_rate: vat.rate, vat_amount_gbp: vatAmount, vat_treatment: vat.treatment,
    issued_at: today, due_date: plusDays(today, terms), payment_status: "draft", pod_verified: jobs.every(job => job.podStatus === "verified") ? 1 : 0, currency: "GBP",
    customer_address: customer?.billing_address || customer?.address || null, customer_vat_number: customer?.vat_number || null,
    supplier_name: supplier.name, supplier_address: supplier.address || null, supplier_vat_number: supplier.vatNumber || null, bank_details: supplier.bankDetails || null,
    service_description: jobs.length > 1 ? `Road freight transport · ${jobs.length} jobs` : lines[0].description, supply_date: jobs.at(-1).deliveredOn,
    purchase_order_ref: jobs.length === 1 ? jobs[0].reference.slice(0, 80) || null : null, payment_terms: `Net ${terms} days`
  }]);
  await saveInvoiceLines(result.insertId, lines);
  await logActivity(req, {
    module: "billing", action: "create", entityType: "invoice", entityId: result.insertId, entityLabel: invoiceNo,
    details: { client_name: client, jobs: jobs.map(job => job.code), net_amount_gbp: net, vat_amount_gbp: vatAmount, amount_gbp: gross, payment_status: "draft" }
  });
  res.status(201).json({ message: `Draft invoice ${invoiceNo} made for ${jobs.length} job${jobs.length === 1 ? "" : "s"}.`, id: result.insertId, invoiceNo });
});

const nextCreditNumber = async () => {
  const [rows] = await db.query("SELECT credit_no FROM invoice_credits ORDER BY id DESC LIMIT 1");
  return `CN-${String(Number(String(rows[0]?.credit_no || "").match(/(\d+)$/)?.[1] || 0) + 1).padStart(4, "0")}`;
};

// POST /admin/billing/:id/credits { amount_gbp, reason }: amount includes VAT, up to what is still owed.
exports.addCredit = answer("Credit note", async (req, res) => {
  await ensureInvoiceComplianceSchema();
  const [[invoice]] = await db.query("SELECT * FROM invoices WHERE id=? AND deleted_at IS NULL", [req.params.id]);
  if (!invoice) return res.status(404).json({ message: "Invoice not found." });
  if (!isLocked(invoice)) return res.status(409).json({ message: "This invoice is still a draft. Edit or delete it: a credit note is only for a sent invoice." });
  const gross = Number(invoice.amount_gbp), { settled } = await moneyOn(db, invoice.id);
  const owed = invoice.payment_status === "paid" ? 0 : pounds(gross - settled);
  if (owed <= 0) return res.status(409).json({ message: "Nothing is owed on this invoice. If you pay money back to the customer, record it in your bank and accounts." });
  const amount = pounds(req.body?.amount_gbp), reason = String(req.body?.reason || "").trim();
  if (!(amount > 0)) return res.status(400).json({ field: "amount_gbp", message: "Enter the amount to take off, in pounds and with VAT." });
  if (amount > owed + 0.009) return res.status(400).json({ field: "amount_gbp", message: `Only ${show(owed)} is still owed on this invoice, so the credit note cannot be more.` });
  if (reason.length < 3) return res.status(400).json({ field: "reason", message: "Write why, e.g. Damaged goods. It is printed on the credit note." });
  // The whole invoice gives back exactly its VAT; a part gives back its share.
  const invoiceVat = Number(invoice.vat_amount_gbp || 0), vat = Math.abs(amount - gross) < 0.01 ? pounds(invoiceVat) : pounds(gross > 0 ? amount * invoiceVat / gross : 0);
  const creditNo = await nextCreditNumber(), full = owed - amount < 0.01;
  await db.query("INSERT INTO invoice_credits SET ?", [{
    invoice_id: invoice.id, credit_no: creditNo, credit_date: ukDateKey(), reason: reason.slice(0, 255), amount_gbp: amount, vat_amount_gbp: vat, net_amount_gbp: pounds(amount - vat), created_by: req.sessionUser?.name || null
  }]);
  if (full) await db.query("UPDATE invoices SET payment_status='paid', paid_at=NOW(), held_from=NULL WHERE id=?", [invoice.id]);
  await logActivity(req, {
    module: "billing", action: "credit_note", entityType: "invoice", entityId: invoice.id, entityLabel: invoice.invoice_no, reason, details: { credit_no: creditNo, amount_gbp: amount, vat_amount_gbp: vat, still_owed: pounds(owed - amount) }
  });
  res.status(201).json({ message: full ? `Credit note ${creditNo} made. Nothing is owed on ${invoice.invoice_no} any more.` : `Credit note ${creditNo} made. ${show(owed - amount)} is still owed.`, creditNo });
});

// DELETE /admin/billing/:id/credits/:creditId: takes a wrongly made credit note back; it stays in the activity report.
exports.removeCredit = answer("Credit note", async (req, res) => {
  await ensureInvoiceComplianceSchema();
  const why = requireDeleteReason(req);
  if (!why.ok) return res.status(400).json({ message: why.message });
  const [[credit]] = await db.query(
    "SELECT c.*, i.invoice_no, i.payment_status FROM invoice_credits c JOIN invoices i ON i.id=c.invoice_id AND i.deleted_at IS NULL WHERE c.id=? AND c.invoice_id=? AND c.removed_at IS NULL", [req.params.creditId, req.params.id]);
  if (!credit) return res.status(404).json({ message: "Credit note not found. It may already be removed." });
  const [clash] = await billedElsewhere(db, [credit.invoice_id]);
  if (clash) return res.status(409).json({ message: `Job ${clash.code} is now billed on invoice ${clash.invoiceNo}. Without this credit note the customer would be billed twice.` });
  await db.query("UPDATE invoice_credits SET removed_at=NOW() WHERE id=?", [credit.id]);
  await db.query("UPDATE invoices SET payment_status=IF(payment_status='paid', 'pending', payment_status), paid_at=NULL WHERE id=?", [credit.invoice_id]);
  await markOverdueInvoices();
  await logActivity(req, {
    module: "billing", action: "credit_removed", entityType: "invoice", entityId: credit.invoice_id, entityLabel: credit.invoice_no, reason: why.reason, reasonCategory: why.reasonCategory,
    details: { credit_no: credit.credit_no, amount_gbp: Number(credit.amount_gbp) }
  });
  res.json({ message: `Credit note ${credit.credit_no} removed.` });
});

// GET /admin/finance/statement?customer=<key of the "Who owes us" list>
exports.getStatement = answer("Statement", async (req, res) => {
  await ensureInvoiceComplianceSchema();
  await markOverdueInvoices();
  const wanted = String(req.query.customer || ""), find = await accountFinder(), today = ukDateKey();
  const [rows] = await db.query(
    `SELECT i.id, i.invoice_no, i.client_name, i.purchase_order_ref, i.amount_gbp, i.issued_at, i.due_date, i.payment_status, i.customer_address, COALESCE(m.paid, 0) AS paid, COALESCE(m.credited, 0) AS credited
     FROM invoices i LEFT JOIN ${MONEY_SQL} m ON m.invoice_id=i.id
     WHERE i.deleted_at IS NULL AND i.payment_status NOT IN ('draft','paid') ORDER BY i.due_date, i.id`);
  const open = rows.map(row => ({ ...row, balance: pounds(Number(row.amount_gbp) - Number(row.paid) - Number(row.credited)), late: daysLate(dayOf(row.due_date), today) }))
    .filter(row => row.balance > 0 && keyOf(find(row.client_name), row.client_name) === wanted);
  if (!open.length) return res.status(404).json({ message: "This customer owes nothing now." });
  const account = find(open[0].client_name), sum = test => pounds(open.filter(test).reduce((total, row) => total + row.balance, 0));
  res.json({
    client: account?.company_name || open[0].client_name, address: account?.billing_address || account?.address || open[0].customer_address || "", contact: account?.contact_name || "", phone: account?.phone || "", email: account?.email || "",
    date: fmtDate(today), supplier: await supplierDetails(), owed: fmtAmount(sum(() => true)), late: fmtAmount(sum(row => row.late > 0)),
    ages: [["Not due yet", row => !row.late], ["1 to 30 days late", row => row.late > 0 && row.late <= 30], ["31 to 60 days late", row => row.late > 30 && row.late <= 60], ["Over 60 days late", row => row.late > 60]].map(([label, test]) => ({ label, amount: fmtAmount(sum(test)) })),
    invoices: open.map(row => ({
      id: row.id, number: row.invoice_no, po: row.purchase_order_ref || "", issued: fmtDate(row.issued_at), due: fmtDate(row.due_date), daysLate: row.late,
      amount: fmtAmount(row.amount_gbp), paid: Number(row.paid) ? fmtAmount(row.paid) : "", credited: Number(row.credited) ? fmtAmount(row.credited) : "", balance: fmtAmount(row.balance)
    }))
  });
});

// GET /admin/finance/vat?from=&to=: VAT charged to customers, by invoice date; credit notes by their own date.
exports.getVat = answer("VAT", async (req, res) => {
  await ensureInvoiceComplianceSchema();
  const { from, to } = req.query;
  if (!isDate(from) || !isDate(to)) return res.status(400).json({ message: "Choose both dates." });
  if (to < from) return res.status(400).json({ message: "The first date must be before the last date." });
  const [invoices] = await db.query(
    `SELECT invoice_no, client_name, issued_at, amount_gbp, net_amount_gbp, vat_amount_gbp, vat_rate, vat_treatment FROM invoices
     WHERE deleted_at IS NULL AND payment_status <> 'draft' AND NOT (payment_status='hold' AND COALESCE(held_from, '')='draft') AND issued_at BETWEEN ? AND ? ORDER BY issued_at, id`, [from, to]);
  const [credits] = await db.query(
    `SELECT c.credit_no, c.credit_date, c.net_amount_gbp, c.vat_amount_gbp, i.client_name, i.invoice_no FROM invoice_credits c JOIN invoices i ON i.id=c.invoice_id AND i.deleted_at IS NULL
     WHERE c.removed_at IS NULL AND c.credit_date BETWEEN ? AND ? ORDER BY c.credit_date, c.id`, [from, to]);
  const items = [
    ...invoices.map(row => {
      const vat = Number(row.vat_amount_gbp || 0), split = row.vat_amount_gbp != null;
      const label = split ? VAT_TREATMENTS[row.vat_treatment || resolveVat(null, row.vat_rate)?.treatment]?.label || `VAT ${Number(row.vat_rate)}%` : "No VAT recorded";
      return { type: "Invoice", number: row.invoice_no, client: row.client_name, date: dayOf(row.issued_at), label, net: split ? Number(row.net_amount_gbp ?? row.amount_gbp - vat) : Number(row.amount_gbp), vat };
    }),
    ...credits.map(row => ({ type: "Credit note", number: row.credit_no, client: row.client_name, date: dayOf(row.credit_date), label: "Credit notes", net: -Number(row.net_amount_gbp), vat: -Number(row.vat_amount_gbp) }))
  ];
  const labels = [...new Set(items.map(item => item.label))], sum = (list, key) => pounds(list.reduce((total, item) => total + item[key], 0));
  res.json({
    from, to,
    rows: labels.map(label => { const list = items.filter(item => item.label === label); return { label, count: list.length, net: fmtAmount(sum(list, "net")), vat: fmtAmount(sum(list, "vat")) }; }),
    net: fmtAmount(sum(items, "net")), vat: fmtAmount(sum(items, "vat")), items
  });
});
