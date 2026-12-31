import { asLabel } from "../../../utils/titleCase";
import { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { getCustomerById } from "../../../api/customerApi";
import { StateNotice } from "../../../components/StateNotice";
import { StatusPill, statusLabel } from "../../../components/StatusPill";
import { AdminWorkspaceLayout } from "../AdminWorkspaceLayout";

// Fixed words from the server, not text somebody typed.
const FIXED_VALUES = new Set(["No postcode given", "No driver assigned", "No vehicle assigned", "No trailer assigned", "No limit", "Custom route"]);

function DetailField({ label, value }) {
  return (
    <div className="fl-field">
      <span className="fl-field-label">{asLabel(label)}</span>
      <strong className="fl-field-value">{FIXED_VALUES.has(value) ? asLabel(value) : value || "—"}</strong>
    </div>
  );
}

const countText = (shown, total, word) => `${total > shown ? `Latest ${shown} of ${total}` : total} ${word}${total === 1 ? "" : "s"}`;

export function CustomerDetailPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [data, setData]       = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError]     = useState("");

  useEffect(() => {
    getCustomerById(id)
      .then(r => setData(r.data))
      .catch(() => setError("Could not load customer details."))
      .finally(() => setLoading(false));
  }, [id]);

  return (
    <AdminWorkspaceLayout
      badge="Customer Accounts"
      title={data?.companyName || "Customer Detail"}
      description="Full customer profile, jobs and invoices."
      highlights={[]}
    >
      <div className="af-page">
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 20 }}>
          <button className="af-back-btn" type="button" onClick={() => navigate("/admin/customers")}>
            ← Back to Customers
          </button>
          {data && (
            <button
              className="af-submit-btn"
              type="button"
              onClick={() => navigate(`/admin/customers/${id}/edit`)}
            >
              Edit Customer
            </button>
          )}
        </div>

        <StateNotice loading={loading} error={error} />

        {data && (
          <>
            {/* Profile card */}
            <div className="af-section" style={{ marginBottom: 16 }}>
              <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 16, marginBottom: 16 }}>
                <div>
                  <p className="af-section-title" style={{ margin: 0 }}>Company Profile</p>
                  <h2 style={{ margin: "6px 0 4px", fontSize: "1.3rem" }}>{data.companyName}</h2>
                  <span style={{ fontSize: "0.8rem", color: "#5F6B7A" }}>Customer Since {data.since}</span>
                </div>
                <StatusPill tone={data.tone}>{statusLabel(data.status)}</StatusPill>
              </div>
              <div className="detail-grid">
                <DetailField label="Contact Name"    value={data.contactName} />
                <DetailField label="Email"           value={data.email} />
                <DetailField label="Phone"           value={data.phone} />
                <DetailField label="Postcode"        value={data.postcode} />
                <DetailField label="VAT Number"      value={data.vatNumber} />
                <DetailField label="Company or Tax Reference" value={data.taxDetails} />
                <DetailField label="Payment Terms"   value={`Net ${data.paymentTermsDays} days`} />
                {data.showMoney && <DetailField label="Credit Limit" value={data.creditLimitGbp != null ? `£${Number(data.creditLimitGbp).toLocaleString("en-GB", { minimumFractionDigits: 2 })}` : "No limit"} />}
                {data.showMoney && <DetailField label="Outstanding" value={`${data.outstanding}${data.overdue ? ` (${data.overdue} overdue)` : ""}${data.overLimit ? " · over the credit limit" : ""}`} />}
                <div className="detail-wide">
                  <DetailField label="Address" value={data.address} />
                </div>
                <div className="detail-wide">
                  <DetailField label="Billing Address" value={data.billingAddress || "Same as Address"} />
                </div>
                <div className="detail-wide">
                  <DetailField label="Saved Pickup Addresses" value={data.savedPickupAddresses || "—"} />
                </div>
                <div className="detail-wide">
                  <DetailField label="Saved Drop Addresses" value={data.savedDropAddresses || "—"} />
                </div>
                {data.showMoney && (
                  <div className="detail-wide">
                    <DetailField label="Rate Contract" value={data.rateContract || "—"} />
                  </div>
                )}
              </div>
            </div>

            {/* Trips */}
            <div className="content-card" style={{ marginBottom: 16 }}>
              <div className="section-head">
                <div>
                  <span className="card-label">Job History</span>
                  <h2>Jobs Linked to This Customer</h2>
                </div>
                <StatusPill tone="neutral">{countText(data.trips.length, data.totalJobs, "job")}</StatusPill>
              </div>

              {data.trips.length === 0 ? (
                <p style={{ color: "var(--subtle)", fontSize: "0.86rem", margin: 0 }}>No jobs for this customer yet.</p>
              ) : (
                <div className="data-rows">
                  {data.trips.map(t => (
                    <div
                      className="data-row"
                      key={t.id}
                      style={{ cursor: "pointer" }}
                      onClick={() => navigate(`/admin/jobs/${t.id}`)}
                    >
                      <div>
                        <strong>{t.code}</strong>
                        <p>{t.lane}</p>
                      </div>
                      <div>
                        <span>{t.driver}</span>
                        <p>Departure: {t.departure}</p>
                      </div>
                      <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 4 }}>
                        <StatusPill tone={t.tone}>{statusLabel(t.status)}</StatusPill>
                        <span style={{ fontSize: "0.8rem", fontWeight: 600, color: "#414D5C" }}>{t.freight}</span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Invoices */}
            {data.showMoney && <div className="content-card">
              <div className="section-head">
                <div>
                  <span className="card-label">Invoice History</span>
                  <h2>Invoices Raised for This Customer</h2>
                </div>
                <StatusPill tone="neutral">{countText(data.invoices.length, data.totalInvoices, "invoice")}</StatusPill>
              </div>

              {data.invoices.length === 0 ? (
                <p style={{ color: "var(--subtle)", fontSize: "0.86rem", margin: 0 }}>No invoices found for this customer.</p>
              ) : (
                <div className="data-rows">
                  {data.invoices.map(inv => (
                    <div
                      className="data-row"
                      key={inv.id}
                      role="link"
                      tabIndex={0}
                      style={{ cursor: "pointer" }}
                      onClick={() => navigate(`/admin/billing/${inv.id}`)}
                      onKeyDown={e => { if (e.key === "Enter") navigate(`/admin/billing/${inv.id}`); }}
                    >
                      <div>
                        <strong>{inv.invoiceNo}</strong>
                        <p>{inv.podVerified ? "POD Verified" : "POD Pending"}</p>
                      </div>
                      <div>
                        <span>{inv.amount}</span>
                        <p>{inv.owed ? `${inv.owed} still to pay · ` : ""}Due: {inv.due}</p>
                      </div>
                      <StatusPill tone={inv.tone}>{inv.statusLabel || statusLabel(inv.status)}</StatusPill>
                    </div>
                  ))}
                </div>
              )}
            </div>}
          </>
        )}
      </div>
    </AdminWorkspaceLayout>
  );
}
