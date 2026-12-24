import { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { getDriverById } from "../../../api/driverApi";
import { StateNotice } from "../../../components/StateNotice";
import { AdminWorkspaceLayout } from "../AdminWorkspaceLayout";
import { StatusPill } from "../../../components/StatusPill";

function DetailField({ label, value }) {
  return (
    <div className="fl-field">
      <span className="fl-field-label">{label}</span>
      <strong className="fl-field-value">{value || "—"}</strong>
    </div>
  );
}

// One row per legal document: expiry date plus how long is left, coloured like the Drivers list.
function DocumentRow({ label, number, doc }) {
  const days = doc?.daysLeft;
  const left = days == null ? "No date recorded"
    : days < 0 ? `Expired ${Math.abs(days)} day${Math.abs(days) === 1 ? "" : "s"} ago`
      : days === 0 ? "Expires today"
        : `${days} day${days === 1 ? "" : "s"} left`;
  return (
    <div className="driver-doc-row">
      <div>
        <strong>{label}</strong>
        <small>{number ? `No. ${number}` : "Number not recorded"}</small>
      </div>
      <div className="driver-doc-expiry">
        <span>{doc?.expiry && doc.expiry !== "—" ? doc.expiry : "—"}</span>
        <StatusPill tone={days == null ? "neutral" : doc?.expiryTone || "neutral"}>{left}</StatusPill>
      </div>
    </div>
  );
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
      description="Contact details, legal documents and whether this driver can be dispatched."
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
              <DetailField label="Employee code" value={data.employeeCode} />
              <DetailField label="Home depot" value={data.homeDepot} />
            </div>
          </div>
        )}

        {data && (
          <div className="content-card" style={{ marginBottom: 14 }}>
            <div className="section-head">
              <div><span className="card-label">Dispatch status</span><h2>{data.archived ? "Archived" : (data.dispatchBlockers || []).length ? "Cannot dispatch" : "Can be dispatched"}</h2></div>
              {!data.archived && (
                <StatusPill tone={(data.dispatchBlockers || []).length ? "danger" : "success"}>
                  {(data.dispatchBlockers || []).length ? "Cannot dispatch" : "Clear"}
                </StatusPill>
              )}
            </div>
            {data.archived
              ? <p className="finance-empty">Archived drivers cannot sign in or be put on a job.</p>
              : (data.dispatchBlockers || []).length
                ? <ul className="driver-blocker-list">{data.dispatchBlockers.map(reason => <li key={reason}>{reason}</li>)}</ul>
                : <p className="finance-empty">Licence, CPC, medical and tacho card are in date. Nothing stops this driver going on a job.</p>}
          </div>
        )}

        {data && (
          <div className="content-card" style={{ marginBottom: 14 }}>
            <div className="section-head">
              <div><span className="card-label">Legal documents</span><h2>Licence, CPC, medical and tacho card</h2></div>
            </div>
            <div className="driver-doc-list">
              <DocumentRow label="Driving licence" number={data.licence?.number} doc={data.licence} />
              <DocumentRow label="Driver CPC" number={data.cpc?.number} doc={data.cpc} />
              <DocumentRow label="D4 medical" doc={data.medical} />
              <DocumentRow label="Tacho card" number={data.tacho?.cardNumber} doc={data.tacho} />
            </div>
          </div>
        )}
      </div>
    </AdminWorkspaceLayout>
  );
}
