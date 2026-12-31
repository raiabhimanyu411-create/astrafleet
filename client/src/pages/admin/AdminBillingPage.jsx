import { asLabel } from "../../utils/titleCase";
import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { deleteInvoice, updateInvoiceStatus } from "../../api/adminApi";
import { DeleteReasonModal } from "../../components/DeleteReasonModal";
import { StateNotice } from "../../components/StateNotice";
import { StatusPill } from "../../components/StatusPill";
import { usePanelData } from "../../hooks/usePanelData";
import { TitleActions } from "../../components/PanelLayout";
import { MoreMenu } from "../../components/MoreMenu";
import { AdminWorkspaceLayout } from "./AdminWorkspaceLayout";
import { MarkSentModal } from "./billing/BillingModals";
import { ReadyToInvoice } from "./billing/ReadyToInvoice";
import { exportCsv } from "../../utils/csv";
import { apiErrorMessage } from "../../utils/apiError";
import { zeroTone } from "../../utils/zeroTone";
import { DateInput } from "../../components/DateInput";

function matchesDate(itemDate, from, to) {
  if (from && itemDate < from) return false;
  if (to && itemDate > to) return false;
  return true;
}

const PAGE_ROWS = 50;
// Sent and waiting for money: the old word "pending" is the same thing.
const isSent = status => ["sent", "pending"].includes(status);

export function AdminBillingPage() {
  const { data, error, loading, refetch } = usePanelData("/api/admin/billing");
  const navigate = useNavigate();
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("");
  const [pod, setPod] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [dateKind, setDateKind] = useState("dueDate");
  const [rowsShown, setRowsShown] = useState(PAGE_ROWS);
  const [sending, setSending] = useState(null);
  const [queue, setQueue] = useState("");
  const [actionError, setActionError] = useState("");
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [deleting, setDeleting] = useState(false);
  const [selectedInvoiceId, setSelectedInvoiceId] = useState(null);
  const hasFilters = Boolean(search || status || pod || dateFrom || dateTo || queue);

  const invoices = useMemo(() => {
    const query = search.trim().toLowerCase();
    return (data?.invoices || []).filter(inv => {
      if (status && !(status === "sent" ? isSent(inv.status) : inv.status === status)) return false;
      if (pod && inv.podVerified !== (pod === "verified")) return false;
      if (queue === "ready" && !(inv.podVerified && inv.status === "draft")) return false;
      if (queue === "pod" && (inv.podVerified || !inv.tripCode)) return false;
      if (queue === "risk" && !["overdue", "hold"].includes(inv.status)) return false;
      if (queue === "owed" && (["draft", "paid"].includes(inv.status) || !(Number(inv.balanceAmountValue) > 0))) return false;
      if (!matchesDate(inv[dateKind], dateFrom, dateTo)) return false;
      if (!query) return true;
      return (
        inv.invoice.toLowerCase().includes(query) ||
        inv.client.toLowerCase().includes(query) ||
        inv.tripCode.toLowerCase().includes(query) ||
        inv.jobCodes.toLowerCase().includes(query) ||
        inv.lane.toLowerCase().includes(query)
      );
    });
  }, [data, dateFrom, dateKind, dateTo, pod, queue, search, status]);

  // Plain words for the money cards the server sends (the server labels stay as they are).
  const AMOUNT_WORDING = {
    "Total billed": ["Total invoiced", "Drafts included"],
    Collected: ["Paid to us", "Payments received"],
    Outstanding: ["Still owed", "Sent, minus payments"],
    "POD risk": ["Owed, no POD yet", "Still owed, no POD"]
  };
  const workflow = useMemo(() => {
    const rows = data?.invoices || [];
    return [
      { label: "Draft", value: rows.filter(inv => inv.status === "draft").length, description: "Not sent yet", tone: "neutral" },
      { label: "Ready to send", value: rows.filter(inv => inv.podVerified && inv.status === "draft").length, description: "Drafts, POD checked", tone: "success" },
      { label: "POD needed", value: rows.filter(inv => !inv.podVerified && inv.tripCode).length, description: "No POD yet", tone: "warning" },
      { label: "Payment risk", value: rows.filter(inv => ["overdue", "hold"].includes(inv.status)).length, description: "Overdue or on hold", tone: "danger" }
    ];
  }, [data]);
  // Jobs without an invoice have their own list, "Ready to invoice".
  const blockers = (data?.blockers || []).filter(item => !item.uninvoiced);
  const selectedInvoice = invoices.find(item => item.id === selectedInvoiceId) || invoices[0] || null;

  useEffect(() => {
    if (selectedInvoice && selectedInvoice.id !== selectedInvoiceId) setSelectedInvoiceId(selectedInvoice.id);
  }, [selectedInvoice?.id, selectedInvoiceId]);

  async function updateStatus(id, payment_status) {
    setActionError("");
    try {
      await updateInvoiceStatus(id, { payment_status });
      refetch(false);
    } catch (err) {
      setActionError(apiErrorMessage(err, "Invoice status could not be updated."));
    }
  }

  async function togglePod(item) {
    setActionError("");
    try {
      await updateInvoiceStatus(item.id, { pod_verified: !item.podVerified });
      refetch(false);
    } catch (err) {
      setActionError(apiErrorMessage(err, "POD status could not be updated."));
    }
  }

  async function confirmDeleteInvoice(payload) {
    if (!deleteTarget) return;
    setActionError("");
    setDeleting(true);
    try {
      await deleteInvoice(deleteTarget.id, payload);
      setDeleteTarget(null);
      refetch(false);
    } catch (err) {
      setActionError(apiErrorMessage(err, "Invoice could not be deleted."));
    } finally {
      setDeleting(false);
    }
  }

  function exportInvoices() {
    exportCsv("billing-register.csv", [
      ["Invoice", "Client", "Net GBP", "VAT Rate", "VAT GBP", "Gross GBP", "Paid GBP", "Balance GBP", "Credited GBP", "Issued", "Due", "Status", "POD verified", "Trip", "Lane", "Notes"],
      ...invoices.map(inv => [
        inv.invoice,
        inv.client,
        inv.netAmountValue,
        inv.vatRate,
        inv.vatAmountValue,
        inv.amountValue,
        inv.paidAmountValue,
        inv.balanceAmountValue,
        inv.creditedValue,
        inv.issuedAt,
        inv.dueDate,
        inv.statusLabel,
        inv.podVerified ? "Yes" : "No",
        inv.jobCodes || inv.tripCode,
        inv.lane,
        inv.notes
      ])
    ]);
  }

  function clearFilters() {
    setSearch("");
    setStatus("");
    setPod("");
    setDateFrom("");
    setDateTo("");
    setQueue("");
  }

  return (
    <AdminWorkspaceLayout
      badge={data?.header?.badge || "Invoicing & Billing"}
      title="Billing"
      hideHeaderIntro
      description="Create invoices, check proof of delivery and see what customers still owe."
      highlights={[]}
      className="billing-page-shell"
    >
      <TitleActions>
        <MoreMenu items={[
          { label: "Refresh", onClick: () => refetch(false) },
          { label: "Export CSV", onClick: exportInvoices }
        ]} />
        <button className="af-submit-btn" type="button" onClick={() => navigate("/admin/billing/new")}>
          + Create Invoice
        </button>
      </TitleActions>

      <StateNotice loading={loading} error={error} />

      {actionError && (
        <div className="state-card error" style={{ marginBottom: 16 }}>
          <span className="state-dot error" />
          <div><strong>Action Error</strong><p>{actionError}</p></div>
        </div>
      )}

      <section className="billing-command-strip" aria-label="Billing summary">
        {/* Four numbers (tester review), each one filters the list below. */}
        {[
          ...(data?.amountSummary || []).filter(item => item.label === "Outstanding").map(item => ({ ...item, queue: "owed" })),
          ...workflow.filter(item => item.label !== "Draft")
        ].map(item => (
          <button className={`billing-command-item ${zeroTone(item.value, item.tone)}`} key={item.label} type="button" onClick={() => {
            setQueue("");
            if (item.queue === "owed") { setStatus(""); setPod(""); setQueue("owed"); }
            if (item.label === "Ready to send") { setStatus(""); setPod(""); setQueue("ready"); }
            if (item.label === "POD needed") { setStatus(""); setPod(""); setQueue("pod"); }
            if (item.label === "Payment risk") { setStatus(""); setPod(""); setQueue("risk"); }
          }}>
            <span>{asLabel(AMOUNT_WORDING[item.label]?.[0] || item.label)}</span><strong>{item.value}</strong><small>{asLabel(AMOUNT_WORDING[item.label]?.[1] || item.description)}</small>
          </button>
        ))}
      </section>

      <ReadyToInvoice groups={data?.readyToInvoice} onChanged={() => refetch(false)} />

      {blockers.length > 0 && (
        <section className="billing-exception-bar">
          <div><span className="card-label">Needs Attention</span><strong>{blockers.length} {blockers.length === 1 ? "Item" : "Items"} to Check</strong></div>
          <div className="billing-exception-list">{blockers.map(item => <span key={item.title}>{asLabel(item.title, 14)}</span>)}</div>
        </section>
      )}

      <section className="content-card finance-filter-card billing-filter-card">
        <input
          className="af-input"
          placeholder="Search invoice, client, trip, or lane..."
          value={search}
          onChange={e => setSearch(e.target.value)}
        />
        <select aria-label="Invoice status" className="af-select" value={status} onChange={e => { setStatus(e.target.value); setQueue(""); }}>
          <option value="">All Statuses</option>
          <option value="draft">Draft</option>
          <option value="sent">Sent</option>
          <option value="overdue">Overdue</option>
          <option value="paid">Paid</option>
          <option value="hold">On Hold</option>
        </select>
        <select aria-label="POD status" className="af-select" value={pod} onChange={e => { setPod(e.target.value); setQueue(""); }}>
          <option value="">All POD States</option>
          <option value="verified">POD Verified</option>
          <option value="pending">POD Pending</option>
        </select>
        <select aria-label="Which date" className="af-select" value={dateKind} onChange={e => setDateKind(e.target.value)}>
          <option value="dueDate">Due Date</option>
          <option value="issuedAt">Issued Date</option>
        </select>
        <label className="filter-date"><span>{dateKind === "dueDate" ? "Due From" : "Issued From"}</span><DateInput className="af-input" value={dateFrom} onChange={e => setDateFrom(e.target.value)} /></label>
        <label className="filter-date"><span>To</span><DateInput className="af-input" value={dateTo} onChange={e => setDateTo(e.target.value)} /></label>
        {hasFilters && <button className="header-action-button" type="button" onClick={clearFilters}>Clear Filters</button>}
      </section>

      <section className="billing-workbench">
        <article className="content-card billing-register-panel">
          <div className="section-head"><div><span className="card-label">Invoices</span><h2>All Invoices</h2></div><StatusPill tone="neutral">{invoices.length} {invoices.length === 1 ? "Invoice" : "Invoices"}</StatusPill></div>
          <div className="billing-register-head"><span>Invoice and Customer</span><span>Amount / Still Owed</span><span>Due and POD</span><span>Status</span></div>
          <div className="billing-register-list">
            {invoices.slice(0, rowsShown).map(item => (
              <button className={`billing-register-item${item.id === selectedInvoice?.id ? " active" : ""}`} key={item.id} type="button" onClick={() => setSelectedInvoiceId(item.id)}>
                <span><strong>{item.invoice}</strong><small>{item.client} · {item.tripCode || "No Job"}</small></span>
                <span><strong>{item.amount}</strong><small>{item.balanceAmount} Still Owed</small></span>
                <span><strong>{item.dueLabel}</strong><small>{!item.tripCode ? "No Job Linked" : item.podVerified ? "POD Verified" : "POD Pending"}</small></span>
                <span><StatusPill tone={item.tone}>{item.statusLabel}</StatusPill><small>{item.lane}</small></span>
              </button>
            ))}
            {!loading && invoices.length === 0 && <p className="finance-empty">{hasFilters ? "No invoices match your filters." : "No invoices yet. Create your first invoice."}</p>}
          </div>
          {invoices.length > rowsShown && <div className="finance-more"><span>Showing {rowsShown} of {invoices.length}</span><button className="header-action-button" type="button" onClick={() => setRowsShown(count => count + 100)}>Show More</button></div>}
        </article>

        <aside className="content-card billing-inspector">
          {selectedInvoice ? <>
            <div className="section-head"><div><span className="card-label">Chosen Invoice</span><h2>{selectedInvoice.invoice}</h2></div><StatusPill tone={selectedInvoice.tone}>{selectedInvoice.statusLabel}</StatusPill></div>
            <div className="billing-inspector-client"><strong>{selectedInvoice.client}</strong><p>{[selectedInvoice.tripCode || "No job linked", selectedInvoice.lane].filter(Boolean).join(" · ")}</p></div>
            <dl className="billing-inspector-facts">
              <div><dt>Net</dt><dd>{selectedInvoice.netAmount}</dd></div><div><dt>VAT ({selectedInvoice.vatRate}%)</dt><dd>{selectedInvoice.vatAmount}</dd></div>
              <div><dt>Gross</dt><dd>{selectedInvoice.amount}</dd></div><div><dt>Paid</dt><dd>{selectedInvoice.paidAmount}{selectedInvoice.creditedValue > 0 && <small> + Credit £{selectedInvoice.creditedValue.toFixed(2)}</small>}</dd></div>
              <div><dt>Balance</dt><dd>{selectedInvoice.balanceAmount}</dd></div><div><dt>Due</dt><dd>{selectedInvoice.dueLabel}</dd></div>
            </dl>
            {selectedInvoice.tripCode && <div className={`billing-pod-state ${selectedInvoice.podVerified ? "verified" : "pending"}`}><span>{selectedInvoice.podVerified ? "POD Verified" : "POD Pending"}</span><button type="button" onClick={() => togglePod(selectedInvoice)}>{selectedInvoice.podVerified ? "Mark Pending" : "Verify POD"}</button></div>}
            <div className="billing-inspector-actions">
              <button className="af-submit-btn" type="button" onClick={() => navigate(`/admin/billing/${selectedInvoice.id}`)}>{["paid", "draft"].includes(selectedInvoice.status) ? "Open Invoice" : "Open and Record Payment"}</button>
              {selectedInvoice.status === "draft" && <button className="header-action-button" type="button" onClick={() => setSending({ id: selectedInvoice.id, number: selectedInvoice.invoice, client: selectedInvoice.client, amount: selectedInvoice.amount })}>Mark as Sent</button>}
              {selectedInvoice.status !== "hold" && selectedInvoice.status !== "paid" && <button className="header-action-button" type="button" onClick={() => updateStatus(selectedInvoice.id, "hold")}>Place on Hold</button>}
              {selectedInvoice.status === "hold" && <button className="header-action-button" type="button" onClick={() => updateStatus(selectedInvoice.id, "release")}>Release Hold</button>}
              <button className="header-action-button" type="button" onClick={() => navigate(`/admin/billing/${selectedInvoice.id}/edit`)}>{selectedInvoice.locked ? "Edit Details" : "Edit Invoice"}</button>
              {selectedInvoice.locked && selectedInvoice.balanceAmountValue > 0 && <button className="header-action-button" type="button" onClick={() => navigate(`/admin/billing/${selectedInvoice.id}?credit=1`)}>Credit Note</button>}
              {!selectedInvoice.locked && <button className="header-action-button danger" type="button" onClick={() => setDeleteTarget(selectedInvoice)}>Delete Draft</button>}
            </div>
          </> : <p className="finance-empty">Select an invoice to review.</p>}
        </aside>
      </section>
      {sending && <MarkSentModal invoice={sending} onCancel={() => setSending(null)} onDone={() => { setSending(null); refetch(false); }} />}
      <DeleteReasonModal
        open={Boolean(deleteTarget)}
        title="Delete Invoice"
        recordLabel={deleteTarget ? `${deleteTarget.invoice} · ${deleteTarget.client}` : ""}
        loading={deleting}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={confirmDeleteInvoice}
      />
    </AdminWorkspaceLayout>
  );
}
