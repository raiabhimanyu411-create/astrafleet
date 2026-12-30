import { asLabel } from "../../../utils/titleCase";
import { useCallback, useEffect, useRef, useState } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { useNavigate, useParams } from "react-router-dom";
import { getTrackingVehicleById, updateTrackingVehicle } from "../../../api/adminApi";
import { getRealtimeSocket } from "../../../api/realtime";
import { StatusPill } from "../../../components/StatusPill";
import { AdminWorkspaceLayout } from "../AdminWorkspaceLayout";
import { addBaseTiles } from "../../../utils/mapTiles";
import { apiErrorMessage } from "../../../utils/apiError";

function DetailBlock({ label, value }) {
  return (
    <div>
      <span>{asLabel(label)}</span>
      <strong>{value || "—"}</strong>
    </div>
  );
}

// One truck's last GPS position on the shared base map.
function VehiclePositionMap({ latitude, longitude, label }) {
  const elRef = useRef(null);
  const mapRef = useRef(null);
  const markerRef = useRef(null);
  const placedRef = useRef(false);

  useEffect(() => {
    const map = L.map(elRef.current, { scrollWheelZoom: false });
    addBaseTiles(map);
    mapRef.current = map;
    return () => { map.remove(); mapRef.current = null; markerRef.current = null; placedRef.current = false; };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const point = [Number(latitude), Number(longitude)];
    markerRef.current?.remove();
    markerRef.current = L.circleMarker(point, { radius: 9, color: "#ffffff", weight: 2, fillColor: "#0F6CBD", fillOpacity: 1 })
      .bindTooltip(label || "Vehicle")
      .addTo(map);
    if (placedRef.current) map.panTo(point);   // keep the zoom somebody chose
    else map.setView(point, 15);
    placedRef.current = true;
  }, [latitude, longitude, label]);

  return <div ref={elRef} className="tracking-map-canvas" role="img" aria-label={`Map showing ${label || "the vehicle"}`} />;
}

function openVehicleMapUrl(vehicle) {
  if (vehicle?.latitude == null || vehicle?.longitude == null) return "#";
  return `https://www.google.com/maps/search/?api=1&query=${vehicle.latitude},${vehicle.longitude}`;
}

const REFRESH_MS = 30000;
const MPH_PER_KPH = 0.621371;

function ageText(minutes) {
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} h ago`;
  return `${Math.floor(minutes / 1440)} days ago`;
}

export function TrackingVehicleDetailPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [vehicle, setVehicle] = useState(null);
  const [edits, setEdits] = useState({});   // only what was typed here; everything else follows the live data
  const fields = { ...(vehicle?.form || {}), speed_mph: Math.round(Number(vehicle?.form?.speed_kph || 0) * MPH_PER_KPH), ...edits };
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [submitError, setSubmitError] = useState("");

  const load = useCallback(() => getTrackingVehicleById(id)
    .then(r => { setVehicle(r.data); setError(""); })
    .catch(() => setError("Tracking details could not be loaded. Trying again shortly."))
    .finally(() => setLoading(false)), [id]);

  useEffect(() => {
    setLoading(true);
    setVehicle(null);
    setEdits({});
    load();
    const timer = window.setInterval(load, REFRESH_MS);
    const socket = getRealtimeSocket();
    const onLocation = event => { if (Number(event?.vehicleId) === Number(id)) load(); };
    const join = () => socket.emit("admin-tracking:join");
    socket.connect();
    join();
    socket.on("connect", join);
    socket.on("driver-location:updated", onLocation);
    return () => {
      window.clearInterval(timer);
      socket.off("connect", join);
      socket.off("driver-location:updated", onLocation);
      socket.emit("admin-tracking:leave");
    };
  }, [id, load]);

  function set(key, value) {
    setEdits(prev => ({ ...prev, [key]: value }));
  }

  async function handleSubmit(e) {
    e.preventDefault();
    setSubmitError("");
    setSaving(true);
    // Only what was typed is sent, so a newer position from the driver's phone is never put back.
    const { speed_mph: speedMph, ...changes } = edits;
    if (speedMph !== undefined) changes.speed_kph = Math.round(Number(speedMph) / MPH_PER_KPH * 10) / 10;
    const moved = "gps_latitude" in changes || "gps_longitude" in changes;
    if (moved) Object.assign(changes, { gps_latitude: fields.gps_latitude, gps_longitude: fields.gps_longitude, mark_ping_now: true });
    try {
      await updateTrackingVehicle(id, changes);
      await load();
      setEdits({});
    } catch (err) {
      setSubmitError(apiErrorMessage(err, "Tracking update could not be saved."));
    } finally {
      setSaving(false);
    }
  }


  return (
    <AdminWorkspaceLayout
      badge="GPS / Live Tracking"
      title={vehicle?.registrationNumber || "Vehicle Tracking"}
      description={vehicle ? `${vehicle.currentLocation || "Location unknown"} · ${vehicle.statusLabel}` : "Update location, speed, status, and GPS ping data."}
      highlights={[]}
    >
      <div className="af-page">
        <div className="af-back-row">
          <button className="af-back-btn" type="button" onClick={() => navigate("/admin/tracking")}>
            ← Back to Tracking
          </button>
        </div>

        {loading && (
          <div className="state-card">
            <span className="state-dot loading" />
            <div><strong>Loading...</strong><p>Loading Vehicle Tracking</p></div>
          </div>
        )}

        {error && (
          <div className="state-card error">
            <span className="state-dot error" />
            <div><strong>Load Error</strong><p>{error}</p></div>
          </div>
        )}

        {vehicle && (
          <>
            <div className="content-card" style={{ marginBottom: 16 }}>
              <div className="section-head">
                <div>
                  <span className="card-label">Tracking Status</span>
                  <h2 style={{ margin: "4px 0 0", fontSize: "1.35rem" }}>{vehicle.registrationNumber}</h2>
                </div>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", justifyContent: "flex-end" }}>
                  <StatusPill tone={vehicle.tone}>{vehicle.statusLabel}</StatusPill>
                  <StatusPill tone={vehicle.stale ? "warning" : "success"}>
                    {vehicle.stale ? "Location Out of Date" : "Location Up to Date"}
                  </StatusPill>
                </div>
              </div>

              <p className="af-sub" style={{ marginTop: 12 }}>
                Status follows jobs and Maintenance. To change it by hand, use <strong>Update Location by Hand</strong> below.
              </p>
            </div>

            <div className="content-grid" style={{ marginBottom: 16 }}>
              <article className="content-card">
                <div className="section-head">
                  <div>
                    <span className="card-label">Vehicle</span>
                    <h2>Live Position</h2>
                  </div>
                </div>
                <div className="detail-grid">
                  <DetailBlock label="Fleet Code" value={vehicle.fleetCode} />
                  <DetailBlock label="Model" value={vehicle.modelName} />
                  <DetailBlock label="Type" value={vehicle.truckType} />
                  <DetailBlock label="Speed" value={vehicle.speed} />
                  <DetailBlock label="GPS Accuracy" value={vehicle.accuracyLabel} />
                  <div className="detail-wide"><DetailBlock label="Current Location" value={vehicle.currentLocation || "Location Unknown"} /></div>
                  <div className="detail-wide"><DetailBlock label="Last Ping" value={vehicle.lastPingMinutes != null ? `${ageText(vehicle.lastPingMinutes)} · ${vehicle.lastPingAt}` : "No ping data"} /></div>
                </div>
              </article>

              <article className="content-card">
                <div className="section-head">
                  <div>
                    <span className="card-label">Assignment</span>
                    <h2>Trip and Driver</h2>
                  </div>
                </div>
                <div className="detail-grid">
                  <DetailBlock label="Driver" value={vehicle.driver?.name} />
                  <DetailBlock label="Phone" value={vehicle.driver?.phone} />
                  <DetailBlock label="Trip" value={vehicle.trip?.code} />
                  <DetailBlock label="Trip Status" value={vehicle.trip?.status} />
                  <div className="detail-wide"><DetailBlock label="Lane" value={vehicle.trip?.lane} /></div>
                  <DetailBlock label="Departure" value={vehicle.trip?.departure} />
                  <DetailBlock label="ETA" value={vehicle.trip && `${vehicle.trip.eta}${vehicle.trip.etaLabel ? ` at ${vehicle.trip.etaLabel}` : ""}${vehicle.trip.etaBasis === "gps" ? ` (by GPS${vehicle.trip.etaMiles != null ? `, ${vehicle.trip.etaMiles} mi to go` : ""}${vehicle.trip.etaLate ? ", late" : ""})` : vehicle.trip.etaBasis === "driver" ? ` (driver's own time${vehicle.trip.etaLate ? ", late" : ""})` : ""}`} />
                </div>
              </article>
            </div>

            <div className="content-card tracking-map-card" style={{ marginBottom: 16 }}>
              <div className="section-head">
                <div>
                  <span className="card-label">Driver GPS Map</span>
                  <h2>{vehicle.driver?.name ? `${vehicle.driver.name} Live Position` : "Vehicle Live Position"}</h2>
                </div>
                <StatusPill tone={vehicle.stale ? "warning" : vehicle.latitude != null ? "success" : "neutral"}>
                  {vehicle.latitude != null ? (vehicle.stale ? "Location Out of Date" : "Live Location") : "No GPS Marker"}
                </StatusPill>
              </div>

              {vehicle.latitude != null && vehicle.longitude != null ? (
                <>
                  <div className="tracking-map-shell">
                    <VehiclePositionMap latitude={vehicle.latitude} longitude={vehicle.longitude} label={vehicle.registrationNumber} />
                    <div className="tracking-map-overlay">
                      <strong>{vehicle.registrationNumber}</strong>
                      <span>{vehicle.currentLocation || "Location Unknown"}</span>
                      <span>{vehicle.speed !== "—" && `${vehicle.speed} · `}{vehicle.accuracyLabel} · {vehicle.lastPingMinutes != null ? ageText(vehicle.lastPingMinutes) : "No GPS Yet"}</span>
                    </div>
                  </div>
                  <div className="tracking-map-actions">
                    <a className="af-submit-btn driver-nav-link" href={openVehicleMapUrl(vehicle)} rel="noreferrer" target="_blank">
                      Open in Google Maps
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
                  <span className="card-label">Manual GPS Update</span>
                  <h2>Update Location by Hand</h2>
                </div>
                <StatusPill tone="neutral">Changes Only What You Type</StatusPill>
              </div>

              <form className="af-form" onSubmit={handleSubmit}>
                <div className="af-grid-3">
                  <label className="af-field">
                    <span className="af-label">Current Location</span>
                    <input className="af-input" value={fields.current_location || ""} onChange={e => set("current_location", e.target.value)} placeholder="E.g. M6 Northbound, Stoke-on-Trent" />
                  </label>
                  <label className="af-field">
                    <span className="af-label">Speed (mph)</span>
                    <input className="af-input" type="number" min="0" max="120" step="1" value={fields.speed_mph} onChange={e => set("speed_mph", e.target.value)} />
                  </label>
                  <label className="af-field">
                    <span className="af-label">Vehicle Status</span>
                    <select className="af-select" value={fields.status} onChange={e => set("status", e.target.value)}>
                      <option value="available">Available</option>
                      <option value="planned">Planned</option>
                      <option value="in_transit">In Transit</option>
                      <option value="maintenance">Maintenance</option>
                      <option value="stopped">Stopped</option>
                    </select>
                  </label>
                  <label className="af-field">
                    <span className="af-label">Latitude</span>
                    <input className="af-input" type="number" step="any" value={fields.gps_latitude} onChange={e => set("gps_latitude", e.target.value)} placeholder="E.g. 51.507351" />
                  </label>
                  <label className="af-field">
                    <span className="af-label">Longitude</span>
                    <input className="af-input" type="number" step="any" value={fields.gps_longitude} onChange={e => set("gps_longitude", e.target.value)} placeholder="E.g. -0.127758" />
                  </label>
                  <label className="af-field">
                    <span className="af-label">GPS Accuracy (M)</span>
                    <input className="af-input" type="number" min="0" step="any" value={fields.gps_accuracy_m} onChange={e => set("gps_accuracy_m", e.target.value)} placeholder="E.g. 15" />
                  </label>
                </div>

                {submitError && (
                  <div className="state-card error">
                    <span className="state-dot error" />
                    <div><strong>Update Error</strong><p>{submitError}</p></div>
                  </div>
                )}

                <div className="af-actions">
                  <button className="af-submit-btn" type="submit" disabled={saving || !Object.keys(edits).length}>
                    {saving ? "Saving..." : "Save"}
                  </button>
                  {vehicle.trip?.id && (
                    <button className="header-action-button" type="button" onClick={() => navigate(`/admin/trips/${vehicle.trip.id}`)}>
                      Open Trip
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
