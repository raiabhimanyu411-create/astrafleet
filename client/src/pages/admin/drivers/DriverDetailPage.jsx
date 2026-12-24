import { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { getDriverById } from "../../../api/driverApi";
import { StateNotice } from "../../../components/StateNotice";
import { StatusPill } from "../../../components/StatusPill";
import { AdminWorkspaceLayout } from "../AdminWorkspaceLayout";

function DetailField({ label, value }) {
  return (
    <div className="fl-field">
      <span className="fl-field-label">{label}</span>
      <strong className="fl-field-value">{value || "—"}</strong>
    </div>
  );
}

const DOCUMENTS = [
  { key: "licence", label: "Driving licence", number: "number" },
  { key: "cpc", label: "Driver CPC", number: "number" },
  { key: "medical", label: "D4 medical" },
  { key: "tacho", label: "Tacho card", number: "cardNumber" }
];

function daysText(days) {
  if (days === null || days === undefined) return "Expiry not recorded";
  if (days < 0) return `Expired ${Math.abs(days)} day${days === -1 ? "" : "s"} ago`;
  return days === 0 ? "Expires today" : `${days} day${days === 1 ? "" : "s"} left`;
}

export function DriverDetailPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [data, setData]       = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError]     = useState("");

  useEffect(() => {
    getDriverById(id)
      .then(r => setData(r.data))
      .catch(() => setError("Could not load driver details."))
      .finally(() => setLoading(false));
  }, [id]);

  return (
    <AdminWorkspaceLayout
      badge="Driver management"
      title={data?.fullName || "Driver profile"}
      description="Contact, documents, dispatch status and recent jobs."
      highlights={[]}
    >
      <div className="af-page">
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 20, flexWrap: "wrap", gap: 12 }}>
          <button className="af-back-btn" type="button" onClick={() => navigate("/admin/drivers")}>
            ← Back to drivers
          </button>
          {data && (
            <button className="af-submit-btn" type="button" onClick={() => navigate(`/admin/drivers/${id}/edit`)}>
              Edit driver
            </button>
          )}
        </div>

        <StateNotice loading={loading} error={error} />

        {data && (
          <>
          <div className="content-card" style={{ marginBottom: 14 }}>
            <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 16, marginBottom: 18, flexWrap: "wrap" }}>
              <div>
                <span className="card-label">Driver profile</span>
                <h2 style={{ margin: "6px 0 4px", fontSize: "1.3rem" }}>{data.fullName}</h2>
              </div>
              <span style={{ fontSize: "var(--fs-12)", color: "var(--subtle)" }}>Since {data.since}</span>
            </div>

            <div className="detail-grid">
              <DetailField label="Name" value={data.fullName} />
              <DetailField label="Contact number" value={data.phone} />
              <DetailField label="Email" value={data.email} />
              <DetailField label="Driver code" value={data.employeeCode} />
              <DetailField label="Emergency contact" value={[data.emergency?.name, data.emergency?.phone].filter(Boolean).join(" · ")} />
              <DetailField label="Penalty points" value={data.penaltyPoints == null ? "Not recorded" : String(data.penaltyPoints)} />
            </div>
          </div>

          <div className="content-card" style={{ marginBottom: 14 }}>
            <div className="section-head">
              <div><span className="card-label">Dispatch status</span><h2>{data.archived ? "Archived" : data.dispatchBlockers.length ? "Cannot be dispatched" : "Can be dispatched"}</h2></div>
              <StatusPill tone={data.archived ? "neutral" : data.dispatchBlockers.length ? "danger" : "success"}>{data.archived ? "Archived" : data.dispatchBlockers.length ? "Cannot dispatch" : "Clear"}</StatusPill>
            </div>
            {data.archived
              ? <p>Archived drivers cannot be dispatched. Restore them from the Drivers list.</p>
              : data.dispatchBlockers.length
                ? <ul className="driver-blocker-list">{data.dispatchBlockers.map(reason => <li key={reason}>{reason}</li>)}</ul>
                : <p>All documents are recorded and in date.</p>}
          </div>

          <div className="content-card" style={{ marginBottom: 14 }}>
            <div className="section-head"><div><span className="card-label">Documents</span><h2>Licence, CPC, medical and tacho card</h2></div></div>
            <div className="driver-doc-grid">
              {DOCUMENTS.map(doc => {
                const item = data[doc.key] || {};
                const missing = item.daysLeft === null || item.daysLeft === undefined;
                return (
                  <div className="driver-doc" key={doc.key}>
                    <strong>{doc.label}</strong>
                    <span>{missing ? "—" : item.expiry}</span>
                    {doc.number && <small>{item[doc.number] && item[doc.number] !== "Pending" ? item[doc.number] : "No number recorded"}</small>}
                    <StatusPill tone={missing ? "danger" : item.expiryTone}>{daysText(item.daysLeft)}</StatusPill>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="content-card" style={{ marginBottom: 14 }}>
            <div className="section-head"><div><span className="card-label">Jobs</span><h2>Recent jobs</h2></div><StatusPill tone="neutral">{`${data.trips.length} shown`}</StatusPill></div>
            {data.trips.length === 0 ? <p>No jobs yet.</p> : (
              <ul className="driver-trip-list">
                {data.trips.map(trip => (
                  <li key={trip.id}>
                    <button className="driver-trip-link" type="button" onClick={() => navigate(`/admin/jobs/${trip.id}`)}>{trip.code}</button>
                    <span>{trip.departure}</span>
                    <span>{trip.lane}</span>
                    <span>{trip.vehicle}</span>
                    <StatusPill tone={trip.statusTone}>{trip.status}</StatusPill>
                  </li>
                ))}
              </ul>
            )}
          </div>
          </>
        )}
      </div>
    </AdminWorkspaceLayout>
  );
}
