const db = require("../db/connection");
const { normalizePhone, normalizePersonName } = require("../utils/ukContact");
const { cleanName, customerLedgers, ensureFormerNames, findCustomerByName, formerNames, sameName } = require("../utils/customerAccounts");
const { canSeeMoney } = require("../utils/workspaceRoles");
const { ensureJobGoodsSchema } = require("../utils/jobGoods");

// Phone numbers must be valid (saved as "07911 123456"); all-caps / all-lower contact names are tidied.
function tidyCustomerContact(body, keys) {
  if (!body) return null;
  if (Object.hasOwn(body, keys.phone)) {
    const result = normalizePhone(body[keys.phone]);
    if (result.error) return { field: keys.phone, message: result.error };
    body[keys.phone] = result.value;
  }
  if (Object.hasOwn(body, keys.contact) && body[keys.contact]) body[keys.contact] = normalizePersonName(body[keys.contact]);
  return null;
}
const { buildChangeSet, logActivity } = require("../utils/auditLogger");

function fmtDate(d) {
  if (!d) return "—";
  return new Date(d).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
}
function fmtAmount(n) {
  return n != null
    ? `£${Number(n).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    : "—";
}

let customerSchemaReady = false;


// UK postcode, e.g. "DE74 2TZ". Stored upper case with one space before the last three characters.
const UK_POSTCODE = /^(GIR ?0AA|[A-Z]{1,2}\d[A-Z\d]? ?\d[A-Z]{2})$/;
function normalisePostcode(value) {
  const clean = String(value || "").toUpperCase().replace(/\s+/g, "");
  return clean ? `${clean.slice(0, -3)} ${clean.slice(-3)}` : "";
}
// GB VAT number: GB + 9 or 12 digits, or GBGD / GBHA + 3 digits. Spaces are ignored.
const UK_VAT = /^(GB)?(\d{9}|\d{12}|GD\d{3}|HA\d{3})$/;
// Returns { field, message } so the form can show the message under the right box.
function customerFieldError({ postcode, vat_number }, keys = { postcode: "postcode", vat: "vat_number" }) {
  if (postcode && !UK_POSTCODE.test(normalisePostcode(postcode))) {
    return { field: keys.postcode, message: `"${String(postcode).trim()}" is not a UK postcode. Use the format DE74 2TZ.` };
  }
  if (vat_number && !UK_VAT.test(String(vat_number).toUpperCase().replace(/\s+/g, ""))) {
    return { field: keys.vat, message: "A UK VAT number is GB followed by 9 digits, e.g. GB123456789." };
  }
  return null;
}

// The checks every way of saving shares. Only values that are in the body are looked at. keys: their names there.
function accountFieldError(body, keys) {
  const has = key => Object.hasOwn(body, key) && body[key] !== undefined;
  if (has(keys.name)) {
    body[keys.name] = cleanName(body[keys.name]);
    if (!body[keys.name]) return { field: keys.name, message: "Enter the company name." };
    if (body[keys.name].length > 160) return { field: keys.name, message: "The company name is too long. Use up to 160 characters." };
  }
  if (has(keys.email)) {
    body[keys.email] = String(body[keys.email] || "").trim() || null;
    if (body[keys.email] && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(body[keys.email])) return { field: keys.email, message: "Enter the email address in full, e.g. accounts@company.co.uk." };
  }
  if (has(keys.terms)) {
    const days = String(body[keys.terms] ?? "").trim() === "" ? NaN : Number(body[keys.terms]);
    if (!Number.isInteger(days) || days < 1 || days > 365) return { field: keys.terms, message: "Payment terms must be a whole number of days, from 1 to 365." };
    body[keys.terms] = days;
  }
  if (has(keys.credit)) {
    const text = String(body[keys.credit] ?? "").trim();
    if (text !== "" && !(Number(text) >= 0)) return { field: keys.credit, message: "Enter the credit limit as a number of pounds, e.g. 25000, or leave it empty." };
    body[keys.credit] = text === "" ? null : Number(text);
  }
  return null;
}
const FORM_KEYS = { name: "company_name", email: "email", terms: "payment_terms_days", credit: "credit_limit_gbp" };
const PANEL_KEYS = { name: "companyName", email: "email", terms: "paymentTermsDays", credit: "creditLimitGbp" };

async function nameTaken(name, field, exceptId = 0) {
  const other = await findCustomerByName(db, name, exceptId);
  if (!other) return null;
  const now = sameName(other.company_name, name) ? `${other.company_name} is already a customer` : `This is the old name of ${other.company_name}, which is already a customer`;
  return { code: "CUSTOMER_EXISTS", field, customerId: other.id, message: `${now}${other.account_status === "active" ? "" : ` (${other.account_status})`}. Use that account.` };
}

// Kept only when it differs from the company address, so a later change of address reaches the invoices too.
// An old copy of the company address, filled in by an earlier version of the form, is dropped as well.
function ownBillingAddress(billing, address, before = {}) {
  const text = cleanName(billing);
  if (!text || text === cleanName(address)) return null;
  return before.billing_address && text === cleanName(before.billing_address) && text === cleanName(before.address) ? null : String(billing).trim();
}

async function rememberOldName(before, name) {
  if (sameName(before.company_name, name)) return;
  const names = [...formerNames(before).filter(old => !sameName(old, name) && !sameName(old, before.company_name)), before.company_name].slice(-20);
  await db.query("UPDATE customers SET former_names=? WHERE id=?", [names.join("\n"), before.id]);
}

async function addColumnIfMissing(table, column, definition) {
  const [rows] = await db.query(`SHOW COLUMNS FROM ${table} LIKE ?`, [column]);
  if (rows.length === 0) {
    try {
      await db.query(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    } catch (error) {
      if (error.code !== "ER_DUP_FIELDNAME") throw error;
    }
  }
}

async function ensureCustomerSchema() {
  if (customerSchemaReady) return;
  await addColumnIfMissing("trips", "customer_id", "INT DEFAULT NULL");
  await addColumnIfMissing("customers", "billing_address", "TEXT DEFAULT NULL");
  await addColumnIfMissing("customers", "saved_pickup_addresses", "TEXT DEFAULT NULL");
  await addColumnIfMissing("customers", "saved_drop_addresses", "TEXT DEFAULT NULL");
  await addColumnIfMissing("customers", "tax_details", "VARCHAR(160) DEFAULT NULL");
  await addColumnIfMissing("customers", "credit_limit_gbp", "DECIMAL(12,2) DEFAULT NULL");
  await addColumnIfMissing("customers", "rate_contract", "TEXT DEFAULT NULL");
  await ensureFormerNames();
  await ensureJobGoodsSchema();
  customerSchemaReady = true;
}

exports.listCustomers = async (req, res) => {
  try {
    await ensureCustomerSchema();

    const [[counts]] = await db.query(
      `SELECT COUNT(*) as total,
        COALESCE(SUM(account_status='active'), 0) as active,
        COALESCE(SUM(account_status='suspended'), 0) as suspended,
        COALESCE(SUM(account_status='closed'), 0) as closed,
        COALESCE(SUM(created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)), 0) as new_this_month
       FROM customers`
    );
    const [rows] = await db.query(
      `SELECT c.id, c.company_name, c.contact_name, c.email, c.phone,
              c.address, c.billing_address, c.saved_pickup_addresses, c.saved_drop_addresses,
              c.postcode, c.vat_number, c.tax_details, c.payment_terms_days, c.credit_limit_gbp,
              c.rate_contract, c.account_status, c.created_at
       FROM customers c
       ORDER BY c.created_at DESC`
    );
    const ledgers = await customerLedgers();
    const money = canSeeMoney(req.sessionUser);
    const sum = key => [...ledgers.values()].reduce((total, ledger) => total + ledger[key], 0);
    const totals = { billed: sum("billed"), outstanding: sum("outstanding"), overdue: sum("overdue") };

    res.json({
      showMoney: money,
      stats: [
        { label: "Total customers", value: counts.total, description: "All customer accounts.", change: "Live from database", tone: "neutral" },
        { label: "Active accounts", value: counts.active, description: "Open for bookings.", change: "Account ready", tone: "success" },
        { label: "Suspended", value: counts.suspended, description: "Paused from new work.", change: "Needs review", tone: "warning" },
        { label: "New this month", value: counts.new_this_month, description: "Recently onboarded.", change: "30 day window", tone: "neutral" }
      ],
      accountHealth: !money ? [] : [
        { label: "Total billed", value: fmtAmount(totals.billed), description: "Invoice value across customers.", change: "GBP", tone: "neutral" },
        { label: "Collected", value: fmtAmount(totals.billed - totals.outstanding), description: "Paid invoice value.", change: "Cash in", tone: "success" },
        { label: "Outstanding", value: fmtAmount(totals.outstanding), description: "Unpaid customer balance.", change: "Follow up", tone: "warning" },
        { label: "Overdue exposure", value: fmtAmount(totals.overdue), description: "Past due receivables.", change: "Risk", tone: Number(totals.overdue) > 0 ? "danger" : "success" }
      ],
      customers: rows.map(r => {
        const ledger = ledgers.get(Number(r.id));
        const overLimit = r.credit_limit_gbp != null && ledger.outstanding > Number(r.credit_limit_gbp);
        return {
        id: r.id,
        companyName: r.company_name,
        contactName: r.contact_name || "—",
        email: r.email || "—",
        phone: r.phone || "—",
        address: r.address || "—",
        billingAddress: ownBillingAddress(r.billing_address, r.address) || "—",
        savedPickupAddresses: r.saved_pickup_addresses || "—",
        savedDropAddresses: r.saved_drop_addresses || "—",
        postcode: r.postcode || "—",
        vatNumber: r.vat_number || "—",
        taxDetails: r.tax_details || "—",
        paymentTermsDays: r.payment_terms_days || 30,
        paymentTerms: `Net ${r.payment_terms_days}`,
        status: r.account_status,
        tone: r.account_status === "active" ? "success" : r.account_status === "suspended" ? "warning" : "neutral",
        totalTrips: ledger.jobs.size,
        lastActivity: fmtDate([ledger.lastJobAt, ledger.invoices[0]?.created_at].filter(Boolean).sort().pop() || r.created_at),
        overLimit,
        since: fmtDate(r.created_at),
        ...(money ? {
          creditLimitRaw: r.credit_limit_gbp ?? "",
          creditLimit: fmtAmount(r.credit_limit_gbp),
          rateContract: r.rate_contract || "—",
          totalInvoices: ledger.invoices.length,
          billedAmount: fmtAmount(ledger.billed),
          billedValue: ledger.billed,
          outstandingAmount: fmtAmount(ledger.outstanding),
          outstandingValue: ledger.outstanding,
          overdueAmount: fmtAmount(ledger.overdue),
          overdueValue: ledger.overdue
        } : {})
        };
      })
    });
  } catch (err) {
    res.status(500).json({ message: "Customer list error", error: err.message });
  }
};

exports.updateCustomerStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { account_status } = req.body;
    const valid = ["active", "suspended", "closed"];
    if (!valid.includes(account_status)) {
      return res.status(400).json({ message: "Invalid customer status." });
    }

    const [[existing]] = await db.query("SELECT id, company_name, account_status FROM customers WHERE id=?", [id]);
    if (!existing) return res.status(404).json({ message: "Customer not found." });
    await db.query("UPDATE customers SET account_status=? WHERE id=?", [account_status, id]);
    await logActivity(req, {
      module: "customers",
      action: "status_update",
      entityType: "customer",
      entityId: id,
      entityLabel: existing.company_name,
      details: { account_status, changes: buildChangeSet(existing, { ...existing, account_status }, ["account_status"]) }
    });

    res.json({ message: "Customer status updated.", account_status });
  } catch (err) {
    res.status(500).json({ message: "Customer status update error", error: err.message });
  }
};

exports.updateCustomerInline = async (req, res) => {
  try {
    await ensureCustomerSchema();
    const contactError = tidyCustomerContact(req.body, { phone: "phone", contact: "contactName" });
    if (contactError) return res.status(400).json(contactError);
    const { id } = req.params;
    const [[existing]] = await db.query(`SELECT * FROM customers WHERE id = ?`, [id]);
    if (!existing) return res.status(404).json({ message: "Customer not found." });

    const fieldMap = {
      companyName: "company_name",
      contactName: "contact_name",
      email: "email",
      phone: "phone",
      address: "address",
      billingAddress: "billing_address",
      savedPickupAddresses: "saved_pickup_addresses",
      savedDropAddresses: "saved_drop_addresses",
      postcode: "postcode",
      vatNumber: "vat_number",
      taxDetails: "tax_details",
      creditLimitGbp: "credit_limit_gbp",
      paymentTermsDays: "payment_terms_days",
      rateContract: "rate_contract",
      status: "account_status"
    };
    const validStatus = ["active", "suspended", "closed"];
    const updates = [];
    const values = [];
    const fieldError = customerFieldError({ postcode: req.body?.postcode, vat_number: req.body?.vatNumber }, { postcode: "postcode", vat: "vatNumber" });
    if (fieldError) return res.status(400).json(fieldError);
    const valueError = accountFieldError(req.body || {}, PANEL_KEYS);
    if (valueError) return res.status(400).json(valueError);
    if (!canSeeMoney(req.sessionUser) && ["creditLimitGbp", "rateContract"].some(field => Object.hasOwn(req.body || {}, field))) {
      return res.status(403).json({ message: "Your role cannot change prices or credit limits." });
    }
    if (Object.hasOwn(req.body || {}, "status") && !validStatus.includes(req.body.status)) return res.status(400).json({ field: "status", message: "Choose the account status from the list." });
    if (req.body?.companyName && !sameName(req.body.companyName, existing.company_name)) {
      const taken = await nameTaken(req.body.companyName, "companyName", id);
      if (taken) return res.status(409).json(taken);
    }
    if (req.body?.postcode) req.body.postcode = normalisePostcode(req.body.postcode);
    if (Object.hasOwn(req.body || {}, "billingAddress") || Object.hasOwn(req.body || {}, "address")) {
      req.body.billingAddress = ownBillingAddress(req.body.billingAddress ?? existing.billing_address, req.body.address ?? existing.address, existing);
    }

    Object.entries(req.body || {}).forEach(([field, value]) => {
      const column = fieldMap[field];
      if (!column) return;
      updates.push(`${column} = ?`);
      values.push(value === "" ? null : value);
    });

    if (!updates.length) {
      return res.status(400).json({ message: "No valid customer fields supplied." });
    }

    await db.query(`UPDATE customers SET ${updates.join(", ")} WHERE id = ?`, [...values, id]);
    if (req.body?.companyName) await rememberOldName(existing, req.body.companyName);
    const [[updated]] = await db.query(`SELECT * FROM customers WHERE id = ?`, [id]);

    await logActivity(req, {
      module: "customers",
      action: "inline_update",
      entityType: "customer",
      entityId: id,
      entityLabel: updated.company_name,
      details: { changes: buildChangeSet(existing, updated, Object.values(fieldMap)) }
    });

    res.json({ message: "Customer updated." });
  } catch (err) {
    res.status(500).json({ message: "Customer inline update error", error: err.message });
  }
};

exports.getCustomerById = async (req, res) => {
  try {
    await ensureCustomerSchema();

    const { id } = req.params;

    const [[c]] = await db.query(
      `SELECT * FROM customers WHERE id = ?`, [id]
    );
    if (!c) return res.status(404).json({ message: "Customer not found." });

    const money = canSeeMoney(req.sessionUser);
    const ledger = (await customerLedgers()).get(Number(id));
    const jobIds = [...ledger.jobs];
    // For a client who only has goods on the job, their own price is shown, not the whole job's.
    const [trips] = jobIds.length ? await db.query(
      `SELECT t.id, t.trip_code, t.dispatch_status, t.planned_departure, t.customer_id, t.pickup_address,
              COALESCE((SELECT s.address FROM job_stops s WHERE s.trip_id = t.id AND s.stop_type NOT IN ('waypoint','pickup','return') ORDER BY s.stop_order DESC LIMIT 1), t.drop_address) AS last_drop,
              COALESCE((SELECT SUM(g.price_gbp) FROM job_goods g WHERE g.trip_id = t.id AND IF(t.customer_id = ?, g.client_name IS NULL, g.customer_id = ?)),
                       IF(t.customer_id = ?, t.freight_amount_gbp, NULL)) AS price,
              r.origin_hub, r.destination_hub, d.full_name as driver_name
       FROM trips t
       LEFT JOIN routes  r ON t.route_id  = r.id
       LEFT JOIN drivers d ON t.driver_id = d.id
       WHERE t.id IN (?)
       ORDER BY COALESCE(t.planned_departure, t.created_at) DESC, t.id DESC LIMIT 20`, [id, id, id, jobIds]
    ) : [[]];
    const invoices = money ? ledger.invoices.slice(0, 20) : [];

    const dispatchTone = { active: "success", loading: "warning", blocked: "danger", planned: "neutral", completed: "success", cancelled: "neutral" };
    const payTone = { overdue: "danger", pending: "warning", sent: "warning", hold: "neutral", draft: "neutral", paid: "success" };

    res.json({
      id: c.id,
      companyName: c.company_name,
      contactName: c.contact_name,
      email: c.email,
      phone: c.phone,
      address: c.address,
      billingAddress: ownBillingAddress(c.billing_address, c.address) || "",
      savedPickupAddresses: c.saved_pickup_addresses || "",
      savedDropAddresses: c.saved_drop_addresses || "",
      postcode: c.postcode,
      vatNumber: c.vat_number,
      taxDetails: c.tax_details,
      showMoney: money,
      totalJobs: jobIds.length,
      ...(money ? {
        creditLimitGbp: c.credit_limit_gbp,
        rateContract: c.rate_contract,
        totalInvoices: ledger.invoices.length,
        outstanding: fmtAmount(ledger.outstanding),
        overdue: ledger.overdue > 0 ? fmtAmount(ledger.overdue) : ""
      } : {}),
      overLimit: c.credit_limit_gbp != null && ledger.outstanding > Number(c.credit_limit_gbp),
      paymentTermsDays: c.payment_terms_days,
      status: c.account_status,
      tone: c.account_status === "active" ? "success" : c.account_status === "suspended" ? "warning" : "neutral",
      since: fmtDate(c.created_at),
      trips: trips.map(t => ({
        id: t.id,
        code: t.trip_code,
        lane: [t.pickup_address || t.origin_hub, t.last_drop || t.destination_hub].filter(Boolean).join(" → ") || "No addresses yet",
        driver: t.driver_name || "Unassigned",
        departure: fmtDate(t.planned_departure),
        status: t.dispatch_status,
        tone: dispatchTone[t.dispatch_status] || "neutral",
        ...(money ? { freight: t.price == null ? "No price" : fmtAmount(t.price) } : {})
      })),
      invoices: invoices.map(i => ({
        id: i.id,
        invoiceNo: i.invoice_no,
        amount: fmtAmount(i.amount_gbp),
        owed: i.owed > 0 && i.owed < Number(i.amount_gbp) ? fmtAmount(i.owed) : "",
        due: fmtDate(i.due_date),
        status: i.status,
        statusLabel: i.statusLabel,
        tone: payTone[i.status] || "neutral",
        podVerified: !!i.pod_verified
      }))
    });
  } catch (err) {
    res.status(500).json({ message: "Customer detail error", error: err.message });
  }
};

exports.createCustomer = async (req, res) => {
  try {
    await ensureCustomerSchema();
    const contactError = tidyCustomerContact(req.body, { phone: "phone", contact: "contact_name" })
      || accountFieldError(Object.assign(req.body, { company_name: req.body.company_name ?? "", payment_terms_days: req.body.payment_terms_days || undefined }), FORM_KEYS);
    if (contactError) return res.status(400).json(contactError);
    const {
      company_name, contact_name, email, phone,
      address, billing_address, saved_pickup_addresses, saved_drop_addresses,
      postcode, vat_number, tax_details, credit_limit_gbp, payment_terms_days, rate_contract
    } = req.body;

    const fieldError = customerFieldError({ postcode, vat_number });
    if (fieldError) return res.status(400).json(fieldError);
    const taken = await nameTaken(company_name, "company_name");
    if (taken) return res.status(409).json(taken);
    const money = canSeeMoney(req.sessionUser);

    const [result] = await db.query(
      `INSERT INTO customers
         (company_name, contact_name, email, phone, address, postcode, vat_number, payment_terms_days, account_status,
          billing_address, saved_pickup_addresses, saved_drop_addresses, tax_details, credit_limit_gbp, rate_contract)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)`,
      [
        company_name,
        contact_name || null,
        email || null,
        phone || null,
        address || null,
        postcode ? normalisePostcode(postcode) : null,
        vat_number || null,
        payment_terms_days || 30,
        ownBillingAddress(billing_address, address),
        saved_pickup_addresses || null,
        saved_drop_addresses || null,
        tax_details || null,
        money ? credit_limit_gbp ?? null : null,
        money ? rate_contract || null : null
      ]
    );

    const [[newCustomer]] = await db.query(
      `SELECT * FROM customers WHERE id = ?`, [result.insertId]
    );
    await logActivity(req, {
      module: "customers",
      action: "create",
      entityType: "customer",
      entityId: result.insertId,
      entityLabel: company_name,
      details: { company_name, email, phone }
    });

    res.status(201).json({ message: "Customer created.", customer: { id: newCustomer.id, company_name: newCustomer.company_name } });
  } catch (err) {
    res.status(500).json({ message: "Customer create error", error: err.message });
  }
};

exports.updateCustomer = async (req, res) => {
  try {
    await ensureCustomerSchema();
    const contactError = tidyCustomerContact(req.body, { phone: "phone", contact: "contact_name" })
      || accountFieldError(Object.assign(req.body, { company_name: req.body.company_name ?? "", payment_terms_days: req.body.payment_terms_days || undefined }), FORM_KEYS);
    if (contactError) return res.status(400).json(contactError);
    const { id } = req.params;
    const {
      company_name, contact_name, email, phone,
      address, billing_address, saved_pickup_addresses, saved_drop_addresses,
      postcode, vat_number, tax_details, credit_limit_gbp, payment_terms_days, account_status, rate_contract
    } = req.body;

    const fieldError = customerFieldError({ postcode, vat_number });
    if (fieldError) return res.status(400).json(fieldError);

    const [[existing]] = await db.query(`SELECT * FROM customers WHERE id = ?`, [id]);
    if (!existing) return res.status(404).json({ message: "Customer not found." });
    if (account_status && !["active", "suspended", "closed"].includes(account_status)) return res.status(400).json({ field: "account_status", message: "Choose the account status from the list." });
    if (!sameName(company_name, existing.company_name)) {
      const taken = await nameTaken(company_name, "company_name", id);
      if (taken) return res.status(409).json(taken);
    }
    // A role that cannot see prices does not get them on the form either, so what is saved stays.
    const money = canSeeMoney(req.sessionUser);

    await db.query(
      `UPDATE customers SET
         company_name=?, contact_name=?, email=?, phone=?,
         address=?, billing_address=?, saved_pickup_addresses=?, saved_drop_addresses=?,
         postcode=?, vat_number=?, tax_details=?, credit_limit_gbp=?, payment_terms_days=?, account_status=?, rate_contract=?
       WHERE id=?`,
      [
        company_name,
        contact_name || null,
        email || null,
        phone || null,
        address || null,
        ownBillingAddress(billing_address, address, existing),
        saved_pickup_addresses || null,
        saved_drop_addresses || null,
        postcode ? normalisePostcode(postcode) : null,
        vat_number || null,
        tax_details || null,
        money ? credit_limit_gbp ?? null : existing.credit_limit_gbp,
        payment_terms_days || existing.payment_terms_days,
        account_status || existing.account_status,
        money ? rate_contract || null : existing.rate_contract,
        id
      ]
    );
    await rememberOldName(existing, company_name);

    const [[updated]] = await db.query(`SELECT * FROM customers WHERE id = ?`, [id]);
    await logActivity(req, {
      module: "customers",
      action: "update",
      entityType: "customer",
      entityId: id,
      entityLabel: updated.company_name,
      details: { changes: buildChangeSet(existing, updated, ["company_name", "contact_name", "email", "phone", "address", "billing_address", "saved_pickup_addresses", "saved_drop_addresses", "postcode", "vat_number", "tax_details", "credit_limit_gbp", "payment_terms_days", "account_status", "rate_contract"]) }
    });
    res.json({ message: "Customer updated.", customer: { id: updated.id, company_name: updated.company_name } });
  } catch (err) {
    res.status(500).json({ message: "Customer update error", error: err.message });
  }
};

// DELETE /api/customers/:id/permanent — only a customer added by mistake: no jobs and no invoices (also
// deleted ones), because those records must be kept. Needs a reason; the full record goes into the activity log.
// A customer with history is closed instead (DELETE /api/customers/:id).
exports.removeCustomer = async (req, res) => {
  try {
    await ensureCustomerSchema();
    const { id } = req.params;
    const reason = String(req.body?.reason || "").trim();
    if (reason.length < 5) return res.status(400).json({ field: "reason", message: "Give a reason for deleting this customer (at least 5 characters)." });
    const [[existing]] = await db.query(`SELECT * FROM customers WHERE id = ?`, [id]);
    if (!existing) return res.status(404).json({ message: "Customer not found." });
    const names = [existing.company_name, ...formerNames(existing)];
    const [[jobs]] = await db.query(
      `SELECT COUNT(*) AS n FROM trips t WHERE t.customer_id = ? OR t.client_name IN (?)
         OR EXISTS (SELECT 1 FROM job_goods g WHERE g.trip_id = t.id AND (g.customer_id = ? OR g.client_name IN (?)))`, [id, names, id, names]);
    const [[invoices]] = await db.query(`SELECT COUNT(*) AS n FROM invoices WHERE client_name IN (?)`, [names]);
    if (Number(jobs.n) || Number(invoices.n)) {
      return res.status(409).json({
        code: "CUSTOMER_HAS_HISTORY",
        message: `${existing.company_name} has ${Number(jobs.n)} job(s) and ${Number(invoices.n)} invoice(s), which must be kept for your records. Close the account instead: they will no longer be offered when booking.`
      });
    }
    await db.query(`DELETE FROM customers WHERE id = ?`, [id]);
    await logActivity(req, {
      module: "customers", action: "delete", entityType: "customer", entityId: id, entityLabel: existing.company_name,
      details: { reason, deleted_record: existing }
    });
    res.json({ message: "Customer deleted." });
  } catch (err) {
    res.status(500).json({ message: "Customer delete error", error: err.message });
  }
};

exports.deleteCustomer = async (req, res) => {
  try {
    const { id } = req.params;
    const [[existing]] = await db.query(`SELECT id, company_name, account_status FROM customers WHERE id = ?`, [id]);
    if (!existing) return res.status(404).json({ message: "Customer not found." });

    await db.query(`UPDATE customers SET account_status='closed' WHERE id=?`, [id]);
    await logActivity(req, {
      module: "customers",
      action: "delete",
      entityType: "customer",
      entityId: id,
      entityLabel: existing.company_name,
      details: { changes: buildChangeSet(existing, { ...existing, account_status: "closed" }, ["account_status"]) }
    });
    res.json({ message: "Customer closed." });
  } catch (err) {
    res.status(500).json({ message: "Customer delete error", error: err.message });
  }
};
