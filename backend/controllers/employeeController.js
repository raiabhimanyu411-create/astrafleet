// Employees page (admin only): office logins, their job role, their pages and their password.
const bcrypt = require("bcrypt");
const db = require("../db/connection");
const { clearLoginPause } = require("../middleware/loginLimit");
const { buildChangeSet, ensureSessionSchema, leaveLiveRooms, logActivity, requireDeleteReason, revokeUserSessions } = require("../utils/auditLogger");
const { freeAlerts } = require("../utils/officeAlerts");
const { DEPARTMENTS, checkDetails, departmentLabel, nextEmployeeCode, passwordIssue } = require("../utils/officeLogin");
const { WORKSPACE_ROLES, isWorkspaceRole, workspaceRoleList } = require("../utils/workspaceRoles");
const { employeeModules, ensureEmployeeAuthSchema, parseAccessModules } = require("./authController");

const STATUS_LABELS = { pending: "Pending Review", active: "Active", rejected: "Access Off" };
const PAGE_LABELS = { jobs: "Jobs", customers: "Customers", trips: "Dispatch", drivers: "Drivers", vehicles: "Vehicles", maintenance: "Maintenance", finance: "Finance", billing: "Billing", tracking: "Live Tracking", alerts: "Alerts" };
const DAY = new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "short", year: "numeric" });
const DAY_TIME = new Intl.DateTimeFormat("en-GB", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });

const roleOf = row => (isWorkspaceRole(row.workspace_role) ? row.workspace_role : null);
const roleLabel = key => (key ? WORKSPACE_ROLES[key].label : "No Role");
const pageNames = list => [...employeeModules].filter(key => list.includes(key)).map(key => PAGE_LABELS[key] || key).join(", ");

const handle = (what, run) => async (req, res) => {
  try {
    await ensureEmployeeAuthSchema();
    await run(req, res);
  } catch (error) {
    if (error.code === "ER_DUP_ENTRY") return res.status(409).json({ field: "email", message: "This email already has an account." });
    console.error(`${what}:`, error);
    res.status(500).json({ message: what });
  }
};
const readEmployee = async req => {
  const [[row]] = await db.query("SELECT * FROM users WHERE id = ? AND role = 'employee'", [Number(req.params.id) || 0]);
  return row || null;
};
const log = (req, action, row, extra = {}) => logActivity(req, { module: "employees", action, entityType: "employee", entityId: row.id, entityLabel: row.name, ...extra });
const notFound = res => res.status(404).json({ message: "Employee not found." });

exports.getEmployees = handle("Could not load employees", async (_req, res) => {
  await ensureSessionSchema();
  const [rows] = await db.query(
    `SELECT u.id, u.name, u.email, u.employee_code, u.phone, u.department, u.job_title, u.approval_status, u.access_modules,
            u.workspace_role, u.created_at, s.last_login
     FROM users u LEFT JOIN (SELECT user_id, MAX(login_at) AS last_login FROM user_sessions GROUP BY user_id) s ON s.user_id = u.id
     WHERE u.role = 'employee'
     ORDER BY u.approval_status = 'pending' DESC, u.created_at DESC, u.id DESC`
  );
  res.json({
    modules: [...employeeModules],
    departments: Object.entries(DEPARTMENTS).map(([key, label]) => ({ key, label })),
    workspaceRoles: workspaceRoleList(),
    employees: rows.map(row => ({
      id: row.id,
      name: row.name,
      email: row.email,
      employeeCode: row.employee_code,
      phone: row.phone,
      department: departmentLabel(row.department),
      departmentKey: row.department || "",
      jobTitle: row.job_title,
      approvalStatus: row.approval_status,
      accessModules: parseAccessModules(row.access_modules),
      workspaceRole: roleOf(row),
      workspaceRoleLabel: roleOf(row) && roleLabel(roleOf(row)),
      createdAt: row.created_at ? DAY.format(new Date(row.created_at)) : "—",
      lastLogin: row.last_login ? DAY_TIME.format(new Date(row.last_login)) : null
    }))
  });
});

// The admin adds a colleague directly: active at once, with the standard pages of the job role.
exports.createEmployee = handle("Could not add the employee", async (req, res) => {
  const { details, issue } = checkDetails(req.body);
  if (issue) return res.status(400).json(issue);
  const role = req.body.workspaceRole;
  if (!isWorkspaceRole(role)) return res.status(400).json({ field: "workspaceRole", message: "Choose a job role." });
  const weak = passwordIssue(req.body.password);
  if (weak) return res.status(400).json({ field: "password", message: weak });

  const code = await nextEmployeeCode();
  const [added] = await db.query(
    `INSERT INTO users (name, email, password, role, employee_code, phone, department, job_title, access_modules, workspace_role, approval_status)
     VALUES (?, ?, ?, 'employee', ?, ?, ?, ?, ?, ?, 'active')`,
    [details.name, details.email, await bcrypt.hash(String(req.body.password), 10), code, details.phone, details.department, details.jobTitle, JSON.stringify(WORKSPACE_ROLES[role].modules), role]
  );
  clearLoginPause(details.email);
  await log(req, "create", { id: added.insertId, name: details.name }, { details: { changes: { email: { before: null, after: details.email }, job_role: { before: null, after: roleLabel(role) } } } });
  res.status(201).json({ id: added.insertId, message: `${details.name} can sign in now.` });
});

exports.updateEmployeeDetails = handle("Could not save the details", async (req, res) => {
  const row = await readEmployee(req);
  if (!row) return notFound(res);
  const { details, issue } = checkDetails(req.body, { saved: row });
  if (issue) return res.status(400).json(issue);
  await db.query("UPDATE users SET name=?, email=?, phone=?, department=?, job_title=? WHERE id=? AND role='employee'", [details.name, details.email, details.phone, details.department, details.jobTitle, row.id]);
  const changes = buildChangeSet(
    { name: row.name, email: row.email, phone: row.phone, department: departmentLabel(row.department), job_title: row.job_title },
    { name: details.name, email: details.email, phone: details.phone, department: departmentLabel(details.department), job_title: details.jobTitle },
    ["name", "email", "phone", "department", "job_title"]
  );
  if (Object.keys(changes).length) await log(req, "update", { id: row.id, name: details.name }, { details: { changes } });
  res.json({ message: `Details saved for ${details.name}.` });
});

// Removes the login. What the person did stays in the Activity Report under their name.
exports.deleteEmployee = handle("Could not delete the employee", async (req, res) => {
  const reason = requireDeleteReason(req);
  if (!reason.ok) return res.status(400).json({ message: reason.message });
  const row = await readEmployee(req);
  if (!row) return notFound(res);
  await db.query("DELETE FROM users WHERE id = ? AND role = 'employee'", [row.id]);
  await revokeUserSessions(row.id);
  await freeAlerts({ id: row.id, role: "employee", approvalStatus: "deleted" });
  await log(req, "delete", row, { reason: reason.reason, reasonCategory: reason.reasonCategory, details: { email: row.email } });
  res.json({ message: `${row.name} deleted.` });
});

// No email service, so a forgotten password is reset here by an admin. Signs the employee out everywhere,
// and ends the pause after wrong passwords.
exports.resetEmployeePassword = handle("Could not reset the password", async (req, res) => {
  const weak = passwordIssue(req.body.password);
  if (weak) return res.status(400).json({ field: "password", message: weak });
  const row = await readEmployee(req);
  if (!row) return notFound(res);
  await db.query("UPDATE users SET password = ? WHERE id = ? AND role = 'employee'", [await bcrypt.hash(String(req.body.password), 10), row.id]);
  await revokeUserSessions(row.id);
  clearLoginPause(row.email);
  await log(req, "password_reset", row);
  res.json({ message: "Password reset. The employee must sign in again with the new password." });
});

exports.updateEmployeeAccess = handle("Could not update employee access", async (req, res) => {
  const { approvalStatus, accessModules } = req.body;
  // Role is optional: omitted = unchanged, null / "" = no role (custom pages only).
  const roleGiven = Object.hasOwn(req.body, "workspaceRole");
  const workspaceRole = req.body.workspaceRole || null;
  if (!Object.hasOwn(STATUS_LABELS, approvalStatus)) return res.status(400).json({ message: "Valid approval status is required." });
  if (workspaceRole && !isWorkspaceRole(workspaceRole)) return res.status(400).json({ message: "Unknown job role." });

  // A role with no pages ticked gets that role's standard pages.
  const wanted = Array.isArray(accessModules) && accessModules.length ? accessModules : workspaceRole ? WORKSPACE_ROLES[workspaceRole].modules : [];
  // Kept on reject too: login is blocked by status, and re-approving restores the same pages.
  const pages = [...new Set(wanted.filter(module => employeeModules.has(module)))];
  if (approvalStatus === "active" && !pages.length) return res.status(400).json({ message: "Select at least one page before approving employee login." });

  const row = await readEmployee(req);
  if (!row) return notFound(res);
  const role = roleGiven ? workspaceRole : row.workspace_role;
  await db.query("UPDATE users SET approval_status=?, access_modules=?, workspace_role=? WHERE id=? AND role='employee'", [approvalStatus, JSON.stringify(pages), role, row.id]);

  // An open page must lose at once what was taken away: live chat and job events, and alerts they were on.
  if (approvalStatus !== "active") await revokeUserSessions(row.id);
  else await leaveLiveRooms(row.id);
  await freeAlerts({ id: row.id, role: "employee", approvalStatus, accessModules: pages, workspaceRole: role });

  const changes = buildChangeSet(
    { login_status: STATUS_LABELS[row.approval_status], job_role: roleLabel(roleOf(row)), pages: pageNames(parseAccessModules(row.access_modules)) },
    { login_status: STATUS_LABELS[approvalStatus], job_role: roleLabel(isWorkspaceRole(role) ? role : null), pages: pageNames(pages) },
    ["login_status", "job_role", "pages"]
  );
  if (Object.keys(changes).length) await log(req, "access_update", row, { details: { changes } });
  res.json({ message: "Employee access updated.", approvalStatus, accessModules: pages, ...(roleGiven ? { workspaceRole } : {}) });
});
