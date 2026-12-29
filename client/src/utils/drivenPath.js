import L from "leaflet";

export const DRIVEN_COLOR = "#1A7F37";
// The road a truck has already driven, by its own GPS. Dashed where the GPS was away for a while.
export function drivenLines(path) {
  return (path || []).map(part => L.polyline(part.coordinates.map(([lng, lat]) => [lat, lng]), {
    color: DRIVEN_COLOR, weight: 5, opacity: 0.9, dashArray: part.gap ? "3 9" : null, interactive: false
  }));
}
