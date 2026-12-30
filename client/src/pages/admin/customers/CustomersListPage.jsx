import { asLabel } from "../../../utils/titleCase";
import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { deleteCustomer, getCustomers, removeCustomer, updateCustomerInline } from "../../../api/customerApi";
import { StateNotice } from "../../../components/StateNotice";
import { AdminWorkspaceLayout } from "../AdminWorkspaceLayout";
import "./CustomersListPage.css";
import { confirmDialog, promptDialog } from "../../../components/AppDialog";
import { apiErrorMessage } from "../../../utils/apiError";
import { statusLabel } from "../../../components/StatusPill";

function exportCsv(name, rows) {
  const csv = rows
    .map(row => row.map(value => `"${String(value ?? "").replaceAll('"', '""')}"`).join(","))
    .join("\n");
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

function getCompanyInitials(name = "") {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "?";
  return parts.slice(0, 2).map(part => part[0]).join("").toUpperCase();
}

const STATUS_TONE = { active: "success", suspended: "warning", closed: "neutral" };

function blank(value) {
  return value === "—" ? "" : value ?? "";
}

// One box in the panel. It saves when you leave it; a value that is refused stays in the box with the reason under it.
function PanelField({ customer, field, label, value, wide, rows, problem, saveOnBlur, ...input }) {
  const Box = rows ? "textarea" : "input";
  return (
    <label className={`cu-field${wide ? " wide" : ""}`}>
      <span>{asLabel(label)}</span>
      <Box key={String(value)} className={`cu-input${problem ? " invalid" : ""}`} name={field} rows={rows} defaultValue={value} aria-invalid={Boolean(problem)} onBlur={saveOnBlur(customer, field, value)} {...input} />
      {problem && <em className="cu-field-error" role="alert">Not saved. {problem}</em>}
    </label>
  );
}

// Edits save field by field on blur, as before; the panel only reshapes the layout.
function CustomerPanel({ customer: c, showMoney, problems, savingCell, onClose, saveOnBlur, updateCell, closeAccount, removeAccount, navigate }) {
  useEffect(() => {
    function onKey(e) {
      if (e.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const saving = savingCell.startsWith(`${c.id}-`);
  const unsaved = Object.keys(problems).some(key => key !== "account");
  const box = (field, label, value, props = {}) => <PanelField customer={c} field={field} label={label} value={value} problem={problems[field]} saveOnBlur={saveOnBlur} {...props} />;

  return (
    <div className="cu-panel-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <aside className="cu-panel" role="dialog" aria-modal="true" aria-labelledby="cu-panel-title">
        <header className="cu-panel-head">
          <div className="cu-company">
            <span className="cu-avatar large" aria-hidden="true">{getCompanyInitials(c.companyName)}</span>
            <div>
              <h2 id="cu-panel-title">{c.companyName}</h2>
              <p>Customer since {c.since || "—"} · <span className={`cu-badge ${STATUS_TONE[c.status] || "neutral"}`}>{statusLabel(String(c.status || ""))}</span></p>
            </div>
          </div>
          <button className="cu-icon-btn" type="button" aria-label="Close" onClick={onClose}>×</button>
        </header>

        <div className="cu-panel-body">
          <dl className="cu-figures">
            <div><dt>Jobs</dt><dd>{c.totalTrips}</dd></div>
            {showMoney && (
              <>
                <div><dt>Invoices</dt><dd>{c.totalInvoices}</dd></div>
                <div><dt>Total Billed</dt><dd>{c.billedAmount}</dd></div>
                <div><dt>Outstanding</dt><dd className={c.outstandingValue > 0 ? "warning" : ""}>{c.outstandingAmount}</dd></div>
                <div><dt>Overdue</dt><dd className={c.overdueValue > 0 ? "danger" : ""}>{c.overdueAmount}</dd></div>
              </>
            )}
            <div><dt>Last Activity</dt><dd>{c.lastActivity}</dd></div>
          </dl>
          {c.overLimit && <p className="cu-note">Over the credit limit{showMoney ? ` of ${c.creditLimit}` : ""}. Jobs can still be booked.</p>}
          {c.status !== "active" && <p className="cu-note">No new jobs can be booked while this account is {c.status}.</p>}
          {problems.account && <p className="cu-note danger" role="alert">{problems.account}</p>}

          <section className="cu-section">
            <div className="cu-section-head">
              <h3>Contact and Company</h3>
              <span className="cu-save-state" aria-live="polite">{saving ? "Saving…" : unsaved ? "Not Everything Is Saved" : "Changes Save Automatically"}</span>
            </div>
            <div className="cu-fields">
              {box("companyName", "Company name", c.companyName || "", { wide: true })}
              {box("contactName", "Primary contact", blank(c.contactName))}
              {box("phone", "Phone", blank(c.phone))}
              {box("email", "Email", blank(c.email), { type: "email" })}
              {box("postcode", "Postcode", blank(c.postcode))}
              <label className="cu-field">
                <span>Account Status</span>
                <select className="cu-input" value={c.status || "active"} disabled={savingCell === `${c.id}-status`} onChange={e => updateCell(c, "status", e.target.value)}>
                  <option value="active">Active</option>
                  <option value="suspended">Suspended</option>
                  <option value="closed">Closed</option>
                </select>
              </label>
              {box("address", "Company address", blank(c.address), { wide: true, rows: 2 })}
            </div>
          </section>

          <section className="cu-section">
            <h3>Billing and Terms</h3>
            <div className="cu-fields">
              {box("paymentTermsDays", "Payment terms (days)", c.paymentTermsDays || 30, { type: "number", min: 1, max: 365 })}
              {showMoney && box("creditLimitGbp", "Credit limit (£)", c.creditLimitRaw ?? "", { type: "number", min: 0, step: "0.01", placeholder: "No Limit" })}
              {box("vatNumber", "VAT number", blank(c.vatNumber))}
              {box("taxDetails", "Tax / reference", blank(c.taxDetails))}
              {box("billingAddress", "Billing address", blank(c.billingAddress), { wide: true, rows: 2, placeholder: "Same as company address" })}
            </div>
          </section>

          <section className="cu-section">
            <h3>{showMoney ? "Saved Locations and Rates" : "Saved Locations"}</h3>
            <div className="cu-fields">
              {box("savedPickupAddresses", "Saved pickup notes", blank(c.savedPickupAddresses), { wide: true, rows: 2 })}
              {box("savedDropAddresses", "Saved drop notes", blank(c.savedDropAddresses), { wide: true, rows: 2 })}
              {showMoney && box("rateContract", "Rate contract", blank(c.rateContract), { wide: true, rows: 3 })}
            </div>
          </section>
        </div>

        <footer className="cu-panel-foot">
          <button className="cu-btn primary" type="button" onClick={() => navigate(`/admin/customers/${c.id}`)}>Open Full Account</button>
          <button className="cu-btn" type="button" onClick={() => navigate(`/admin/customers/${c.id}/edit`)}>Edit Page</button>
          {c.status !== "closed" && (
            <button className="cu-btn danger" disabled={savingCell === `${c.id}-close`} type="button" onClick={() => closeAccount(c)}>
              Close Account
            </button>
          )}
          <button className="cu-btn danger" disabled={savingCell === `${c.id}-delete`} type="button" onClick={() => removeAccount(c)}>
            Delete Customer
          </button>
        </footer>
      </aside>
    </div>
  );
}

export function CustomersListPage() {
  const navigate = useNavigate();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("");
  const [risk, setRisk] = useState("");
  const [savingCell, setSavingCell] = useState("");
  const [openId, setOpenId] = useState(null);
  const [problems, setProblems] = useState({});   // what was refused in the open panel, by field

  // Only the first load shows the loading notice; saves refresh quietly.
  function load() {
    return getCustomers()
      .then(r => {
        setData(r.data);
        setError("");
      })
      .catch(() => setError("Could not load customers. Please refresh."))
      .finally(() => setLoading(false));
  }

  useEffect(() => { load(); }, []);

  const showMoney = data?.showMoney !== false;
  const allCustomers = useMemo(() => data?.customers || [], [data]);

  const customers = useMemo(() => {
    const query = search.trim().toLowerCase();
    return allCustomers.filter(c => {
      if (status && c.status !== status) return false;
      if (risk === "overdue" && c.overdueValue <= 0) return false;
      if (risk === "outstanding" && c.outstandingValue <= 0) return false;
      if (risk === "inactive" && c.totalTrips > 0) return false;
      if (!query) return true;
      return [c.companyName, c.contactName, c.email, c.phone, c.postcode]
        .some(value => String(value || "").toLowerCase().includes(query));
    });
  }, [allCustomers, risk, search, status]);

  const counts = useMemo(() => ({
    active: allCustomers.filter(c => c.status === "active").length,
    outstanding: allCustomers.filter(c => c.outstandingValue > 0).length,
    overdue: allCustomers.filter(c => c.overdueValue > 0).length
  }), [allCustomers]);

  const summaryCards = [
    { key: "all", label: "All Customers", value: allCustomers.length, tone: "neutral", active: !status && !risk, apply: () => { setStatus(""); setRisk(""); } },
    { key: "active", label: "Active", value: counts.active, tone: "success", active: status === "active" && !risk, apply: () => { setStatus("active"); setRisk(""); } },
    { key: "outstanding", label: "With Balance Due", value: counts.outstanding, tone: counts.outstanding ? "warning" : "neutral", active: risk === "outstanding" && !status, apply: () => { setStatus(""); setRisk("outstanding"); } },
    { key: "overdue", label: "Overdue", value: counts.overdue, tone: counts.overdue ? "danger" : "neutral", active: risk === "overdue" && !status, apply: () => { setStatus(""); setRisk("overdue"); } }
  ].filter(card => showMoney || !["outstanding", "overdue"].includes(card.key));

  function openPanel(id) {
    setProblems({});
    setOpenId(id);
  }

  const openCustomer = allCustomers.find(c => c.id === openId) || null;
  const hasFilters = Boolean(search || status || risk);

  function clearFilters() {
    setSearch("");
    setStatus("");
    setRisk("");
  }

  async function updateCell(customer, field, value) {
    const key = `${customer.id}-${field}`;
    setSavingCell(key);
    try {
      await updateCustomerInline(customer.id, { [field]: value });
      clearProblem(field);
      await load();
    } catch (err) {
      setProblems(current => ({ ...current, [field === "status" ? "account" : field]: apiErrorMessage(err, "Please try again.") }));
    } finally {
      setSavingCell(current => (current === key ? "" : current));
    }
  }

  function clearProblem(field) {
    setProblems(({ [field]: _done, account: _account, ...rest }) => rest);
  }

  function saveOnBlur(customer, field, oldValue) {
    return e => {
      const nextValue = e.target.value;
      if (String(oldValue ?? "") !== String(nextValue ?? "")) {
        updateCell(customer, field, nextValue);
      } else if (problems[field]) clearProblem(field);
    };
  }

  async function closeAccount(customer) {
    if (!(await confirmDialog({ title: `Close ${customer.companyName}'S Account?`, message: "They will no longer appear when booking new jobs. Their past jobs and invoices are kept.", confirmLabel: "Close Account", tone: "danger" }))) return;
    setProblems({});
    setSavingCell(`${customer.id}-close`);
    try {
      await deleteCustomer(customer.id);
      await load();
    } catch (err) {
      setProblems({ account: apiErrorMessage(err, "Customer could not be closed.") });
    } finally {
      setSavingCell("");
    }
  }

  // Delete is only for a customer added by mistake (no jobs or invoices); otherwise offer Close account.
  async function removeAccount(customer) {
    const reason = await promptDialog({
      title: `Delete ${customer.companyName}?`,
      message: "Only a customer added by mistake, with no jobs or invoices, can be deleted. A customer you have worked with should be closed instead. The deleted record is kept in the activity report.",
      label: "Reason for Deleting",
      minLength: 5,
      placeholder: "E.g. Added twice by mistake",
      confirmLabel: "Delete Customer",
      tone: "danger"
    });
    if (!reason) return;
    setProblems({});
    setSavingCell(`${customer.id}-delete`);
    try {
      await removeCustomer(customer.id, reason);
      setOpenId(null);
      await load();
    } catch (err) {
      const body = err?.response?.data;
      if (body?.code === "CUSTOMER_HAS_HISTORY" && customer.status !== "closed") {
        if (await confirmDialog({ title: `${customer.companyName} Cannot Be Deleted`, message: `${body.message}`, confirmLabel: "Close Account" })) {
          await deleteCustomer(customer.id).then(load).catch(closeErr => setProblems({ account: apiErrorMessage(closeErr, "Customer could not be closed.") }));
        }
      } else {
        setProblems({ account: apiErrorMessage(err, "Customer could not be deleted.") });
      }
    } finally {
      setSavingCell("");
    }
  }

  function exportCustomers() {
    exportCsv("customers-register.csv", [
      ["Company", "Contact", "Email", "Phone", "Postcode", "Terms", "Jobs", ...(showMoney ? ["Invoices", "Billed", "Outstanding", "Overdue"] : []), "Status", "Last activity"],
      ...customers.map(c => [
        c.companyName,
        c.contactName,
        c.email,
        c.phone,
        c.postcode,
        c.paymentTerms,
        c.totalTrips,
        ...(showMoney ? [c.totalInvoices, c.billedValue, c.outstandingValue, c.overdueValue] : []),
        c.status,
        c.lastActivity
      ])
    ]);
  }

  return (
    <AdminWorkspaceLayout
      badge="Customer Accounts"
      title="Customers"
      highlights={[]}
      hideHeaderIntro
      className="customers-page-shell"
    >
      <div className="cu-command-bar">
        <div className="cu-summary" aria-label="Customer summary">
          {summaryCards.map(card => (
            <button
              className={`cu-summary-card ${card.tone}${card.active ? " active" : ""}`}
              key={card.key}
              type="button"
              aria-pressed={card.active}
              onClick={card.apply}
            >
              <span>{asLabel(card.label)}</span>
              <strong>{card.value}</strong>
            </button>
          ))}
        </div>
        <div className="cu-actions">
          <button className="cu-btn subtle" type="button" onClick={load}>Refresh</button>
          <button className="cu-btn subtle" type="button" onClick={exportCustomers}>Export</button>
          <button className="cu-btn primary" type="button" onClick={() => navigate("/admin/customers/new")}>
            <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 4v12M4 10h12" /></svg>
            Add Customer
          </button>
        </div>
      </div>

      <StateNotice loading={loading && !data} error={error} />

      <section className="cu-card">
        <div className="cu-toolbar">
          <label className="cu-search">
            <svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="9" cy="9" r="5.5" /><path d="m13 13 3.5 3.5" /></svg>
            <input
              type="search"
              placeholder="Search company, contact, email, phone or postcode"
              value={search}
              onChange={e => setSearch(e.target.value)}
            />
          </label>
          <select className="cu-input" aria-label="Status" value={status} onChange={e => setStatus(e.target.value)}>
            <option value="">All Statuses</option>
            <option value="active">Active</option>
            <option value="suspended">Suspended</option>
            <option value="closed">Closed</option>
          </select>
          <select className="cu-input" aria-label="Account state" value={risk} onChange={e => setRisk(e.target.value)}>
            <option value="">{showMoney ? "All Balances" : "All Customers"}</option>
            {showMoney && <option value="outstanding">Balance Due</option>}
            {showMoney && <option value="overdue">Overdue</option>}
            <option value="inactive">No Jobs Booked</option>
          </select>
          <button className="cu-btn subtle" disabled={!hasFilters} type="button" onClick={clearFilters}>Clear Filters</button>
          <span className="cu-count">{customers.length} of {allCustomers.length}</span>
        </div>

        <div className="cu-table-shell">
          <table className={`cu-table${showMoney ? "" : " no-money"}`}>
            <thead>
              <tr>
                <th>Company</th>
                <th>Phone</th>
                <th>Terms</th>
                <th className="num">Jobs</th>
                {showMoney && <th className="num">Billed</th>}
                {showMoney && <th className="num">Outstanding</th>}
                <th>Last Activity</th>
                <th>Status</th>
                <th aria-label="Open" />
              </tr>
            </thead>
            <tbody>
              {customers.map(c => (
                <tr
                  key={c.id}
                  tabIndex={0}
                  onClick={() => openPanel(c.id)}
                  onKeyDown={e => { if (e.key === "Enter") openPanel(c.id); }}
                >
                  <td>
                    <div className="cu-company">
                      <span className="cu-avatar" aria-hidden="true">{getCompanyInitials(c.companyName)}</span>
                      <div>
                        <strong>{c.companyName}</strong>
                        <small>{[blank(c.contactName), blank(c.email)].filter(Boolean).join(" · ") || "No Contact"}</small>
                      </div>
                    </div>
                  </td>
                  <td className="nowrap">{blank(c.phone) || "—"}</td>
                  <td className="nowrap">{c.paymentTerms}</td>
                  <td className="num">{c.totalTrips}</td>
                  {showMoney && <td className="num">{c.billedAmount}</td>}
                  {showMoney && (
                    <td className="num">
                      <span className={c.overdueValue > 0 ? "danger" : c.outstandingValue > 0 ? "warning" : "cu-muted"}>{c.outstandingAmount}</span>
                      {c.overdueValue > 0 && <small className="danger">{c.overdueAmount} Overdue</small>}
                      {c.overLimit && <small className="warning">Over Credit Limit</small>}
                    </td>
                  )}
                  <td className="nowrap">{c.lastActivity}</td>
                  <td><span className={`cu-badge ${STATUS_TONE[c.status] || "neutral"}`}>{statusLabel(String(c.status || ""))}</span></td>
                  <td className="cu-open-cell"><span className="cu-chevron" aria-hidden="true">›</span></td>
                </tr>
              ))}
              {!loading && customers.length === 0 && (
                <tr className="cu-empty-row">
                  <td colSpan={showMoney ? 9 : 7}>
                    {hasFilters ? "No customers match these filters." : "No customers yet."}
                    {hasFilters
                      ? <button className="cu-link-btn" type="button" onClick={clearFilters}>Clear Filters</button>
                      : <button className="cu-link-btn" type="button" onClick={() => navigate("/admin/customers/new")}>Add Your First Customer</button>}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      {openCustomer && (
        <CustomerPanel
          key={openCustomer.id}
          customer={openCustomer}
          showMoney={showMoney}
          problems={problems}
          savingCell={savingCell}
          onClose={() => setOpenId(null)}
          saveOnBlur={saveOnBlur}
          updateCell={updateCell}
          closeAccount={closeAccount}
          removeAccount={removeAccount}
          navigate={navigate}
        />
      )}
    </AdminWorkspaceLayout>
  );
}
