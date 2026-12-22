import L from "leaflet";
import api from "../api/axios";

// The tile provider (and its key) is set on the server in MAP_TILE_URL, shared with the driver app.
const FALLBACK = {
  tileUrl: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">OpenStreetMap</a> contributors',
  maxZoom: 19
};

let configPromise = null;
function loadTileConfig() {
  configPromise ||= api.get("/api/map/config")
    .then(res => (res.data?.tileUrl ? res.data : FALLBACK))
    .catch(() => { configPromise = null; return FALLBACK; });
  return configPromise;
}

// Adds the base map to a Leaflet map once the tile settings are known. onError runs when tiles fail.
export function addBaseTiles(map, onError) {
  let removed = false;
  map.once("unload", () => { removed = true; });
  loadTileConfig().then(({ tileUrl, attribution, maxZoom }) => {
    if (removed) return;
    const layer = L.tileLayer(tileUrl, { maxZoom, attribution });
    if (onError) layer.on("tileerror", onError);
    layer.addTo(map);
  });
}
