// One set of rules for an office login, whether the person asks for it, or an admin adds or corrects it.
const db = require("../db/connection");
const { normalizePhone } = require("./ukContact");

// Work areas on the access request form. The key is stored, the label is shown.
const DEPARTMENTS = {
  finance: "Finance",
  billing: "Billing",
  trips: "Dispatch Planning",
  jobs: "Job Management",
  customers: "Customers",
  tracking: "Live Tracking",
  drivers: "Driver Management",
  vehicles: "Vehicle Management",
  maintenance: "Maintenance"
};
// Older accounts may hold free text; it is shown as it was typed.
const departmentLabel = key => (Object.hasOwn(DEPARTMENTS, key) ? DEPARTMENTS[key] : key || null);

const MIN_PASSWORD = 8;
function passwordIssue(password) {
  const text = String(password || "");
  if (text.trim().length < MIN_PASSWORD) return `The password must be at least ${MIN_PASSWORD} characters.`;
  if (Buffer.byteLength(text) > 72) return "The password can be 72 characters at most.";
  return null;
}

// Returns { details } or { issue: { field, message } }. saved: the account as it is; an old work area or phone number that is not changed may stay.
function checkDetails(body = {}, { required = [], saved = {} } = {}) {
  const text = key => String(body?.[key] ?? "").replace(/\s+/g, " ").trim();
  const details = { name: text("name"), email: text("email").toLowerCase(), department: text("department"), jobTitle: text("jobTitle") };
  const no = (field, message) => ({ issue: { field, message } });
  if (!details.name) return no("name", "Enter the full name.");
  if (details.name.includes("@")) return no("name", "Enter the full name, not an email address.");
  if (details.name.length > 100) return no("name", "The name can be 100 characters at most.");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(details.email)) return no("email", "Enter a valid work email address.");
  if (details.email.length > 150) return no("email", "The email can be 150 characters at most.");
  if (!details.department && required.includes("department")) return no("department", "Choose the work area.");
  if (details.department && !Object.hasOwn(DEPARTMENTS, details.department) && details.department !== saved.department) return no("department", "Choose a work area from the list.");
  if (!details.jobTitle && required.includes("jobTitle")) return no("jobTitle", "Enter the job title.");
  if (details.jobTitle.length > 120) return no("jobTitle", "The job title can be 120 characters at most.");
  const typed = text("phone");
  const phone = typed && typed === saved.phone ? { value: typed } : normalizePhone(typed);
  if (phone.error) return no("phone", typed.length > 30 ? "The phone number is too long. Use a number such as 07911 123456." : phone.error);
  return { details: { ...details, phone: phone.value || null, department: details.department || null, jobTitle: details.jobTitle || null } };
}

async function nextEmployeeCode() {
  for (;;) {
    const code = `EMP-${String(Math.floor(Math.random() * 1e6)).padStart(6, "0")}`;
    const [[taken]] = await db.query("SELECT id FROM users WHERE employee_code = ? LIMIT 1", [code]);
    if (!taken) return code;
  }
}

module.exports = { DEPARTMENTS, checkDetails, departmentLabel, nextEmployeeCode, passwordIssue };
