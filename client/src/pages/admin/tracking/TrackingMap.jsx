import { useEffect, useMemo, useRef } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { drivenLines } from "../../../utils/drivenPath";
import { addBaseTiles } from "../../../utils/mapTiles";

// Movement state → marker colour. Status colours from the shared palette; never colour alone —
// every marker carries a tooltip with the state written out.
export const MOVEMENT_META = {
  "Moving": { color: "#1A7F37", tone: "success" },
  "Stopped On Duty": { color: "#fab219", tone: "warning" },
  "Moving Without Duty": { color: "#C62828", tone: "danger" },
  "Assigned": { color: "#0F6CBD", tone: "info" },
  "Parked": { color: "#616161", tone: "neutral" },
  "Off Road": { color: "#C62828", tone: "danger" },
  "Tracking Offline": { color: "#9E9E9E", tone: "neutral" }
};

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

const STOP_DONE = ["completed", "skipped", "failed"];
const stopText = { completed: "done", arrived: "truck is here", skipped: "skipped", failed: "not delivered" };

// route: { points, legs } of the selected truck's job. follow: a person chose the truck, so show its whole trip.
export function TrackingMap({ trucks, selectedId, onSelect, route, path, follow }) {
  const elRef = useRef(null);
  const mapRef = useRef(null);
  const layerRef = useRef(null);
  const routeRef = useRef(null);
  const pathRef = useRef(null);
  const fittedRef = useRef("");
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;

  const points = useMemo(() => trucks.filter(t => t.latitude != null && t.longitude != null), [trucks]);
  const key = points.map(p => `${p.id}:${p.latitude}:${p.longitude}:${p.movementState}`).join("|");

  useEffect(() => {
    if (!elRef.current || mapRef.current) return undefined;
    const map = L.map(elRef.current, { scrollWheelZoom: true }).setView([54, -2], 6);
    addBaseTiles(map);
    mapRef.current = map;
    routeRef.current = L.layerGroup().addTo(map);
    pathRef.current = L.layerGroup().addTo(map);
    layerRef.current = L.layerGroup().addTo(map);
    return () => { map.remove(); mapRef.current = null; };
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    const layer = layerRef.current;
    if (!map || !layer) return;
    layer.clearLayers();
    points.forEach(p => {
      const meta = MOVEMENT_META[p.movementState] || MOVEMENT_META.Parked;
      const selected = p.id === selectedId;
      const marker = L.circleMarker([p.latitude, p.longitude], {
        radius: selected ? 11 : 8,
        color: selected ? "#0F6CBD" : "#ffffff",
        weight: selected ? 3 : 2,
        fillColor: meta.color,
        fillOpacity: 1
      })
        .bindTooltip(
          `<strong>${escapeHtml(p.truck)}</strong><br/>${escapeHtml(p.movementState.charAt(0) + p.movementState.slice(1).toLowerCase())} · ${escapeHtml(p.driver)}<br/><small>${escapeHtml(p.note)}</small>`,
          { direction: "top", offset: [0, -8] }
        )
        .on("click", () => onSelectRef.current?.(p.id))
        .addTo(layer);
      if (selected) marker.bringToFront();
    });
    // Fit once per set of trucks so live refreshes do not keep yanking the view while someone pans.
    const fitKey = points.map(p => p.id).join(",");
    if (fitKey !== fittedRef.current) {
      fittedRef.current = fitKey;
      if (points.length === 1) map.setView([points[0].latitude, points[0].longitude], 13);
      if (points.length > 1) map.fitBounds(L.latLngBounds(points.map(p => [p.latitude, p.longitude])), { padding: [48, 48], maxZoom: 14 });
    }
    window.setTimeout(() => map.invalidateSize(), 0);
  }, [key, points, selectedId]);

  // Pan to a truck chosen from the list.
  useEffect(() => {
    const map = mapRef.current;
    const target = points.find(p => p.id === selectedId);
    if (map && target) map.panTo([target.latitude, target.longitude], { animate: true });
  }, [selectedId]); // eslint-disable-line react-hooks/exhaustive-deps

  // The stops of its job: done ones grey, the rest in the order they come.
  useEffect(() => {
    const map = mapRef.current, layer = routeRef.current;
    if (!map || !layer) return;
    layer.clearLayers();
    const stops = (route?.points || []).filter(point => point.resolved);
    if (!stops.length) return;
    (route.legs || []).forEach(leg => {
      if (!leg.coordinates.length) return;
      const done = STOP_DONE.includes(route.points[leg.to].status);
      L.polyline(leg.coordinates.map(([lng, lat]) => [lat, lng]), {
        color: done ? "#9E9E9E" : "#0F6CBD", weight: 4, opacity: 0.7, dashArray: leg.source === "road" ? null : "6 8", interactive: false
      }).addTo(layer);
    });
    // The yard can be first and last: one pin then carries both marks.
    const places = new Map();
    stops.forEach(point => {
      const at = `${point.latitude},${point.longitude}`;
      places.set(at, [...(places.get(at) || []), point]);
    });
    places.forEach(points => {
      const mark = points.map(point => (point.kind === "pickup" ? "C" : point.kind === "return" ? "R" : point.index)).join(" · ");
      const done = points.every(point => STOP_DONE.includes(point.status));
      L.marker([points[0].latitude, points[0].longitude], {
        icon: L.divIcon({ className: `tk-stop-pin${done ? " done" : ""}`, html: `<span>${escapeHtml(mark)}</span>`, iconSize: null }), zIndexOffset: -500
      })
        .bindTooltip(points.map(point => `<strong>${escapeHtml(point.label)}</strong>${stopText[point.status] ? ` · ${stopText[point.status]}` : ""}<br/>${escapeHtml(point.address)}`).join("<br/>"), { direction: "top", offset: [0, -14] })
        .addTo(layer);
    });
  }, [route]);

  // The road it has driven on this job so far.
  useEffect(() => {
    if (!pathRef.current) return;
    pathRef.current.clearLayers();
    drivenLines(path).forEach(line => line.addTo(pathRef.current));
  }, [path]);

  // Once per chosen truck, so live refreshes do not keep moving the map.
  const routeOf = route?.points?.length ? route.truckId : null;
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !follow || !routeOf || routeOf !== selectedId) return;
    const truck = points.find(p => p.id === selectedId);
    const all = [...route.points.filter(p => p.resolved), ...(truck ? [truck] : [])].map(p => [p.latitude, p.longitude]);
    if (all.length > 1) map.fitBounds(L.latLngBounds(all), { padding: [48, 48], maxZoom: 14 });
  }, [routeOf, selectedId, follow]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="tk-map-wrap">
      <div className="tk-map" ref={elRef} aria-label="Live fleet map" />
      {points.length === 0 && (
        <p className="tk-map-empty">No truck has sent a GPS position yet. Positions appear once a driver allows location in the driver app.</p>
      )}
    </div>
  );
}
