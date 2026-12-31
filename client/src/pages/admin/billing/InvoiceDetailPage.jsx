import { asLabel } from "../../../utils/titleCase";
import { useEffect, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { deleteInvoice, getInvoiceById, recordInvoicePayment, removeInvoiceCredit, removeInvoicePayment, updateInvoiceStatus } from "../../../api/adminApi";
import { DeleteReasonModal } from "../../../components/DeleteReasonModal";
import { statusLabel, StatusPill } from "../../../components/StatusPill";
import { usePrint } from "../../../components/PrintSheet";
import { CreditNoteModal, MarkSentModal } from "./BillingModals";
import { CreditDoc, InvoiceDoc } from "./InvoiceDocs";
import { AdminWorkspaceLayout } from "../AdminWorkspaceLayout";
import { ukNow } from "../../../utils/ukJobTime";
import { apiErrorMessage } from "../../../utils/apiError";
import { DateInput } from "../../../components/DateInput";

function DetailBlock({ label, value }) {
  return (
    <div>
      <span>{asLabel(label)}</span>
      <strong>{value || "—"}</strong>
    </div>
  );
}

export function InvoiceDetailPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [invoice, setInvoice] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [actionError, setActionError] = useState("");
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [params, setParams] = useSearchParams();
  const [modal, setModal] = useState("");
  const [message, setMessage] = useState("");
  const [creditToRemove, setCreditToRemove] = useState(null);
  const { sheet, print } = usePrint(invoice ? `${invoice.invoiceNo} ${invoice.clientName}` : "", invoice ? <InvoiceDoc invoice={invoice} /> : null);
  const [paymentToRemove, setPaymentToRemove] = useState(null);
  const [recordingPayment, setRecordingPayment] = useState(false);
  const [payment, setPayment] = useState({
    payment_date: ukNow().slice(0, 10),
    amount_gbp: "",
    payment_method: "bank_transfer",
    payment_reference: "",
    notes: ""
  });

  function load() {
    getInvoiceById(id)
      .then(r => setInvoice(r.data))
      .catch(() => setError("Invoice details could not be loaded."))
      .finally(() => setLoading(false));
  }

  useEffect(() => {
    setLoading(true);
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  // "Credit note" on the Billing list opens this page with ?credit=1.
  useEffect(() => {
    if (!invoice || !params.get("credit")) return;
    if (invoice.locked && invoice.balanceValue > 0) setModal("credit");
    setParams({}, { replace: true });
  }, [invoice, params, setParams]);

  function finish(text) {
    setModal("");
    setMessage(text);
    load();
  }

  async function handleRemoveCredit(payload) {
    setActionError("");
    setDeleting(true);
    try {
      const { data } = await removeInvoiceCredit(id, creditToRemove.id, payload);
      finish(data.message);
    } catch (err) {
      setActionError(apiErrorMessage(err, "The credit note could not be removed."));
    } finally {
      setCreditToRemove(null);
      setDeleting(false);
    }
  }

  async function handleStatus(payment_status) {
    setActionError("");
    try {
      await updateInvoiceStatus(id, { payment_status });
      load();
    } catch (err) {
      setActionError(apiErrorMessage(err, "Invoice status could not be updated."));
    }
  }

  async function handlePodToggle() {
    setActionError("");
    try {
      await updateInvoiceStatus(id, { pod_verified: !invoice.podVerified });
      load();
    } catch (err) {
      setActionError(apiErrorMessage(err, "POD status could not be updated."));
    }
  }

  async function handleDelete(payload) {
    setActionError("");
    setDeleting(true);
    try {
      await deleteInvoice(id, payload);
      navigate("/admin/billing");
    } catch (err) {
      setActionError(apiErrorMessage(err, "Invoice could not be deleted."));
    } finally {
      setDeleting(false);
    }
  }

  async function handleRemovePayment(payload) {
    setActionError("");
    setDeleting(true);
    try {
      await removeInvoicePayment(id, paymentToRemove.id, payload);
      load();
    } catch (err) {
      setActionError(apiErrorMessage(err, "Payment could not be removed."));
    } finally {
      setPaymentToRemove(null);
      setDeleting(false);
    }
  }

  async function handlePayment(e) {
    e.preventDefault();
    setActionError("");
    setRecordingPayment(true);
    try {
      await recordInvoicePayment(id, { ...payment, amount_gbp: Number(payment.amount_gbp) });
      setPayment(prev => ({ ...prev, amount_gbp: "", payment_reference: "", notes: "" }));
      load();
    } catch (err) {
      setActionError(apiErrorMessage(err, "Payment could not be recorded."));
    } finally {
      setRecordingPayment(false);
    }
  }

  return (
    <AdminWorkspaceLayout
      badge="Invoicing & Billing"
      title={invoice ? invoice.invoiceNo : "Invoice Detail"}
      description={invoice ? `${invoice.clientName} · ${invoice.amountFormatted}` : "Invoice detail with trip, POD, and payment tracking."}
      highlights={[]}
    >
      <div className="af-page">
        <div className="af-back-row af-back-row--actions">
          <button className="af-back-btn" type="button" onClick={() => navigate("/admin/billing")}>
            ← Back to Billing
          </button>
          {invoice && (
            <div className="af-head-actions">
              {!invoice.locked && <button className="header-action-button danger" type="button" onClick={() => setShowDeleteModal(true)}>Delete Draft</button>}
              {invoice.locked && invoice.balanceValue > 0 && <button className="header-action-button" type="button" onClick={() => setModal("credit")}>Credit Note</button>}
              <button className="header-action-button" type="button" onClick={() => navigate(`/admin/billing/${id}/edit`)}>{invoice.locked ? "Edit PO, Due Date, Notes" : "Edit Invoice"}</button>
              <button className={invoice.paymentStatus === "draft" ? "header-action-button" : "af-submit-btn"} type="button" onClick={() => print()}>Print / Save PDF</button>
              {invoice.paymentStatus === "draft" && <button className="af-submit-btn" type="button" onClick={() => setModal("sent")}>Mark as Sent</button>}
            </div>
          )}
        </div>

        {loading && (
          <div className="state-card">
            <span className="state-dot loading" />
            <div><strong>Loading...</strong><p>Loading Invoice Details</p></div>
          </div>
        )}

        {error && (
          <div className="state-card error">
            <span className="state-dot error" />
            <div><strong>Load Error</strong><p>{error}</p></div>
          </div>
        )}

        {invoice && (
          <>
            <div className="content-card" style={{ marginBottom: 16 }}>
              <div className="section-head">
                <div>
                  <span className="card-label">Invoice</span>
                  <h2 style={{ margin: "4px 0 0", fontSize: "1.35rem" }}>{invoice.invoiceNo}</h2>
                </div>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", justifyContent: "flex-end" }}>
                  <StatusPill tone={invoice.tone}>{invoice.statusLabel}</StatusPill>
                  {invoice.tripId && <StatusPill tone={invoice.podVerified ? "success" : "warning"}>
                    {invoice.podVerified ? "POD Verified" : "POD Pending"}
                  </StatusPill>}
                </div>
              </div>

              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 12 }}>
                {invoice.paymentStatus === "hold" && (
                  <button className="header-action-button" style={{ height: 30, padding: "0 10px", fontSize: "var(--fs-12)" }} type="button" onClick={() => handleStatus("release")}>
                    Release Hold
                  </button>
                )}
                {!["hold", "paid"].includes(invoice.paymentStatus) && (
                  <button className="header-action-button" style={{ height: 30, padding: "0 10px", fontSize: "var(--fs-12)" }} type="button" onClick={() => handleStatus("hold")}>
                    Place on Hold
                  </button>
                )}
                {invoice.tripId && <button className="header-action-button" style={{ height: 30, padding: "0 10px", fontSize: "var(--fs-12)" }} type="button" onClick={handlePodToggle}>
                  {invoice.podVerified ? "Mark POD Pending" : "Verify POD"}
                </button>}
              </div>
              {message && <p className="billing-done" role="status">{message}</p>}

              {actionError && (
                <div className="state-card error" style={{ marginTop: 12 }}>
                  <span className="state-dot error" />
                  <div><strong>Action Error</strong><p>{actionError}</p></div>
                </div>
              )}
            </div>

            <div className="content-grid" style={{ marginBottom: 16 }}>
              <article className="content-card">
                <div className="section-head">
                  <div>
                    <span className="card-label">Billing</span>
                    <h2>Customer and Payment</h2>
                  </div>
                </div>
                <div className="detail-grid">
                  <div className="detail-wide"><DetailBlock label="Client" value={invoice.clientName} /></div>
                  <DetailBlock label="Amount" value={invoice.amountFormatted} />
                  <DetailBlock label="Net" value={invoice.netAmountFormatted} />
                  <DetailBlock label={invoice.vatLabel || `VAT (${invoice.vatRate}%)`} value={invoice.vatAmountFormatted} />
                  <DetailBlock label="Paid" value={invoice.paidAmountFormatted} />
                  {invoice.creditedValue > 0 && <DetailBlock label="Credit Notes" value={invoice.creditedAmountFormatted} />}
                  <DetailBlock label="Still Owed" value={invoice.balanceFormatted} />
                  <DetailBlock label="Currency" value={invoice.currency} />
                  <DetailBlock label="Issued" value={invoice.issuedAt} />
                  <DetailBlock label="Due" value={invoice.dueDate} />
                  <DetailBlock label="Supply / Tax Point" value={invoice.supplyDate} />
                  <DetailBlock label="PO Reference" value={invoice.purchaseOrderRef} />
                  <div className="detail-wide"><DetailBlock label="Customer Address" value={invoice.customerAddress} /></div>
                  <DetailBlock label="Customer VAT no." value={invoice.customerVatNumber} />
                  <div className="detail-wide"><DetailBlock label="Description" value={invoice.serviceDescription} /></div>
                </div>
              </article>

              <article className="content-card">
                <div className="section-head">
                  <div>
                    <span className="card-label">On This Invoice</span>
                    <h2>{invoice.jobs.length > 1 ? `${invoice.jobs.length} Jobs` : "Job and Proof of Delivery"}</h2>
                  </div>
                </div>
                {invoice.form.lines.length > 0 ? (
                  <ul className="invoice-lines">
                    {invoice.lines.map(line => <li key={line.id}><span>{line.description}{line.date && <small>{line.date}</small>}</span><strong>{line.net}</strong></li>)}
                  </ul>
                ) : (
                  <div className="detail-grid">
                    <DetailBlock label="Job" value={invoice.tripCode} />
                    <DetailBlock label="POD Status" value={statusLabel(invoice.tripPodStatus)} />
                    <div className="detail-wide"><DetailBlock label="Route" value={invoice.lane} /></div>
                  </div>
                )}
                {invoice.credits.length > 0 && (
                  <div className="data-rows compact invoice-credits">
                    {invoice.credits.map(credit => (
                      <div className="data-row" key={credit.id}>
                        <div><strong>{credit.number} · {credit.amount}</strong><p>{credit.date} · {credit.reason}</p></div>
                        <div className="finance-table-actions">
                          <button className="header-action-button" type="button" onClick={() => print(`${credit.number} ${invoice.clientName}`, <CreditDoc invoice={invoice} credit={credit} />)}>Print</button>
                          <button className="header-action-button" type="button" onClick={() => setCreditToRemove(credit)}>Remove</button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </article>
            </div>

            <div className="content-grid" style={{ marginBottom: 16 }}>
              <article className="content-card">
                <div className="section-head">
                  <div><span className="card-label">Supplier</span><h2>Legal and Remittance Details</h2></div>
                </div>
                <div className="detail-grid">
                  <DetailBlock label="Legal Name" value={invoice.supplierName} />
                  <DetailBlock label="VAT Number" value={invoice.supplierVatNumber} />
                  <div className="detail-wide"><DetailBlock label="Address" value={invoice.supplierAddress} /></div>
                  <div className="detail-wide"><DetailBlock label="Payment Terms" value={invoice.paymentTerms} /></div>
                  <div className="detail-wide"><DetailBlock label="Bank Details" value={invoice.bankDetails} /></div>
                </div>
              </article>

              <article className="content-card">
                <div className="section-head">
                  <div><span className="card-label">Receipts</span><h2>Payment Ledger</h2></div>
                </div>
                <div className="data-rows compact">
                  {(invoice.payments || []).map(item => (
                    <div className="data-row" key={item.id}>
                      <div><strong>{item.amount}</strong><p>{item.date} · {item.method.replaceAll("_", " ")}</p></div>
                      <div><strong>{item.reference}</strong><p>{item.notes || "No Note"}</p></div>
                      <button className="header-action-button" type="button" onClick={() => setPaymentToRemove(item)}>Remove</button>
                    </div>
                  ))}
                  {(invoice.payments || []).length === 0 && <p className="finance-empty">No payments recorded.</p>}
                </div>
                {invoice.paymentStatus === "draft" && <p className="finance-empty">Mark this invoice as sent first, then record its payment here.</p>}
                {!["paid", "draft"].includes(invoice.paymentStatus) && (
                  <form className="af-form" onSubmit={handlePayment} style={{ marginTop: 12 }}>
                    <div className="af-cols af-cols-2 tight">
                      <DateInput className="af-input" value={payment.payment_date} onChange={e => setPayment(prev => ({ ...prev, payment_date: e.target.value }))} required />
                      <input className="af-input" type="number" min="0.01" step="0.01" placeholder="Amount £" value={payment.amount_gbp} onChange={e => setPayment(prev => ({ ...prev, amount_gbp: e.target.value }))} required />
                      <select className="af-select" value={payment.payment_method} onChange={e => setPayment(prev => ({ ...prev, payment_method: e.target.value }))}>
                        <option value="bank_transfer">Bank Transfer</option>
                        <option value="card">Card</option>
                        <option value="direct_debit">Direct Debit</option>
                        <option value="cheque">Cheque</option>
                        <option value="cash">Cash</option>
                        <option value="other">Other</option>
                      </select>
                      <input className="af-input" placeholder="Payment Reference" value={payment.payment_reference} onChange={e => setPayment(prev => ({ ...prev, payment_reference: e.target.value }))} required />
                    </div>
                    <button className="af-submit-btn" type="submit" disabled={recordingPayment}>
                      {recordingPayment ? "Recording..." : "Record Payment"}
                    </button>
                  </form>
                )}
              </article>
            </div>

            <div className="content-card" style={{ marginBottom: 16 }}>
              <div className="section-head">
                <div>
                  <span className="card-label">Notes</span>
                  <h2>Billing Notes</h2>
                </div>
              </div>
              <p style={{ margin: 0, color: "#424650", fontSize: "0.9rem" }}>{invoice.notes || "No notes recorded."}</p>
            </div>

          </>
        )}
      </div>
      <DeleteReasonModal
        open={showDeleteModal}
        title="Delete Draft Invoice"
        recordLabel={invoice ? `${invoice.invoiceNo} · ${invoice.clientName}` : ""}
        loading={deleting}
        onCancel={() => setShowDeleteModal(false)}
        onConfirm={handleDelete}
      />
      {modal === "sent" && <MarkSentModal invoice={{ id, number: invoice.invoiceNo, client: invoice.clientName, amount: invoice.amountFormatted }} onCancel={() => setModal("")} onDone={() => finish("Marked as sent. Now save the PDF and send it to the customer.")} />}
      {modal === "credit" && <CreditNoteModal invoice={{ id, number: invoice.invoiceNo, client: invoice.clientName, balance: invoice.balanceFormatted, balanceValue: invoice.balanceValue }} onCancel={() => setModal("")} onDone={finish} />}
      {sheet}
      <DeleteReasonModal
        open={Boolean(creditToRemove)}
        title="Remove Credit Note"
        confirmLabel="Remove Credit Note"
        recordLabel={creditToRemove ? `${creditToRemove.number} · ${creditToRemove.amount} · ${creditToRemove.reason}` : ""}
        loading={deleting}
        onCancel={() => setCreditToRemove(null)}
        onConfirm={handleRemoveCredit}
      />
      <DeleteReasonModal
        open={Boolean(paymentToRemove)}
        title="Remove Payment"
        confirmLabel="Remove Payment"
        recordLabel={paymentToRemove ? `${paymentToRemove.amount} · ${paymentToRemove.date} · ${paymentToRemove.reference}` : ""}
        loading={deleting}
        onCancel={() => setPaymentToRemove(null)}
        onConfirm={handleRemovePayment}
      />
    </AdminWorkspaceLayout>
  );
}
