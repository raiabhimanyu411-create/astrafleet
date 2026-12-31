import { asLabel } from "../../utils/titleCase";
import { TitleActions } from "../../components/PanelLayout";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { addEmployee, deleteEmployee, getEmployees, resetEmployeePassword, updateEmployeeAccess, updateEmployeeDetails } from "../../api/adminApi";
import { subscribeActivity } from "../../api/realtime";
import { confirmDialog, formDialog } from "../../components/AppDialog";
import { StateNotice } from "../../components/StateNotice";
import { AdminWorkspaceLayout } from "./AdminWorkspaceLayout";
import "./AdminEmployeesPage.css";
import { apiErrorField, apiErrorMessage } from "../../utils/apiError";

const moduleLabels = {
  jobs: "Jobs",
  customers: "Customers",
  trips: "Dispatch",
  drivers: "Drivers",
  vehicles: "Vehicles",
  maintenance: "Maintenance",
  finance: "Finance",
  billing: "Billing",
  tracking: "Live Tracking",
  alerts: "Alerts"
};


const statusMeta = {
  pending: { label: "Pending Review", tone: "warning" },
  active: { label: "Active", tone: "success" },
  rejected: { label: "Access Off", tone: "danger" }
};

const statusOptions = [
  { value: "active", label: "Active", hint: "Can log in and use the pages below." },
  { value: "pending", label: "Pending Review", hint: "Cannot log in until approved." },
  { value: "rejected", label: "Access Off", hint: "Login blocked. Pages are kept if you turn it back on." }
];

function sameModules(a = [], b = []) {
  return [...a].sort().join("|") === [...b].sort().join("|");
}

function initials(name = "") {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0].toUpperCase()).join("") || "?";
}

function StatusBadge({ status }) {
  const meta = statusMeta[status] || { label: status, tone: "neutral" };
  return <span className={`emp-badge ${meta.tone}`}>{asLabel(meta.label)}</span>;
}

function PagesSummary({ modules, muted }) {
  if (!modules.length) return <span className="emp-muted">No Pages</span>;
  const shown = modules.slice(0, 3);
  return (
    <div className={`emp-page-chips${muted ? " muted" : ""}`}>
      {shown.map((module) => <span key={module}>{moduleLabels[module] || module}</span>)}
      {modules.length > shown.length && <span className="more">+{modules.length - shown.length}</span>}
    </div>
  );
}

const MIN_PASSWORD = 8;
const detailsOf = (employee) => ({
  name: employee.name || "", email: employee.email || "", phone: employee.phone || "",
  department: employee.departmentKey || "", jobTitle: employee.jobTitle || ""
});
const sameDetails = (a, b) => Object.keys(a).every((key) => a[key].trim() === b[key]);

// What the chosen role does and does not see, in the same words when adding and when managing.
function MoneyNote({ role, modules }) {
  if (role?.money) return <p className="emp-inline-note warning">This role sees job cost, profit and margins.</p>;
  const money = ["finance", "billing"].filter((key) => modules.includes(key)).map((key) => moduleLabels[key]);
  return (
    <p className="emp-inline-note">
      Job cost, profit and margins are hidden{role ? " from this role" : " without a role"}. The customer&apos;s price stays visible
      {money.length ? `, and the ${money.join(" and ")} ${money.length > 1 ? "pages show" : "page shows"} invoice amounts` : ""}.
    </p>
  );
}

function PanelField({ label, error, children }) {
  return (
    <label className={`emp-field${error ? " has-error" : ""}`}>
      <span>{label}</span>
      {children}
      {error && <small role="alert">{error}</small>}
    </label>
  );
}

// Side panel shared by Add and Manage. Escape, a click outside, × and Cancel ask first when something would be lost.
function SidePanel({ title, subtitle, avatar, dirty, busy, onClose, footer, children }) {
  const asking = useRef(false);

  const requestClose = useCallback(async () => {
    if (busy || asking.current) return;
    if (dirty) {
      asking.current = true;
      const leave = await confirmDialog({ title: "Discard Your Changes?", message: "What you changed here has not been saved.", confirmLabel: "Discard", cancelLabel: "Keep Editing", tone: "danger" });
      asking.current = false;
      if (!leave) return;
    }
    onClose();
  }, [busy, dirty, onClose]);

  useEffect(() => {
    // defaultPrevented: that Escape closed a dialog on top of this panel.
    const onKey = (e) => { if (e.key === "Escape" && !e.defaultPrevented) requestClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [requestClose]);

  return (
    <div className="emp-panel-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) requestClose(); }}>
      <aside className="emp-panel" role="dialog" aria-modal="true" aria-labelledby="emp-panel-title">
        <header className="emp-panel-head">
          <div className="emp-person">
            {avatar && <span className="emp-avatar large">{avatar}</span>}
            <div>
              <h2 id="emp-panel-title">{title}</h2>
              <p>{subtitle}</p>
            </div>
          </div>
          <button className="emp-icon-btn" type="button" aria-label="Close" onClick={requestClose} disabled={busy}>×</button>
        </header>
        <div className="emp-panel-body">{children}</div>
        <footer className="emp-panel-foot">{footer(requestClose)}</footer>
      </aside>
    </div>
  );
}

const emptyEmployee = { name: "", email: "", phone: "", workspaceRole: "", password: "" };

function AddEmployeePanel({ roles, onClose, onSaved }) {
  const [form, setForm] = useState(emptyEmployee);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState({ field: "", text: "" });
  const role = roles.find((item) => item.key === form.workspaceRole);
  const dirty = Object.values(form).some(Boolean);
  const set = (key) => (e) => { const { value } = e.target; setForm((now) => ({ ...now, [key]: value })); setError({ field: "", text: "" }); };
  const errorOf = (key) => (error.field === key ? error.text : "");

  async function handleSubmit(e) {
    e.preventDefault();
    if (!form.name.trim()) return setError({ field: "name", text: "Enter the full name." });
    if (!form.email.trim()) return setError({ field: "email", text: "Enter the work email." });
    if (!form.workspaceRole) return setError({ field: "workspaceRole", text: "Choose a job role." });
    if (form.password.trim().length < MIN_PASSWORD) return setError({ field: "password", text: "Use at least 8 characters." });
    setSaving(true);
    try {
      await addEmployee(form);
      return await onSaved(`${form.name.trim()} can sign in now. Give them the email and password in person or by phone.`);
    } catch (err) {
      setError({ field: apiErrorField(err) || "", text: apiErrorMessage(err, "Could not add the employee.") });
      return setSaving(false);
    }
  }

  return (
    <SidePanel
      title="Add Employee"
      subtitle="They can sign in as soon as you save."
      dirty={dirty}
      busy={saving}
      onClose={onClose}
      footer={(cancel) => (
        <>
          {error.text && !error.field && <p className="emp-inline-note danger" role="alert">{error.text}</p>}
          <div className="emp-panel-actions">
            <button className="emp-btn primary" type="submit" form="emp-add-form" disabled={saving}>{saving ? "Adding…" : "Add Employee"}</button>
            <button className="emp-btn" type="button" onClick={cancel} disabled={saving}>Cancel</button>
          </div>
        </>
      )}
    >
      <form id="emp-add-form" className="emp-form" onSubmit={handleSubmit} noValidate autoComplete="off">
        <PanelField label="Full Name" error={errorOf("name")}>
          <input className="emp-input" value={form.name} onChange={set("name")} maxLength={100} autoFocus />
        </PanelField>
        <PanelField label="Work Email" error={errorOf("email")}>
          <input className="emp-input" type="email" value={form.email} onChange={set("email")} maxLength={150} placeholder="name@company.co.uk" />
        </PanelField>
        <PanelField label="Phone (Optional)" error={errorOf("phone")}>
          <input className="emp-input" type="tel" value={form.phone} onChange={set("phone")} maxLength={30} placeholder="07911 123456" />
        </PanelField>
        <PanelField label="Job Role" error={errorOf("workspaceRole")}>
          <select className="emp-input" value={form.workspaceRole} onChange={set("workspaceRole")}>
            <option value="">Choose a Role</option>
            {roles.map((item) => <option key={item.key} value={item.key}>{asLabel(item.label)}</option>)}
          </select>
        </PanelField>
        {role && (
          <>
            <p className="emp-muted emp-role-pages">Opens: {role.modules.map((key) => moduleLabels[key] || key).join(", ")}. You can change this later under Manage.</p>
            <MoneyNote role={role} modules={role.modules} />
          </>
        )}
        <PanelField label="Password" error={errorOf("password")}>
          <input className="emp-input" type="text" autoComplete="new-password" value={form.password} onChange={set("password")} placeholder="At least 8 characters" />
        </PanelField>
        <p className="emp-muted">The employee can change it with the key button next to their name.</p>
      </form>
    </SidePanel>
  );
}

function EmployeeAccessPanel({ employee, modules, departments, roles = [], onClose, onSaved, onReload }) {
  // Seeded once per open: a reload of the list must not wipe edits in progress.
  const [approvalStatus, setApprovalStatus] = useState(employee.approvalStatus);
  const [accessModules, setAccessModules] = useState(employee.accessModules || []);
  const [workspaceRole, setWorkspaceRole] = useState(employee.workspaceRole || "");
  const [details, setDetails] = useState(() => detailsOf(employee));
  const [editDetails, setEditDetails] = useState(false);
  const [password, setPassword] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState({ field: "", text: "" });

  const accessDirty = approvalStatus !== employee.approvalStatus
    || !sameModules(accessModules, employee.accessModules)
    || workspaceRole !== (employee.workspaceRole || "");
  const detailsDirty = editDetails && !sameDetails(details, detailsOf(employee));
  const dirty = accessDirty || detailsDirty || Boolean(password);
  const chosenRole = roles.find((role) => role.key === workspaceRole);
  const needsPages = approvalStatus === "active" && accessModules.length === 0;
  const clearError = () => setError({ field: "", text: "" });
  const errorOf = (key) => (error.field === key ? error.text : "");
  const setDetail = (key) => (e) => { const { value } = e.target; setDetails((now) => ({ ...now, [key]: value })); clearError(); };

  // Picking a job role ticks that role's standard pages; the admin can still change them below.
  function chooseRole(key) {
    clearError();
    setWorkspaceRole(key);
    const role = roles.find((item) => item.key === key);
    if (role) setAccessModules(role.modules.filter((module) => modules.includes(module)));
  }

  function toggleModule(module) {
    clearError();
    setAccessModules((current) => (
      current.includes(module) ? current.filter((item) => item !== module) : [...current, module]
    ));
  }

  function applyModules(next) {
    clearError();
    setAccessModules(next.filter((module) => modules.includes(module)));
  }

  // One button saves everything that was changed here: details, access and a new password.
  async function handleSave() {
    if (password && password.trim().length < MIN_PASSWORD) return setError({ field: "password", text: "Use at least 8 characters." });
    clearError();
    setSaving(true);
    try {
      if (detailsDirty) await updateEmployeeDetails(employee.id, details);
      if (accessDirty) await updateEmployeeAccess(employee.id, { approvalStatus, accessModules, workspaceRole: workspaceRole || null });
      if (password) await resetEmployeePassword(employee.id, password);
      return await onSaved(`Saved for ${detailsDirty ? details.name.trim() : employee.name}.${password ? " Give them the new password in person or by phone. They must sign in again." : ""}`);
    } catch (err) {
      const field = apiErrorField(err) || "";
      setError({ field, text: apiErrorMessage(err, "Could not save the changes.") });
      setSaving(false);
      return onReload();   // an earlier part may already be saved
    }
  }

  async function handleDelete() {
    const pending = employee.approvalStatus === "pending";
    const values = await formDialog({
      title: pending ? "Delete This Request?" : "Delete This Employee?",
      message: `${employee.name} (${employee.email}) ${pending ? "will not get a login" : "is signed out at once and can no longer sign in"}. What they did stays in the Activity Report. This cannot be undone.${pending ? "" : " To stop them for a while only, use Access Off instead."}`,
      fields: [{ name: "reason", label: "Reason", type: "textarea", required: true, minLength: 5, placeholder: pending ? "E.g. Asked twice" : "E.g. Left the company" }],
      confirmLabel: "Delete",
      tone: "danger"
    });
    if (!values) return;
    clearError();
    setSaving(true);
    try {
      await deleteEmployee(employee.id, { reason: values.reason, reasonCategory: "other" });
      await onSaved(`${employee.name} deleted.`);
    } catch (err) {
      setError({ field: "", text: apiErrorMessage(err, "Could not delete the employee.") });
      setSaving(false);
    }
  }

  return (
    <SidePanel
      title={employee.name}
      subtitle={`${employee.jobTitle || employee.workspaceRoleLabel || "Role Not Set"}${employee.department ? ` · ${employee.department}` : ""}`}
      avatar={initials(employee.name)}
      dirty={dirty}
      busy={saving}
      onClose={onClose}
      footer={(cancel) => (
        <>
          {error.text && <p className="emp-inline-note danger" role="alert">{error.text}</p>}
          <div className="emp-panel-actions">
            <button className="emp-btn primary" type="button" onClick={handleSave} disabled={saving || !dirty || needsPages}>
              {saving ? "Saving…" : "Save Changes"}
            </button>
            <button className="emp-btn" type="button" onClick={cancel} disabled={saving}>Cancel</button>
            <button className="emp-btn subtle danger" type="button" onClick={handleDelete} disabled={saving}>Delete</button>
          </div>
        </>
      )}
    >
      {editDetails ? (
        <div className="emp-form">
          <PanelField label="Full Name" error={errorOf("name")}>
            <input className="emp-input" value={details.name} onChange={setDetail("name")} maxLength={100} autoFocus />
          </PanelField>
          <PanelField label="Work Email (Used to Sign In)" error={errorOf("email")}>
            <input className="emp-input" type="email" value={details.email} onChange={setDetail("email")} maxLength={150} />
          </PanelField>
          <PanelField label="Phone" error={errorOf("phone")}>
            <input className="emp-input" type="tel" value={details.phone} onChange={setDetail("phone")} maxLength={30} placeholder="07911 123456" />
          </PanelField>
          <PanelField label="Job Title" error={errorOf("jobTitle")}>
            <input className="emp-input" value={details.jobTitle} onChange={setDetail("jobTitle")} maxLength={120} />
          </PanelField>
          <PanelField label="Work Area" error={errorOf("department")}>
            <select className="emp-input" value={details.department} onChange={setDetail("department")}>
              <option value="">Not Set</option>
              {employee.departmentKey && !departments.some((item) => item.key === employee.departmentKey) && <option value={employee.departmentKey}>{employee.department}</option>}
              {departments.map((item) => <option key={item.key} value={item.key}>{item.label}</option>)}
            </select>
          </PanelField>
        </div>
      ) : (
        <>
          <dl className="emp-details">
            <div><dt>Email</dt><dd>{employee.email}</dd></div>
            <div><dt>Phone</dt><dd>{employee.phone || "—"}</dd></div>
            <div><dt>Employee Code</dt><dd>{employee.employeeCode || "—"}</dd></div>
            <div><dt>Registered</dt><dd>{employee.createdAt}</dd></div>
            <div><dt>Last Login</dt><dd>{employee.lastLogin || "Never"}</dd></div>
          </dl>
          <button className="emp-chip-btn" type="button" onClick={() => { setDetails(detailsOf(employee)); setEditDetails(true); }}>Edit Details</button>
        </>
      )}

      <section className="emp-panel-section">
        <h3>Login Status</h3>
        <div className="emp-status-options" role="radiogroup" aria-label="Login status">
          {statusOptions.map((option) => (
            <label className={`emp-status-option${approvalStatus === option.value ? " selected" : ""}`} key={option.value}>
              <input
                type="radio"
                name="approvalStatus"
                value={option.value}
                checked={approvalStatus === option.value}
                onChange={() => { setApprovalStatus(option.value); clearError(); }}
              />
              <span>
                <strong>{asLabel(option.label)}</strong>
                <small>{option.hint}</small>
              </span>
            </label>
          ))}
        </div>
      </section>

      <section className="emp-panel-section">
        <div className="emp-section-head">
          <h3>Job Role</h3>
          <span className="emp-muted">Sets Their Home Dashboard</span>
        </div>
        <div className="emp-role-options" role="radiogroup" aria-label="Job role">
          {roles.map((role) => (
            <label className={`emp-role-option${workspaceRole === role.key ? " selected" : ""}`} key={role.key}>
              <input type="radio" name="workspaceRole" value={role.key} checked={workspaceRole === role.key} onChange={() => chooseRole(role.key)} />
              <span>
                <strong>{asLabel(role.label)}</strong>
                <small>{role.summary}</small>
              </span>
            </label>
          ))}
          <label className={`emp-role-option${workspaceRole === "" ? " selected" : ""}`}>
            <input type="radio" name="workspaceRole" value="" checked={workspaceRole === ""} onChange={() => { setWorkspaceRole(""); clearError(); }} />
            <span>
              <strong>No Role</strong>
              <small>Only the pages ticked below, without cost and profit.</small>
            </span>
          </label>
        </div>
        <MoneyNote role={chosenRole} modules={accessModules} />
      </section>

      <section className="emp-panel-section">
        <div className="emp-section-head">
          <h3>Pages This Employee Can Open</h3>
          <span className="emp-muted">{accessModules.length} of {modules.length}</span>
        </div>
        <div className="emp-presets">
          {chosenRole && (
            <button
              className={`emp-chip-btn${sameModules(accessModules, chosenRole.modules.filter((m) => modules.includes(m))) ? " selected" : ""}`}
              type="button"
              onClick={() => applyModules(chosenRole.modules)}
            >
              {asLabel(chosenRole.label)} Pages
            </button>
          )}
          <button className={`emp-chip-btn${accessModules.length === modules.length ? " selected" : ""}`} type="button" onClick={() => applyModules(modules)}>All Pages</button>
          <button className="emp-chip-btn subtle" type="button" onClick={() => applyModules([])} disabled={!accessModules.length}>Clear</button>
        </div>
        <div className="emp-module-grid">
          {modules.map((module) => (
            <label className={`emp-check${accessModules.includes(module) ? " checked" : ""}`} key={module}>
              <input type="checkbox" checked={accessModules.includes(module)} onChange={() => toggleModule(module)} />
              <span>{moduleLabels[module] || module}</span>
            </label>
          ))}
        </div>
        {needsPages && <p className="emp-inline-note warning">Select at least one page to make this employee active.</p>}
      </section>

      <section className="emp-panel-section">
        <div className="emp-form">
          <PanelField label="New Password (Only If They Forgot It)" error={errorOf("password")}>
            <input
              className="emp-input"
              type="text"
              autoComplete="new-password"
              placeholder="At least 8 characters"
              value={password}
              onChange={(e) => { setPassword(e.target.value); clearError(); }}
              disabled={saving}
            />
          </PanelField>
          <p className="emp-muted">Set with Save Changes. They are signed out everywhere, and a pause after wrong passwords ends.</p>
        </div>
      </section>
    </SidePanel>
  );
}

export function AdminEmployeesPage() {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("");
  const [moduleFilter, setModuleFilter] = useState("");
  const [editingId, setEditingId] = useState(null);
  const [adding, setAdding] = useState(false);
  const [notice, setNotice] = useState("");
  const lastLoad = useRef(0);

  const load = useCallback(() => {
    const turn = ++lastLoad.current;   // a slow older answer must not replace a newer one
    return getEmployees()
      .then((res) => {
        if (turn !== lastLoad.current) return;
        setData(res.data);
        setError("");
      })
      .catch((err) => { if (turn === lastLoad.current) setError(apiErrorMessage(err, "Could not load employee access requests.")); })
      .finally(() => setLoading(false));
  }, []);

  // The list keeps itself up to date: a new request, a sign-in, or another admin's change.
  useEffect(() => {
    load();
    return subscribeActivity((event) => {
      if (!event || event.module === "employees" || event.action === "login") load();
    });
  }, [load]);

  useEffect(() => {
    if (!notice) return undefined;
    const timer = window.setTimeout(() => setNotice(""), 12000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const allEmployees = useMemo(() => data?.employees || [], [data]);
  const modules = data?.modules || [];

  const counts = useMemo(() => allEmployees.reduce((acc, employee) => {
    acc[employee.approvalStatus] = (acc[employee.approvalStatus] || 0) + 1;
    if (employee.approvalStatus === "active" && employee.accessModules.length === 0) acc.gaps += 1;
    return acc;
  }, { pending: 0, active: 0, rejected: 0, gaps: 0 }), [allEmployees]);

  const employees = useMemo(() => {
    const query = search.trim().toLowerCase();
    return allEmployees.filter((employee) => {
      if (status && employee.approvalStatus !== status) return false;
      if (moduleFilter && !employee.accessModules.includes(moduleFilter)) return false;
      if (!query) return true;
      return [employee.name, employee.email, employee.employeeCode, employee.department, employee.jobTitle, employee.workspaceRoleLabel, employee.phone]
        .some((value) => value?.toLowerCase().includes(query));
    });
  }, [allEmployees, moduleFilter, search, status]);

  const editingEmployee = allEmployees.find((employee) => employee.id === editingId) || null;
  const hasFilters = Boolean(search || status || moduleFilter);

  const summaryCards = [
    { key: "", label: "All Employees", value: allEmployees.length, tone: "neutral" },
    { key: "pending", label: "Pending Review", value: counts.pending, tone: counts.pending ? "warning" : "neutral" },
    { key: "active", label: "Active", value: counts.active, tone: "success" },
    { key: "rejected", label: "Access Off", value: counts.rejected, tone: "danger" }
  ];

  function clearFilters() {
    setSearch("");
    setStatus("");
    setModuleFilter("");
  }

  async function handleSaved(message) {
    await load();
    setEditingId(null);
    setAdding(false);
    setNotice(message);
  }

  return (
    <AdminWorkspaceLayout
      badge="Employee Access Control"
      title="Employees"
      description="Approve employees and assign the pages they can use."
      highlights={[]}
      hideHeaderIntro
      className="employees-page-shell"
    >
      <div className="emp-command-bar">
        <div className="emp-summary" aria-label="Employee summary">
          {summaryCards.map((card) => (
            <button
              className={`emp-summary-card ${card.tone}${status === card.key ? " active" : ""}`}
              key={card.label}
              type="button"
              aria-pressed={status === card.key}
              onClick={() => setStatus(card.key)}
            >
              <span>{asLabel(card.label)}</span>
              <strong>{card.value}</strong>
            </button>
          ))}
        </div>
        <TitleActions>
          <button className="emp-btn" type="button" onClick={() => { setLoading(true); load(); }} disabled={loading}>Refresh</button>
          <button className="emp-btn primary" type="button" onClick={() => setAdding(true)} disabled={!data}>Add Employee</button>
        </TitleActions>
      </div>

      <StateNotice loading={loading && !data} error={error} />

      {counts.gaps > 0 && (
        <p className="emp-inline-note warning banner">
          {counts.gaps === 1 ? "1 active employee has" : `${counts.gaps} active employees have`} no pages assigned and will see an empty workspace.
        </p>
      )}
      {notice && <p className="emp-inline-note success banner" role="status">{notice}</p>}

      <section className="content-card emp-table-card">
        <div className="emp-toolbar">
          <input
            className="emp-input"
            type="search"
            placeholder="Search by name, email, code, role or department"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <select className="emp-input" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
            <option value="">All Statuses</option>
            <option value="pending">Pending Review</option>
            <option value="active">Active</option>
            <option value="rejected">Access Off</option>
          </select>
          <select className="emp-input" value={moduleFilter} onChange={(e) => setModuleFilter(e.target.value)} aria-label="Page">
            <option value="">All Pages</option>
            {modules.map((module) => (
              <option key={module} value={module}>{moduleLabels[module] || module}</option>
            ))}
          </select>
          <button className="emp-btn subtle" disabled={!hasFilters} type="button" onClick={clearFilters}>Clear Filters</button>
          <span className="emp-muted emp-count">{employees.length} of {allEmployees.length}</span>
        </div>

        <div className="emp-table-shell">
          <table className="emp-table">
            <thead>
              <tr>
                <th>Employee</th>
                <th>Role</th>
                <th>Code</th>
                <th>Registered</th>
                <th>Last Login</th>
                <th>Status</th>
                <th>Pages</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {employees.map((employee) => (
                <tr key={employee.id} onClick={() => setEditingId(employee.id)}>
                  <td>
                    <div className="emp-person">
                      <span className="emp-avatar">{initials(employee.name)}</span>
                      <div>
                        <strong>{employee.name}</strong>
                        <small>{employee.email}</small>
                      </div>
                    </div>
                  </td>
                  <td>
                    <span className="emp-cell-main">{employee.jobTitle || employee.workspaceRoleLabel || "—"}</span>
                    <small>{[employee.jobTitle && employee.workspaceRoleLabel !== employee.jobTitle && employee.workspaceRoleLabel, employee.department].filter(Boolean).join(" · ")}</small>
                  </td>
                  <td className="emp-mono">{employee.employeeCode || "—"}</td>
                  <td>{employee.createdAt}</td>
                  <td>{employee.lastLogin || <span className="emp-muted">Never</span>}</td>
                  <td><StatusBadge status={employee.approvalStatus} /></td>
                  <td><PagesSummary modules={employee.accessModules} muted={employee.approvalStatus !== "active"} /></td>
                  <td className="emp-actions-cell">
                    <button
                      className={`emp-btn${employee.approvalStatus === "pending" ? " primary" : ""}`}
                      type="button"
                      onClick={(e) => { e.stopPropagation(); setEditingId(employee.id); }}
                    >
                      {employee.approvalStatus === "pending" ? "Review" : "Manage"}
                    </button>
                  </td>
                </tr>
              ))}
              {!loading && employees.length === 0 && (
                <tr className="emp-empty-row">
                  <td colSpan="8">
                    {hasFilters ? "No employees match these filters." : "No employees yet. Add the first one with Add Employee."}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      {editingEmployee && (
        <EmployeeAccessPanel
          key={editingEmployee.id}
          employee={editingEmployee}
          modules={modules}
          departments={data?.departments || []}
          roles={data?.workspaceRoles || []}
          onClose={() => setEditingId(null)}
          onSaved={handleSaved}
          onReload={load}
        />
      )}
      {adding && <AddEmployeePanel roles={data?.workspaceRoles || []} onClose={() => setAdding(false)} onSaved={handleSaved} />}
    </AdminWorkspaceLayout>
  );
}
