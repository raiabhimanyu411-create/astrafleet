import { asLabel } from "../../utils/titleCase";
import { useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  createPayout,
  deletePayout,
  updateInvoiceStatus,
  updatePayout,
  updatePayoutStatus
} from "../../api/adminApi";
import { DeleteReasonModal } from "../../components/DeleteReasonModal";
import { StateNotice } from "../../components/StateNotice";
import { StatusPill } from "../../components/StatusPill";
import { usePanelData } from "../../hooks/usePanelData";
import { AdminWorkspaceLayout } from "./AdminWorkspaceLayout";
import { DebtorsTable } from "./finance/Debtors";
import { VatCard } from "./finance/VatCard";
import { exportCsv } from "../../utils/csv";
import { useAuthSession } from "../../utils/authSession";
import { apiErrorMessage } from "../../utils/apiError";
import { zeroTone } from "../../utils/zeroTone";

const emptyPayout = {
  payout_reference: "",
  vendor_name: "",
  lane_code: "",
  amount_gbp: "",
  due_date: "",
  payout_status: "scheduled",
  notes: "",
  already_recorded: false
};

const PAGE_ROWS = 20;

function ShowMore({ total, shown, onMore }) {
  if (total <= shown) return null;
  return (
    <div className="finance-more">
      <span>Showing {shown} of {total}</span>
      <button className="header-action-button" type="button" onClick={onMore}>Show More</button>
    </div>
  );
}

function matchesDate(itemDate, from, to) {
  if (from && itemDate < from) return false;
  if (to && itemDate > to) return false;
  return true;
}

// Plain words for the cards the server sends (the server labels stay as they are).
const FINANCE_WORDING = {
  "Total invoices": ["Invoices", "All invoices, drafts included"],
  Overdue: ["Overdue invoices", "Past the due date, not paid"],
  "Pending collection": ["Waiting for payment", "Sent, not overdue yet"],
  Settled: ["Paid invoices", "Fully paid"],
  "Receivable open": ["Customers owe us", "Sent invoices minus payments and credit notes"],
  "Payable open": ["We owe suppliers", "Supplier payments not yet made"],
  "Net cash position": ["Difference", "What we are owed minus what we owe"],
  "Overdue exposure": ["Overdue amount", "Still owed on overdue invoices"]
};

export function AdminFinancePage() {
  const { data, error, loading, refetch } = usePanelData("/api/admin/finance");
  const navigate = useNavigate();
  const session = useAuthSession();
  // Payments and holds are changed on the invoice, which needs the Billing page (the server checks the same).
  const canBill = session?.role !== "employee" || (session.accessModules || []).includes("billing");
  const formRef = useRef(null);
  const [invoiceRows, setInvoiceRows] = useState(PAGE_ROWS);
  const [payoutRows, setPayoutRows] = useState(PAGE_ROWS);
  const [byCustomer, setByCustomer] = useState(true);
  const [search, setSearch] = useState("");
  const [invoiceStatus, setInvoiceStatus] = useState("");
  const [payoutStatus, setPayoutStatus] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [form, setForm] = useState(emptyPayout);
  const [editingId, setEditingId] = useState(null);
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState("");
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [deleting, setDeleting] = useState(false);

  const collections = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (data?.collections || []).filter(item => {
      // Without a filter this is what customers still owe: drafts have not gone out, paid ones are settled.
      if (invoiceStatus === "sent" ? !["sent", "pending"].includes(item.status) : invoiceStatus ? item.status !== invoiceStatus : ["draft", "paid"].includes(item.status)) return false;
      if (!matchesDate(item.dueDate, dateFrom, dateTo)) return false;
      if (!q) return true;
      return item.reference.toLowerCase().includes(q) || item.counterparty.toLowerCase().includes(q);
    });
  }, [data, dateFrom, dateTo, invoiceStatus, search]);

  const payouts = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (data?.payouts || []).filter(item => {
      if (payoutStatus && item.status !== payoutStatus) return false;
      if (!matchesDate(item.dueDate, dateFrom, dateTo)) return false;
      if (!q) return true;
      return (
        item.reference.toLowerCase().includes(q) ||
        item.vendorName.toLowerCase().includes(q) ||
        item.laneCode.toLowerCase().includes(q)
      );
    });
  }, [data, dateFrom, dateTo, payoutStatus, search]);

  // A status or date is about single invoices, so it shows the invoice list.
  const showCustomers = byCustomer && !invoiceStatus && !dateFrom && !dateTo;
  function resetForm() {
    setForm(emptyPayout);
    setEditingId(null);
    setActionError("");
  }

  function startEdit(item) {
    setEditingId(item.id);
    setForm({
      payout_reference: item.reference,
      vendor_name: item.vendorName,
      lane_code: item.laneCode,
      amount_gbp: item.amountValue,
      due_date: item.dueDate,
      payout_status: item.status,
      notes: item.notes || "",
      already_recorded: item.alreadyRecorded
    });
    setActionError("");
    // The form sits below the lists: bring it into view.
    window.setTimeout(() => {
      formRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
      formRef.current?.querySelector("input")?.focus({ preventScroll: true });
    }, 0);
  }

  async function handleInvoiceStatus(id, payment_status) {
    setActionError("");
    try {
      await updateInvoiceStatus(id, { payment_status });
      refetch(false);
    } catch (err) {
      setActionError(apiErrorMessage(err, "Invoice status could not be updated."));
    }
  }

  async function handlePayoutStatus(id, status) {
    setActionError("");
    try {
      await updatePayoutStatus(id, { payout_status: status });
      refetch(false);
    } catch (err) {
      setActionError(apiErrorMessage(err, "Payment status could not be updated."));
    }
  }

  async function confirmDeletePayout(payload) {
    if (!deleteTarget) return;
    setActionError("");
    setDeleting(true);
    try {
      await deletePayout(deleteTarget.id, payload);
      if (editingId === deleteTarget.id) resetForm();
      setDeleteTarget(null);
      refetch(false);
    } catch (err) {
      setActionError(apiErrorMessage(err, "Payment could not be deleted."));
    } finally {
      setDeleting(false);
    }
  }

  async function handleSubmit(e) {
    e.preventDefault();
    setSaving(true);
    setActionError("");
    try {
      if (editingId) {
        await updatePayout(editingId, form);
      } else {
        await createPayout(form);
      }
      resetForm();
      refetch(false);
    } catch (err) {
      setActionError(apiErrorMessage(err, "Payment could not be saved."));
    } finally {
      setSaving(false);
    }
  }

  function exportFinance() {
    exportCsv("finance-register.csv", [
      ["Type", "Reference", "Customer or supplier", "Amount GBP", "Still to pay GBP", "Due date", "Status"],
      ...collections.map(item => ["Money in", item.reference, item.counterparty, item.amountValue, item.balanceValue, item.dueDate, item.statusLabel]),
      ...payouts.map(item => ["Money out", item.reference, item.counterparty, item.amountValue, item.status === "paid" ? 0 : item.amountValue, item.dueDate, item.status])
    ]);
  }

  return (
    <AdminWorkspaceLayout
      badge={data?.header?.badge || "Finance Management"}
      title="Finance"
      hideHeaderIntro
      description="What customers owe us, what we owe suppliers, and what is overdue."
      highlights={data?.highlights || []}
    >
      <div className="finance-command-bar">
        <button className="header-action-button" type="button" onClick={() => refetch(false)}>Refresh</button>
        <button className="header-action-button" type="button" onClick={exportFinance}>Export CSV</button>
      </div>

      <StateNotice loading={loading} error={error} />

      {actionError && (
        <div className="state-card error" style={{ marginBottom: 16 }}>
          <span className="state-dot error" />
          <div><strong>Action Error</strong><p>{actionError}</p></div>
        </div>
      )}

      {/* Key numbers as one calm strip; colour only where something needs attention. */}
      <section className="billing-command-strip finance-metrics" aria-label="Finance overview">
        {[...(data?.stats || []), ...(data?.cashPosition || [])].map((item) => (
          <div className={`billing-command-item ${zeroTone(item.value, item.tone || "neutral")}`} key={item.label}>
            <span>{asLabel(FINANCE_WORDING[item.label]?.[0] || item.label)}</span>
            <strong>{item.value}</strong>
            <small>{asLabel(FINANCE_WORDING[item.label]?.[1] || item.description)}</small>
          </div>
        ))}
      </section>

      <section className="content-card finance-filter-card">
        <input
          className="af-input"
          placeholder="Search invoice, customer, supplier, or lane..."
          value={search}
          onChange={e => setSearch(e.target.value)}
        />
        <select aria-label="Invoice status" className="af-select" value={invoiceStatus} onChange={e => setInvoiceStatus(e.target.value)}>
          <option value="">All Invoice Statuses</option>
          <option value="draft">Draft</option>
          <option value="sent">Sent</option>
          <option value="overdue">Overdue</option>
          <option value="paid">Paid</option>
          <option value="hold">On Hold</option>
        </select>
        <select aria-label="Supplier payment status" className="af-select" value={payoutStatus} onChange={e => setPayoutStatus(e.target.value)}>
          <option value="">All Supplier Payments</option>
          <option value="scheduled">Scheduled</option>
          <option value="processing">Processing</option>
          <option value="paid">Paid</option>
          <option value="hold">Hold</option>
        </select>
        <label className="filter-date"><span>Due From</span><input className="af-input" type="date" value={dateFrom} onChange={e => setDateFrom(e.target.value)} /></label>
        <label className="filter-date"><span>To</span><input className="af-input" type="date" value={dateTo} onChange={e => setDateTo(e.target.value)} /></label>
      </section>

      <section className="content-grid finance-stack">
        <article className="content-card">
          <div className="section-head">
            <div>
              <span className="card-label">Money In</span>
              <h2>{invoiceStatus === "paid" ? "Paid Invoices" : invoiceStatus === "draft" ? "Draft invoices, not sent yet" : "Who Owes Us"}</h2>
            </div>
            {!invoiceStatus && !dateFrom && !dateTo && (
              <div className="finance-switch" role="group" aria-label="Show">
                <button type="button" aria-pressed={showCustomers} onClick={() => setByCustomer(true)}>By Customer</button>
                <button type="button" aria-pressed={!showCustomers} onClick={() => setByCustomer(false)}>By Invoice</button>
              </div>
            )}
          </div>

          {showCustomers ? <DebtorsTable debtors={data?.debtors || []} search={search} onOpenInvoices={item => { setSearch(item.client); setByCustomer(false); }} /> : <><div className="finance-table-shell">
            <table className="finance-table">
              <thead>
                <tr>
                  <th>Invoice</th>
                  <th>Customer</th>
                  <th>{["paid", "draft"].includes(invoiceStatus) ? "Amount" : "Still Owed"}</th>
                  <th>Due</th>
                  <th>Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {collections.slice(0, invoiceRows).map((item) => (
                  <tr key={item.reference}>
                    <td>
                      {canBill ? (
                        <button className="finance-table-link" type="button" onClick={() => navigate(`/admin/billing/${item.id}`)}>
                          {item.reference}
                        </button>
                      ) : <strong>{item.reference}</strong>}
                    </td>
                    <td>{item.counterparty}</td>
                    <td>
                      <strong>{["paid", "draft"].includes(item.status) ? item.amount : item.balance}</strong>
                      {!["paid", "draft"].includes(item.status) && item.balanceValue < item.amountValue && <small className="finance-of">of {item.amount}</small>}
                    </td>
                    <td>{item.due}</td>
                    <td><StatusPill tone={item.tone}>{item.statusLabel}</StatusPill></td>
                    <td>
                      <div className="finance-table-actions">
                        {canBill && !["paid", "draft"].includes(item.status) && (
                          <button className="header-action-button" type="button" onClick={() => navigate(`/admin/billing/${item.id}`)}>Record Payment</button>
                        )}
                        {canBill && item.status === "hold" && (
                          <button className="header-action-button" type="button" onClick={() => handleInvoiceStatus(item.id, "release")}>Release Hold</button>
                        )}
                        {canBill && !["hold", "paid", "draft"].includes(item.status) && (
                          <button className="header-action-button" type="button" onClick={() => handleInvoiceStatus(item.id, "hold")}>Hold</button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
                {!loading && collections.length === 0 && (
                  <tr>
                    <td colSpan={6} className="finance-empty">{search || invoiceStatus || dateFrom || dateTo ? "No invoices match your filters." : "No customer owes us anything right now."}</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <ShowMore total={collections.length} shown={invoiceRows} onMore={() => setInvoiceRows(count => count + 100)} /></>}
        </article>

        <article className="content-card">
          <div className="section-head">
            <div>
              <span className="card-label">Money Out</span>
              <h2>Supplier Payments</h2>
            </div>
          </div>

          <div className="finance-table-shell">
            <table className="finance-table">
              <thead>
                <tr>
                  <th>Reference</th>
                  <th>Supplier / Lane</th>
                  <th>Amount</th>
                  <th>Due</th>
                  <th>Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {payouts.slice(0, payoutRows).map((item) => (
                  <tr key={item.reference}>
                    <td>
                      <button className="finance-table-link" type="button" onClick={() => startEdit(item)}>
                        {item.reference}
                      </button>
                    </td>
                    <td>{item.counterparty}</td>
                    <td><strong>{item.amount}</strong></td>
                    <td>{item.due}</td>
                    <td><StatusPill tone={item.tone}>{item.overdue ? `${item.status} · Overdue` : item.status}</StatusPill></td>
                    <td>
                      <div className="finance-table-actions">
                        {!["processing", "paid"].includes(item.status) && (
                          <button className="header-action-button" type="button" onClick={() => handlePayoutStatus(item.id, "processing")}>Process</button>
                        )}
                        {item.status !== "paid" && (
                          <button className="header-action-button" type="button" onClick={() => handlePayoutStatus(item.id, "paid")}>Mark Paid</button>
                        )}
                        {item.status === "paid" && (
                          <button className="header-action-button" type="button" onClick={() => handlePayoutStatus(item.id, "scheduled")}>Undo Paid</button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
                {!loading && payouts.length === 0 && (
                  <tr>
                    <td colSpan={6} className="finance-empty">{search || payoutStatus || dateFrom || dateTo ? "No supplier payments match your filters." : "No supplier payments yet. Add one below."}</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <ShowMore total={payouts.length} shown={payoutRows} onMore={() => setPayoutRows(count => count + 100)} />
        </article>
      </section>

      <section className="content-grid">
        <article className="content-card">
          <div className="section-head">
            <div>
              <span className="card-label">Money Out</span>
              <h2>{editingId ? "Edit Supplier Payment" : "Add Supplier Payment"}</h2>
            </div>
            {editingId && <button className="header-action-button" type="button" onClick={resetForm}>New Payment</button>}
          </div>

          <form className="af-form" ref={formRef} onSubmit={handleSubmit}>
            <div className="af-grid-2">
              <label className="af-field">
                <span className="af-label">Reference</span>
                <input className="af-input" value={form.payout_reference} onChange={e => setForm(prev => ({ ...prev, payout_reference: e.target.value.toUpperCase() }))} placeholder="E.g. PAY-240" required />
              </label>
              <label className="af-field">
                <span className="af-label">Supplier</span>
                <input className="af-input" value={form.vendor_name} onChange={e => setForm(prev => ({ ...prev, vendor_name: e.target.value }))} placeholder="E.g. Shell or the garage name" required />
              </label>
              <label className="af-field">
                <span className="af-label">Lane Code</span>
                <input className="af-input" value={form.lane_code} onChange={e => setForm(prev => ({ ...prev, lane_code: e.target.value.toUpperCase() }))} placeholder="E.g. LON-MAN" />
              </label>
              <label className="af-field">
                <span className="af-label">Amount (£)</span>
                <input className="af-input" type="number" min="0.01" step="0.01" value={form.amount_gbp} onChange={e => setForm(prev => ({ ...prev, amount_gbp: e.target.value }))} required />
              </label>
              <label className="af-field">
                <span className="af-label">Due Date</span>
                <input className="af-input" type="date" value={form.due_date} onChange={e => setForm(prev => ({ ...prev, due_date: e.target.value }))} required />
              </label>
              <label className="af-field">
                <span className="af-label">Status</span>
                <select className="af-select" value={form.payout_status} onChange={e => setForm(prev => ({ ...prev, payout_status: e.target.value }))}>
                  <option value="scheduled">Scheduled</option>
                  <option value="processing">Processing</option>
                  <option value="paid">Paid</option>
                  <option value="hold">Hold</option>
                </select>
              </label>
            </div>
            <label className="af-field">
              <span className="af-label">Notes</span>
              <textarea className="af-input" style={{ minHeight: 76, resize: "vertical" }} value={form.notes} onChange={e => setForm(prev => ({ ...prev, notes: e.target.value }))} placeholder="Anything the team should know about this payment" />
            </label>
            <label className="finance-check">
              <input type="checkbox" checked={form.already_recorded} onChange={e => setForm(prev => ({ ...prev, already_recorded: e.target.checked }))} />
              <span>This cost is already in Maintenance or a driver's expenses. Do not count it twice in profit.</span>
            </label>
            <div className="af-actions">
              {editingId && (
                <button className="header-action-button danger" type="button" onClick={() => setDeleteTarget({ id: editingId, reference: form.payout_reference, vendorName: form.vendor_name })}>
                  Delete
                </button>
              )}
              <button className="af-submit-btn" type="submit" disabled={saving}>
                {saving ? "Saving..." : editingId ? "Save Changes" : "Add Payment"}
              </button>
            </div>
          </form>
        </article>

        <div className="finance-side">
        <article className="content-card">
          <div className="section-head">
            <div>
              <span className="card-label">Profit So Far</span>
              <h2>Money In Minus Costs, Without VAT</h2>
            </div>
          </div>
          {data?.profit && (
            <dl className="finance-profit">
              <div><dt>Received from Customers</dt><dd>{data.profit.received}</dd></div>
              <div><dt>Driver Expenses</dt><dd>− {data.profit.drivers}</dd></div>
              <div><dt>Repairs and Servicing</dt><dd>− {data.profit.repairs}</dd></div>
              <div><dt>Other Supplier Bills Paid</dt><dd>− {data.profit.suppliers}</dd></div>
              <div className="total"><dt>{data.profit.loss ? "Loss" : "Profit"}</dt><dd className={data.profit.loss ? "loss" : ""}>{data.profit.total}</dd></div>
            </dl>
          )}
          <p className="finance-note">Driver and staff wages are not included. The same figure is on Overview.</p>
        </article>
        <VatCard />
        </div>
      </section>
      <DeleteReasonModal
        open={Boolean(deleteTarget)}
        title="Delete Supplier Payment"
        recordLabel={deleteTarget ? `${deleteTarget.reference} · ${deleteTarget.vendorName || "Supplier"}` : ""}
        loading={deleting}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={confirmDeletePayout}
      />
    </AdminWorkspaceLayout>
  );
}
