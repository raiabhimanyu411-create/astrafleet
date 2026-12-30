// The Activity Report in plain words: what somebody did, what changed (old and new value) and what else is known.
// Rows are written by many screens over time, so every shape that was ever saved is read here.
const { fmtUkDateTime } = require("./jobDateTimes");

const NOUNS = {
  job: "job", trip: "job", payout: "supplier payment", invoice: "invoice", customer: "customer", driver: "driver", vehicle: "truck", trailer: "trailer", trolley: "trailer",
  employee: "employee", user: "login", admin_profile: "their own account", system_settings: "settings", database: "", alert: "alert", route: "saved route",
  vehicle_document: "truck document", driver_document: "driver document", maintenance_job: "maintenance job", maintenance_record: "maintenance record", maintenance_part: "part",
  vehicle_inspection: "truck check", vehicle_tracking: "tracking of truck", defect_report: "defect", compliance_inspection: "safety inspection", compliance_provider: "maintenance provider"
};
// "%" stands for the name of the record.
const SENTENCES = {
  login: "Signed in", logout: "Signed out", login_failed: "Wrong password for %", access_request: "Asked for a login", password_change: "Changed their own password",
  password_reset: "Reset the password of %", access_update: "Changed the access of %", payment_recorded: "Recorded a payment on invoice %", payment_removed: "Removed a payment from invoice %",
  credit_note: "Made a credit note for invoice %", credit_removed: "Removed a credit note from invoice %", compliance_override: "Sent out % with an override",
  alert_taken: "Took on the alert %", alert_released: "Gave back the alert %", close: "Closed the alert %", message: "Sent a chat message to %", note: "Added a note to %",
  shift_start: "Started their shift", shift_end: "Ended their shift", expense: "Sent an expense", defect: "Reported a defect on %", walkaround: "Did the walkaround check",
  breakdown: "Reported a breakdown of %", job_create: "Planned maintenance: %", job_update: "Changed maintenance: %", job_complete: "Completed maintenance: %", bill_status: "Changed the bill of maintenance: %",
  undo_completion: "Undid the completion of %", detach_document: "Removed the document of %", reconcile_fleet: "Refreshed the maintenance list", defect_workflow: "Moved on the defect %",
  vor_start: "Took a truck or trailer off the road: %", vor_update: "Changed the off-road details: %", vor_end: "Put a truck or trailer back on the road: %", vor_clear: "Put a truck or trailer back on the road: %",
  compliance_inspection_submit: "Submitted the safety inspection %", compliance_inspection_approved: "Approved the safety inspection of %", compliance_inspection_returned: "Sent back the safety inspection of %",
  inspection_repair_verified: "Verified the repair %", mot_result_recorded: "Recorded the MOT result of %", inspection_frequency_changed: "Changed how often % is inspected",
  maintenance_provider_added: "Added the maintenance provider %", safety_recall_recorded: "Recorded the safety recall %", safety_recall_verified: "Verified a safety recall",
  daily_walkaround_recorded: "Recorded the daily check %", missed_inspection_recorded: "Recorded the missed inspection %"
};
const VERBS = { create: "Added", update: "Changed", inline_update: "Changed", status_update: "Changed the status of", delete: "Deleted", restore: "Brought back", archive: "Archived" };
const AREAS = {
  jobs: { label: "Jobs and Dispatch", modules: ["jobs", "trips"] }, customers: { label: "Customers", modules: ["customers"] }, vehicles: { label: "Vehicles", modules: ["vehicles"] },
  drivers: { label: "Drivers", modules: ["drivers"] }, maintenance: { label: "Maintenance", modules: ["maintenance"] }, tracking: { label: "Live Tracking", modules: ["tracking"] },
  finance: { label: "Finance", modules: ["finance"] }, billing: { label: "Billing", modules: ["billing"] }, alerts: { label: "Alerts", modules: ["alerts"] },
  employees: { label: "Employees", modules: ["employees"] }, settings: { label: "Settings", modules: ["settings"] },
  signin: { label: "Sign-Ins and Accounts", modules: ["admin", "driver", "employee_portal", "session", "profile"] }
};
const areaLabel = module => Object.values(AREAS).find(area => area.modules.includes(module))?.label || words(module);
// Kinds the page offers as buttons; everything that is not in a list (and not a page view) is a change.
const KINDS = {
  signin: ["login", "logout", "login_failed"],
  added: ["create", "job_create", "access_request", "payment_recorded", "credit_note", "note", "message", "expense", "defect", "breakdown", "walkaround", "maintenance_provider_added",
    "safety_recall_recorded", "mot_result_recorded", "daily_walkaround_recorded", "missed_inspection_recorded", "compliance_inspection_submit"],
  deleted: ["delete", "payment_removed", "credit_removed", "detach_document"]
};
const kindOf = action => Object.keys(KINDS).find(kind => KINDS[kind].includes(action)) || "changed";

const SHORT = { mot: "MOT", vat: "VAT", vor: "VOR", gps: "GPS", po: "PO", pod: "POD", cpc: "CPC", id: "ID", eta: "ETA", iban: "IBAN", ni: "NI", adblue: "AdBlue" };
const words = key => String(key || "").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " ").trim().split(/\s+/).map(word => SHORT[word.toLowerCase()] || word.toLowerCase()).join(" ");
const NAMES = {
  dispatch_status: "status", account_status: "account", payment_status: "payment", payout_status: "payment", company_name: "company", contact_name: "contact", client_name: "client", vendor_name: "supplier",
  amount_gbp: "amount", net_amount_gbp: "amount without VAT", freight_amount_gbp: "freight", registration_number: "registration", full_name: "name", vehicle_id: "truck", stock_qty: "stock",
  paid_in_full: "paid in full", workflow_status: "status", severity: "urgency"
};
const fieldName = key => NAMES[key] || words(String(key).replace(/_gbp$|Gbp$/, ""));
const STATUS = { in_transit: "In Transit", vor: "VOR", pending: "Sent" };
const SECRET = /password|token|signature|receipt|_data$|Data$|hash|attachment/i;

function show(value, key = "") {
  if (value == null || value === "") return "empty";
  if (typeof value === "boolean" || (/^(is_|has_)|verified$|paid_in_full|already_recorded/.test(key) && /^[01]$/.test(String(value)))) return value && String(value) !== "0" ? "Yes" : "No";
  if (/_gbp$|Gbp$/.test(key) && Number.isFinite(Number(value))) return `£${Number(value).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (Array.isArray(value)) return value.every(item => typeof item !== "object") ? value.join(", ") || "empty" : `${value.length} ${value.length === 1 ? "entry" : "entries"}`;
  if (typeof value === "object") return "updated";
  const text = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(text) || /^\d{4}-\d{2}-\d{2}[T ]00:00(:00)?(\.000Z?)?$/.test(text)) {
    return new Date(`${text.slice(0, 10)}T00:00:00Z`).toLocaleDateString("en-GB", { timeZone: "UTC", day: "2-digit", month: "short", year: "numeric" });
  }
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(text)) return fmtUkDateTime(text.replace("Z", ""));
  if (/^[[{]/.test(text)) { try { return show(JSON.parse(text), key); } catch { /* a text that only looks like JSON */ } }
  if (/status|severity|priority|type|result|treatment|method/i.test(key) && /^[a-z][a-z_]*$/.test(text)) return STATUS[text] || words(text).replace(/(^|\s)[a-z]/g, letter => letter.toUpperCase());
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

const firstCap = text => text.charAt(0).toUpperCase() + text.slice(1);
const change = (key, from, to) => (SECRET.test(key) ? { label: fieldName(key), from: null, to: "changed" } : { label: fieldName(key), from: show(from, key), to: show(to, key) });

// → [{ label, from, to }]; from or to is null when only one side is known.
function changesOf(action, details) {
  if (!details || typeof details !== "object") return [];
  const saved = details.changes;
  if (Array.isArray(saved)) return saved.map(item => ({ label: item.what || item.field || "", from: item.from == null ? null : show(item.from), to: item.to == null ? null : show(item.to) }));
  if (saved && typeof saved === "object") {
    return Object.entries(saved).filter(([key]) => !/_id$/.test(key)).map(([key, item]) => (action === "create" ? { ...change(key, null, item?.after), from: null } : change(key, item?.before, item?.after)));
  }
  if (details.status && details.from && details.status !== details.from) return [change("status", details.from, details.status)];
  return [];
}

// Other facts saved with the entry (amount, client, due date). Record numbers of the database are left out.
const NOT_FACTS = new Set(["changes", "deleted_record", "status", "from", "via", "correctsLogId", "restoredFromLogId", "role", "email_changed", "assetId", "assetType"]);
function factsOf(details) {
  if (!details || typeof details !== "object") return [];
  const facts = [
    details.deleted_with_job && ["deleted together with job", details.deleted_with_job],
    details.invoices_deleted?.length && ["invoices deleted with it", details.invoices_deleted.join(", ")],
    details.alerts_resolved?.length && ["alerts closed", details.alerts_resolved.join(", ")],
    details.restoredInvoices?.length && ["invoices brought back with it", details.restoredInvoices.join(", ")]
  ].filter(Boolean).map(([label, value]) => ({ label, value }));
  const done = new Set(["deleted_with_job", "invoices_deleted", "alerts_resolved", "restoredInvoices", ...NOT_FACTS]);
  const amended = new Set(Object.keys(Array.isArray(details.changes) ? {} : details.changes || {}));
  for (const [key, value] of Object.entries(details)) {
    if (done.has(key) || amended.has(key) || SECRET.test(key) || /_id$|Id$/.test(key) || value == null || value === "") continue;
    if (typeof value === "object" && !(Array.isArray(value) && value.length && value.every(item => typeof item !== "object"))) continue;
    facts.push({ label: fieldName(key), value: show(value, key) });
  }
  return facts;
}

const PAGES = { "/api/admin/billing": "Billing", "/api/admin/finance": "Finance", "/api/admin/alerts": "Alerts", "/api/admin/tracking": "Live Tracking", "/api/admin/trips": "Dispatch" };
function sentenceOf(row) {
  const label = String(row.entity_label || "").trim();
  if (row.action_key === "view") return `Opened ${PAGES[label.split("?")[0]] || areaLabel(row.module_key)}`;
  const noun = NOUNS[row.entity_type] ?? words(row.entity_type);
  // Labels that already say it all ("Clean database: 3 jobs") or name only the thing itself ("System settings").
  const name = row.entity_type === "system_settings" ? "the settings" : row.entity_type === "admin_profile" ? "their own account"
    : [noun, label.toLowerCase().startsWith(noun) && noun ? label.slice(noun.length).trim() : label].filter(Boolean).join(" ") || "a record";
  const template = SENTENCES[row.action_key];
  if (template) return template.replace("%", () => (row.action_key === "note" || row.action_key === "defect" ? name : label || name)).trim();
  if (row.entity_type === "database") return label;
  return VERBS[row.action_key] ? `${VERBS[row.action_key]} ${name}` : `${firstCap(words(row.action_key))}: ${name}`;
}

const REASONS = { duplicate: "Duplicate", client_request: "Client Request", incorrect_amount: "Incorrect Amount", wrong_assignment: "Wrong Assignment", compliance_issue: "Compliance Issue", data_correction: "Data Correction" };

// row: a row of activity_logs with details already read from JSON.
function describeActivity(row) {
  return {
    text: sentenceOf(row), kind: kindOf(row.action_key), area: areaLabel(row.module_key),
    changes: changesOf(row.action_key, row.details).map(item => ({ ...item, label: firstCap(item.label) })),
    facts: factsOf(row.details).map(item => ({ ...item, label: firstCap(item.label) })),
    reason: row.reason || "", reasonCategory: REASONS[row.reason_category] || ""
  };
}

module.exports = { AREAS, KINDS, describeActivity };
