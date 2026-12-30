import { asLabel } from "../../utils/titleCase";
import { useEffect, useState } from "react";
import { withComplianceOverride } from "../../utils/complianceOverride";
import { useNavigate, useParams } from "react-router-dom";
import { deleteAdminTrip, getAdminTripById, updateAdminTripStatus } from "../../api/adminApi";
import { confirmDialog, promptDialog } from "../../components/AppDialog";
import { DeleteReasonModal } from "../../components/DeleteReasonModal";
import { StatusPill } from "../../components/StatusPill";
import { AdminWorkspaceLayout } from "./AdminWorkspaceLayout";
import { apiErrorMessage } from "../../utils/apiError";

const STATUS_OPTIONS = [
  ["planned", "Planned"],
  ["loading", "Loading"],
  ["active", "In transit"],
  ["blocked", "Blocked"],
  ["completed", "Completed"]
];
const statusLabel = (value) => STATUS_OPTIONS.find(([key]) => key === value)?.[1] || value;

function DetailBlock({ label, value }) {
  return (
    <div>
      <span>{asLabel(label)}</span>
      <strong>{value || "—"}</strong>
    </div>
  );
}

export function AdminTripDetailPage() {
  const { id } = useParams();
  const navigate = useNavigate();

  const [trip, setTrip] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [actionError, setActionError] = useState("");
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [nextStatus, setNextStatus] = useState("");

  function loadTrip() {
    setLoading(true);
    getAdminTripById(id)
      .then(r => setTrip(r.data))
      .catch(() => setError("Trip details could not be loaded."))
      .finally(() => setLoading(false));
  }

  useEffect(() => {
    loadTrip();
  }, [id]);

  async function handleStatus(status) {
    setActionError("");
    const title = `Change ${trip.tripCode} to ${statusLabel(status)}?`;
    const message = "Normally the driver app moves the job on. Change it by hand only to correct a mistake.";
    const confirmLabel = `Change to ${statusLabel(status)}`;
    let reason;
    if (status === "blocked") {
      reason = await promptDialog({
        title, message, confirmLabel, label: "Reason", minLength: 5, tone: "danger",
        placeholder: "E.g. Vehicle breakdown, customer site closed"
      });
      if (!reason) return;
    } else if (!(await confirmDialog({ title, message, confirmLabel, tone: "primary" }))) return;
    setNextStatus("");
    try {
      await withComplianceOverride(extra => updateAdminTripStatus(id, { status, ...(reason ? { reason } : {}), ...extra }));
      loadTrip();
    } catch (err) {
      setActionError(apiErrorMessage(err, "Trip status could not be updated."));
    }
  }

  async function handleDelete(payload) {
    setActionError("");
    setDeleting(true);
    try {
      await deleteAdminTrip(id, payload);
      navigate("/admin/trips");
    } catch (err) {
      setActionError(apiErrorMessage(err, "Trip could not be deleted."));
    } finally {
      setDeleting(false);
    }
  }

  return (
    <AdminWorkspaceLayout
      badge="Trip Detail"
      title={trip ? `Trip ${trip.tripCode}` : "Trip Detail"}
      description={
        trip
          ? `${trip.route?.from || "—"} → ${trip.route?.to || "—"} · ${trip.driver?.name || "Unassigned"}`
          : "Complete trip breakdown: driver, route, vehicle, schedule, and freight."
      }
      highlights={[]}
    >
      <div className="af-page">
        <div className="af-back-row af-back-row--actions">
          <button className="af-back-btn" type="button" onClick={() => navigate("/admin/trips")}>
            ← Back to Dispatch
          </button>
          {trip && (
            <div className="af-head-actions">
              <button className="header-action-button" type="button" onClick={() => navigate("/admin/trips/assign")}>+ Assign New Trip</button>
              <button className="af-submit-btn" type="button" onClick={() => navigate(`/admin/trips/${id}/edit`)}>Edit Trip</button>
              <button className="header-action-button danger" type="button" onClick={() => setShowDeleteModal(true)}>Delete Trip</button>
            </div>
          )}
        </div>

        {loading && (
          <div className="state-card">
            <span className="state-dot loading" />
            <div><strong>Loading...</strong><p>Loading Trip Details</p></div>
          </div>
        )}

        {error && (
          <div className="state-card error">
            <span className="state-dot error" />
            <div><strong>Load Error</strong><p>{error}</p></div>
          </div>
        )}

        {trip && (
          <>
            {/* Status banner */}
            <div className="content-card trip-spotlight" style={{ marginBottom: 16 }}>
              <div className="section-head" style={{ marginBottom: 12 }}>
                <div>
                  <span className="card-label">Trip Code</span>
                  <h2 style={{ fontSize: "1.4rem", margin: "4px 0 0" }}>{trip.tripCode}</h2>
                  {trip.clientName && <p className="af-sub">Client: <strong>{trip.clientName}</strong></p>}
                </div>
                <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 8 }}>
                  <StatusPill tone={trip.tone}>{statusLabel(trip.status)}</StatusPill>
                  {trip.priority && trip.priority !== "standard" && (
                    <StatusPill tone={trip.priority === "critical" ? "danger" : "warning"}>
                      {trip.priority}
                    </StatusPill>
                  )}
                </div>
              </div>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginTop: 12 }}>
                <select
                  className="af-select"
                  aria-label="Change trip status"
                  style={{ width: "auto", minWidth: 180 }}
                  value={nextStatus}
                  onChange={e => setNextStatus(e.target.value)}
                >
                  <option value="">Change Status…</option>
                  {STATUS_OPTIONS.filter(([key]) => key !== trip.status).map(([key, label]) => (
                    <option key={key} value={key}>{asLabel(label)}</option>
                  ))}
                </select>
                <button className="header-action-button" type="button" disabled={!nextStatus} onClick={() => handleStatus(nextStatus)}>
                  Change
                </button>
              </div>
              {actionError && (
                <div className="state-card error" style={{ marginTop: 12 }}>
                  <span className="state-dot error" />
                  <div><strong>Action Error</strong><p>{actionError}</p></div>
                </div>
              )}
            </div>

            {/* Route + Schedule */}
            <div className="content-grid" style={{ marginBottom: 16 }}>
              <div className="content-card">
                <div className="section-head">
                  <div>
                    <span className="card-label">Route</span>
                    <h2>Lane Details</h2>
                  </div>
                </div>
                <div className="detail-grid">
                  <DetailBlock label="From" value={trip.route?.from} />
                  <DetailBlock label="To" value={trip.route?.to} />
                  <DetailBlock label="Route Code" value={trip.route?.code} />
                  <DetailBlock label="Distance" value={trip.route?.distanceKm ? `${Math.round(trip.route.distanceKm * 0.621371)} mi` : null} />
                  <DetailBlock label="Est. travel time" value={trip.route?.etaHours ? `${trip.route.etaHours} hours` : null} />
                  <DetailBlock label="Toll Estimate" value={trip.route?.tollEstimate} />
                </div>
              </div>

              <div className="content-card">
                <div className="section-head">
                  <div>
                    <span className="card-label">Schedule</span>
                    <h2>Timing and Dock</h2>
                  </div>
                </div>
                <div className="detail-grid">
                  <DetailBlock label="Planned Departure" value={trip.schedule?.departure} />
                  <DetailBlock label="ETA at Destination" value={trip.schedule?.eta} />
                  <div className="detail-wide">
                    <DetailBlock label="Dock Window" value={trip.schedule?.dockWindow} />
                  </div>
                </div>
              </div>
            </div>

            {/* Driver + Vehicle */}
            <div className="content-grid" style={{ marginBottom: 16 }}>
              <div className="content-card">
                <div className="section-head">
                  <div>
                    <span className="card-label">Driver</span>
                    <h2>Assigned Driver</h2>
                  </div>
                </div>
                <div className="detail-grid">
                  <div className="detail-wide">
                    <DetailBlock label="Full Name" value={trip.driver?.name} />
                  </div>
                  <DetailBlock label="Employee Code" value={trip.driver?.employeeCode} />
                  <DetailBlock label="Phone" value={trip.driver?.phone} />
                </div>
              </div>

              <div className="content-card">
                <div className="section-head">
                  <div>
                    <span className="card-label">Vehicle</span>
                    <h2>Assigned Truck and Trailer</h2>
                  </div>
                </div>
                <div className="detail-grid">
                  <div className="detail-wide">
                    <DetailBlock label="Registration" value={trip.vehicle?.registration} />
                  </div>
                  <DetailBlock label="Model" value={trip.vehicle?.model} />
                  <DetailBlock label="Type" value={trip.vehicle?.type} />
                  <DetailBlock label="Fleet Code" value={trip.vehicle?.fleetCode} />
                  <div className="detail-wide">
                    <DetailBlock label="Trailer" value={trip.trailer?.registration} />
                  </div>
                  <DetailBlock label="Trailer Code" value={trip.trailer?.code} />
                  <DetailBlock label="Trailer Type" value={trip.trailer?.type} />
                  <DetailBlock label="Trailer Capacity" value={trip.trailer?.capacityTonnes ? `${trip.trailer.capacityTonnes} tonnes` : null} />
                </div>
              </div>
            </div>

            {/* Freight */}
            <div className="content-card" style={{ marginBottom: 16 }}>
              <div className="section-head">
                <div>
                  <span className="card-label">Freight & Payout</span>
                  <h2>Financial Details</h2>
                </div>
                <StatusPill tone={trip.freight?.podStatus === "verified" ? "success" : trip.freight?.podStatus === "uploaded" ? "warning" : "neutral"}>
                  POD: {asLabel(trip.freight?.podStatus || "pending")}
                </StatusPill>
              </div>
              <div className="detail-grid">
                <div className="detail-wide">
                  <DetailBlock label="Freight Amount (Payout)" value={trip.freight?.amount} />
                </div>
              </div>
            </div>

            <div className="content-card" style={{ marginBottom: 16 }}>
              <div className="section-head">
                <div>
                  <span className="card-label">Trip Sheet</span>
                  <h2>Dispatcher Notes and Printable Trip Sheet</h2>
                </div>
                <button className="header-action-button" type="button" onClick={() => window.print()}>
                  Print Trip Sheet
                </button>
              </div>
              <div className="fl-field">
                <span className="fl-field-label">Dispatcher Notes</span>
                <strong className="fl-field-value">{trip.dispatcherNotes || "—"}</strong>
              </div>
            </div>

          </>
        )}
      </div>
      <DeleteReasonModal
        open={showDeleteModal}
        title="Delete Trip"
        recordLabel={trip ? `${trip.tripCode} · ${trip.clientName || "Client"}` : ""}
        body="The trip will be hidden from dispatch lists and can be restored from the activity report."
        loading={deleting}
        onCancel={() => setShowDeleteModal(false)}
        onConfirm={handleDelete}
      />
    </AdminWorkspaceLayout>
  );
}
