import { asLabel } from "../../../utils/titleCase";
import { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { getDriverById } from "../../../api/driverApi";
import { StateNotice } from "../../../components/StateNotice";
import { AdminWorkspaceLayout } from "../AdminWorkspaceLayout";

function DetailField({ label, value }) {
  return (
    <div className="fl-field">
      <span className="fl-field-label">{asLabel(label)}</span>
      <strong className="fl-field-value">{value || "—"}</strong>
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
      badge="Driver Management"
      title={data?.fullName || "Driver Profile"}
      description="Contact details and app login."
      highlights={[]}
    >
      <div className="af-page">
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 20, flexWrap: "wrap", gap: 12 }}>
          <button className="af-back-btn" type="button" onClick={() => navigate("/admin/drivers")}>
            ← Back to Drivers
          </button>
          {data && (
            <button className="af-submit-btn" type="button" onClick={() => navigate(`/admin/drivers/${id}/edit`)}>
              Edit Driver
            </button>
          )}
        </div>

        <StateNotice loading={loading} error={error} />

        {data && (
          <div className="content-card" style={{ marginBottom: 14 }}>
            <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 16, marginBottom: 18, flexWrap: "wrap" }}>
              <div>
                <span className="card-label">Driver Profile</span>
                <h2 style={{ margin: "6px 0 4px", fontSize: "1.3rem" }}>{data.fullName}</h2>
              </div>
              <span style={{ fontSize: "var(--fs-12)", color: "var(--subtle)" }}>Since {data.since}</span>
            </div>

            <div className="detail-grid">
              <DetailField label="Name" value={data.fullName} />
              <DetailField label="Contact Number" value={data.phone} />
              <DetailField label="App Login" value={data.email || "No Login Yet"} />
              <DetailField label="Employee Code" value={data.employeeCode} />
              <DetailField label="Home Depot" value={data.homeDepot} />
            </div>
          </div>
        )}
      </div>
    </AdminWorkspaceLayout>
  );
}
