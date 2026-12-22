import { useEffect, useRef, useState } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { useNavigate, useParams } from "react-router-dom";
import { getTrackingVehicleById, updateTrackingVehicle } from "../../../api/adminApi";
import { StatusPill } from "../../../components/StatusPill";
import { AdminWorkspaceLayout } from "../AdminWorkspaceLayout";
import { addBaseTiles } from "../../../utils/mapTiles";
import { apiErrorMessage } from "../../../utils/apiError";

function DetailBlock({ label, value }) {
  return (
    <div>
      <span>{label}</span>
      <strong>{value || "—"}</strong>
    </div>
  );
}

// One truck's last GPS position on the shared base map.
function VehiclePositionMap({ latitude, longitude, label }) {
  const elRef = useRef(null);
  const mapRef = useRef(null);
  const markerRef = useRef(null);

  useEffect(() => {
    const map = L.map(elRef.current, { scrollWheelZoom: false });
    addBaseTiles(map);
    mapRef.current = map;
    return () => { map.remove(); mapRef.current = null; markerRef.current = null; };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const point = [Number(latitude), Number(longitude)];
    markerRef.current?.remove();
    markerRef.current = L.circleMarker(point, { radius: 9, color: "#ffffff", weight: 2, fillColor: "#0F6CBD", fillOpacity: 1 })
      .bindTooltip(label || "Vehicle")
      .addTo(map);
    map.setView(point, 15);
  }, [latitude, longitude, label]);

  return <div ref={elRef} className="tracking-map-canvas" role="img" aria-label={`Map showing ${label || "the vehicle"}`} />;
}

function openVehicleMapUrl(vehicle) {
  if (vehicle?.latitude == null || vehicle?.longitude == null) return "#";
  return `https://www.google.com/maps/search/?api=1&query=${vehicle.latitude},${vehicle.longitude}`;
}

export function TrackingVehicleDetailPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [vehicle, setVehicle] = useState(null);
  const [fields, setFields] = useState({
    current_location: "",
    speed_kph: 0,
    status: "available",
    gps_latitude: "",
    gps_longitude: "",
    gps_accuracy_m: ""
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [submitError, setSubmitError] = useState("");

  function load() {
    setLoading(true);
    getTrackingVehicleById(id)
      .then(r => {
        setVehicle(r.data);
        setFields(r.data.form);
      })
      .catch(() => setError("Tracking details could not be loaded."))
      .finally(() => setLoading(false));
  }

  useEffect(() => {
    load();
  }, [id]);

  function set(key, value) {
    setFields(prev => ({ ...prev, [key]: value }));
  }

  async function handleSubmit(e) {
    e.preventDefault();
    setSubmitError("");
    setSaving(true);
    // Only a changed position counts as a new ping; a status or speed edit must not make the truck look live.
    const original = vehicle?.form || {};
    const positionChanged = ["current_location", "gps_latitude", "gps_longitude"]
      .some(key => String(fields[key] ?? "") !== String(original[key] ?? ""));
    try {
      await updateTrackingVehicle(id, {
        current_location: fields.current_location,
        speed_kph: Number(fields.speed_kph),
        status: fields.status,
        gps_latitude: fields.gps_latitude,
        gps_longitude: fields.gps_longitude,
        gps_accuracy_m: fields.gps_accuracy_m,
        mark_ping_now: positionChanged
      });
      load();
    } catch (err) {
      setSubmitError(apiErrorMessage(err, "Tracking update could not be saved."));
    } finally {
      setSaving(false);
    }
  }


  return (
    <AdminWorkspaceLayout
      badge="GPS / live tracking"
      title={vehicle?.registrationNumber || "Vehicle tracking"}
      description={vehicle ? `${vehicle.currentLocation || "Location unknown"} · ${vehicle.statusLabel}` : "Update location, speed, status, and GPS ping data."}
      highlights={[]}
    >
      <div className="af-page">
        <div className="af-back-row">
          <button className="af-back-btn" type="button" onClick={() => navigate("/admin/tracking")}>
            ← Back to tracking
          </button>
        </div>

        {loading && (
          <div className="state-card">
            <span className="state-dot loading" />
            <div><strong>Loading...</strong><p>Loading vehicle tracking</p></div>
          </div>
        )}

        {error && (
          <div className="state-card error">
            <span className="state-dot error" />
            <div><strong>Load error</strong><p>{error}</p></div>
          </div>
        )}

        {vehicle && (
          <>
            <div className="content-card" style={{ marginBottom: 16 }}>
              <div className="section-head">
                <div>
                  <span className="card-label">Tracking status</span>
                  <h2 style={{ margin: "4px 0 0", fontSize: "1.35rem" }}>{vehicle.registrationNumber}</h2>
                </div>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", justifyContent: "flex-end" }}>
                  <StatusPill tone={vehicle.tone}>{vehicle.statusLabel}</StatusPill>
                  <StatusPill tone={vehicle.stale ? "warning" : "success"}>
                    {vehicle.stale ? "Location out of date" : "Location up to date"}
                  </StatusPill>
                </div>
              </div>

              <p className="af-sub" style={{ marginTop: 12 }}>
                Status follows jobs and Maintenance. To change it by hand, use <strong>Update location by hand</strong> below.
              </p>
            </div>

            <div className="content-grid" style={{ marginBottom: 16 }}>
              <article className="content-card">
                <div className="section-head">
                  <div>
                    <span className="card-label">Vehicle</span>
                    <h2>Live position</h2>
                  </div>
                </div>
                <div className="detail-grid">
                  <DetailBlock label="Fleet code" value={vehicle.fleetCode} />
                  <DetailBlock label="Model" value={vehicle.modelName} />
                  <DetailBlock label="Type" value={vehicle.truckType} />
                  <DetailBlock label="Speed" value={`${vehicle.speedKph || 0} km/h`} />
                  <DetailBlock label="GPS Accuracy" value={vehicle.accuracyLabel} />
                  <div className="detail-wide"><DetailBlock label="Current location" value={vehicle.currentLocation || "Location unknown"} /></div>
                  <div className="detail-wide"><DetailBlock label="Last ping" value={vehicle.lastPingMinutes != null ? `${vehicle.lastPingMinutes} min ago · ${vehicle.lastPingAt}` : "No ping data"} /></div>
                </div>
              </article>

              <article className="content-card">
                <div className="section-head">
                  <div>
                    <span className="card-label">Assignment</span>
                    <h2>Trip and driver</h2>
                  </div>
                </div>
                <div className="detail-grid">
                  <DetailBlock label="Driver" value={vehicle.driver?.name} />
                  <DetailBlock label="Phone" value={vehicle.driver?.phone} />
                  <DetailBlock label="Trip" value={vehicle.trip?.code} />
                  <DetailBlock label="Trip status" value={vehicle.trip?.status} />
                  <div className="detail-wide"><DetailBlock label="Lane" value={vehicle.trip?.lane} /></div>
                  <DetailBlock label="Departure" value={vehicle.trip?.departure} />
                  <DetailBlock label="ETA" value={vehicle.trip?.eta} />
                </div>
              </article>
            </div>

            <div className="content-card tracking-map-card" style={{ marginBottom: 16 }}>
              <div className="section-head">
                <div>
                  <span className="card-label">Driver GPS map</span>
                  <h2>{vehicle.driver?.name ? `${vehicle.driver.name} live position` : "Vehicle live position"}</h2>
                </div>
                <StatusPill tone={vehicle.stale ? "warning" : vehicle.latitude != null ? "success" : "neutral"}>
                  {vehicle.latitude != null ? (vehicle.stale ? "Location out of date" : "Live location") : "No GPS marker"}
                </StatusPill>
              </div>

              {vehicle.latitude != null && vehicle.longitude != null ? (
                <>
                  <div className="tracking-map-shell">
                    <VehiclePositionMap latitude={vehicle.latitude} longitude={vehicle.longitude} label={vehicle.registrationNumber} />
                    <div className="tracking-map-overlay">
                      <strong>{vehicle.registrationNumber}</strong>
                      <span>{vehicle.currentLocation || "Location unknown"}</span>
                      <span>{vehicle.speedKph || 0} km/h · {vehicle.accuracyLabel} · {vehicle.lastPingMinutes != null ? `${vehicle.lastPingMinutes} min ago` : "No ping age"}</span>
                    </div>
                  </div>
                  <div className="tracking-map-actions">
                    <a className="af-submit-btn driver-nav-link" href={openVehicleMapUrl(vehicle)} rel="noreferrer" target="_blank">
                      Open in Google maps
                    </a>
                  </div>
                </>
              ) : (
                <p className="driver-empty">No GPS ping received from the driver yet. Once location access is granted in the driver panel, the exact marker will appear here.</p>
              )}
            </div>

            <div className="content-card">
              <div className="section-head">
                <div>
                  <span className="card-label">Manual GPS update</span>
                  <h2>Update location by hand</h2>
                </div>
                <StatusPill tone="neutral">Saves as the latest location</StatusPill>
              </div>

              <form className="af-form" onSubmit={handleSubmit}>
                <div className="af-grid-3">
                  <label className="af-field">
                    <span className="af-label">Current location</span>
                    <input className="af-input" value={fields.current_location || ""} onChange={e => set("current_location", e.target.value)} placeholder="e.g. M6 Northbound, Stoke-on-Trent" />
                  </label>
                  <label className="af-field">
                    <span className="af-label">Speed (km/h)</span>
                    <input className="af-input" type="number" min="0" step="0.1" value={fields.speed_kph} onChange={e => set("speed_kph", e.target.value)} />
                  </label>
                  <label className="af-field">
                    <span className="af-label">Vehicle status</span>
                    <select className="af-select" value={fields.status} onChange={e => set("status", e.target.value)}>
                      <option value="available">Available</option>
                      <option value="planned">Planned</option>
                      <option value="in_transit">In transit</option>
                      <option value="maintenance">Maintenance</option>
                      <option value="stopped">Stopped</option>
                    </select>
                  </label>
                  <label className="af-field">
                    <span className="af-label">Latitude</span>
                    <input className="af-input" type="number" step="0.000001" value={fields.gps_latitude} onChange={e => set("gps_latitude", e.target.value)} placeholder="e.g. 51.507351" />
                  </label>
                  <label className="af-field">
                    <span className="af-label">Longitude</span>
                    <input className="af-input" type="number" step="0.000001" value={fields.gps_longitude} onChange={e => set("gps_longitude", e.target.value)} placeholder="e.g. -0.127758" />
                  </label>
                  <label className="af-field">
                    <span className="af-label">GPS Accuracy (M)</span>
                    <input className="af-input" type="number" min="0" step="1" value={fields.gps_accuracy_m} onChange={e => set("gps_accuracy_m", e.target.value)} placeholder="e.g. 15" />
                  </label>
                </div>

                {submitError && (
                  <div className="state-card error">
                    <span className="state-dot error" />
                    <div><strong>Update error</strong><p>{submitError}</p></div>
                  </div>
                )}

                <div className="af-actions">
                  <button className="af-submit-btn" type="submit" disabled={saving}>
                    {saving ? "Saving..." : "Save GPS ping →"}
                  </button>
                  {vehicle.trip?.id && (
                    <button className="header-action-button" type="button" onClick={() => navigate(`/admin/trips/${vehicle.trip.id}`)}>
                      Open trip
                    </button>
                  )}
                </div>
              </form>
            </div>
          </>
        )}
      </div>
    </AdminWorkspaceLayout>
  );
}
