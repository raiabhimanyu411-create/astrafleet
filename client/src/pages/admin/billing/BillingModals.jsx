import { asLabel } from "../../../utils/titleCase";
import { useState } from "react";
import { addInvoiceCredit, updateInvoiceStatus } from "../../../api/adminApi";
import { apiErrorMessage } from "../../../utils/apiError";
import { PopupClose } from "../../../components/PopupClose";

function Modal({ title, record, children, onCancel, onConfirm, confirm, busy, error }) {
  return (
    <div className="modal-backdrop af-side" role="presentation">
      <form className="reason-modal" role="dialog" aria-modal="true" aria-labelledby="billing-modal-title" onSubmit={event => { event.preventDefault(); onConfirm(); }}>
        <div className="section-head"><h2 id="billing-modal-title">{asLabel(title, 14)}</h2>{!busy && <PopupClose onClick={onCancel} />}</div>
        <p className="reason-modal-record">{record}</p>
        {children}
        {error && <p className="billing-modal-error" role="alert">{error}</p>}
        <div className="reason-modal-footer">
          <button className="header-action-button" type="button" onClick={onCancel} disabled={busy}>Cancel</button>
          <button className="af-submit-btn" type="submit" disabled={busy}>{busy ? "Working..." : confirm}</button>
        </div>
      </form>
    </div>
  );
}

function useSave(run, onDone) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return [busy, error, async () => {
    setBusy(true); setError("");
    try { const { data } = await run(); onDone(data?.message || ""); }
    catch (err) { setError(apiErrorMessage(err, "This could not be saved.")); setBusy(false); }
  }];
}

// invoice: { id, number, client, amount }
export function MarkSentModal({ invoice, onCancel, onDone }) {
  const [busy, error, save] = useSave(() => updateInvoiceStatus(invoice.id, { payment_status: "sent" }), onDone);
  return (
    <Modal title="Mark as Sent" record={`${invoice.number} · ${invoice.client} · ${invoice.amount}`} onCancel={onCancel} onConfirm={save} confirm="Mark as Sent" busy={busy} error={error}>
      <p className="reason-modal-body">AstraFleet does not email the invoice. Open it, use Print / save PDF and send the PDF to the customer yourself. From now on its amount is locked: a mistake is corrected with a credit note.</p>
    </Modal>
  );
}

// invoice: { id, number, client, balance, balanceValue }
export function CreditNoteModal({ invoice, onCancel, onDone }) {
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [busy, error, save] = useSave(() => addInvoiceCredit(invoice.id, { amount_gbp: Number(amount), reason }), onDone);
  return (
    <Modal title="Credit Note" record={`${invoice.number} · ${invoice.client} · ${invoice.balance} still owed`} onCancel={onCancel} onConfirm={save} confirm="Make Credit Note" busy={busy} error={error}>
      <p className="reason-modal-body">Takes money off this invoice: the customer paid less for damage, or the invoice was wrong. When all of an unpaid invoice is taken off, its jobs can be invoiced again.</p>
      <label className="af-field">
        <span className="af-label">Amount to take off, with VAT (£)</span>
        <span className="billing-credit-amount">
          <input className="af-input" name="amount_gbp" type="number" min="0.01" step="0.01" max={invoice.balanceValue} value={amount} onChange={event => setAmount(event.target.value)} autoFocus required />
          <button className="header-action-button" type="button" onClick={() => setAmount(String(invoice.balanceValue))}>All of It ({invoice.balance})</button>
        </span>
      </label>
      <label className="af-field">
        <span className="af-label">Reason, printed on the credit note</span>
        <input className="af-input" name="reason" value={reason} maxLength={255} onChange={event => setReason(event.target.value)} placeholder="E.g. One pallet damaged" required />
      </label>
    </Modal>
  );
}
