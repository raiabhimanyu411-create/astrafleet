import { asLabel } from "../utils/titleCase";
import { useEffect, useState } from "react";

const reasonCategories = [
  { value: "duplicate", label: "Duplicate" },
  { value: "client_request", label: "Client Request" },
  { value: "incorrect_amount", label: "Incorrect Amount" },
  { value: "wrong_assignment", label: "Wrong Assignment" },
  { value: "compliance_issue", label: "Compliance Issue" },
  { value: "data_correction", label: "Data Correction" },
  { value: "other", label: "Other" }
];

export function DeleteReasonModal({
  open,
  title,
  recordLabel,
  body,
  details = null,
  confirmDisabled = false,
  confirmLabel = "Confirm delete",
  loading = false,
  onCancel,
  onConfirm
}) {
  const [reason, setReason] = useState("");
  const [reasonCategory, setReasonCategory] = useState("");

  useEffect(() => {
    if (open) {
      setReason("");
      setReasonCategory("");
    }
  }, [open]);

  if (!open) return null;

  const cleanReason = reason.trim();
  const isValid = cleanReason.length >= 5 && reasonCategory;

  return (
    <div className="modal-backdrop" role="presentation">
      <div className="reason-modal" role="dialog" aria-modal="true" aria-labelledby="delete-reason-title">
        <div className="section-head">
          <div>
            <span className="card-label">Reason Required</span>
            <h2 id="delete-reason-title">{asLabel(title, 14)}</h2>
          </div>
        </div>
        {recordLabel && <p className="reason-modal-record">{recordLabel}</p>}
        <p className="reason-modal-body">
          {body || "This action will be visible in the admin activity report with your name, time, and reason."}
        </p>
        {details}
        <label className="af-field">
          <span className="af-label">Reason Category</span>
          <select className="af-select" value={reasonCategory} onChange={e => setReasonCategory(e.target.value)}>
            <option value="">Select a Category</option>
            {reasonCategories.map(category => (
              <option key={category.value} value={category.value}>{asLabel(category.label)}</option>
            ))}
          </select>
        </label>
        <label className="af-field">
          <span className="af-label">Deletion Reason</span>
          <textarea
            autoFocus
            className="af-input reason-modal-input"
            value={reason}
            onChange={e => setReason(e.target.value)}
            placeholder="Write a clear reason for this action..."
          />
        </label>
        <div className="reason-modal-footer">
          <button className="header-action-button" type="button" onClick={onCancel} disabled={loading}>
            Cancel
          </button>
          <button
            className="header-action-button danger"
            type="button"
            disabled={!isValid || loading || confirmDisabled}
            onClick={() => onConfirm({ reason: cleanReason, reasonCategory })}
          >
            {loading ? "Working..." : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
