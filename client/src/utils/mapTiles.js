import L from "leaflet";
import api from "../api/axios";

// The base map is set on the server (GET /api/map/config), shared with the driver app:
// OpenFreeMap vector map by default, or raster tiles when MAP_TILE_URL is set.
const FALLBACK = {
  type: "vector",
  styleUrl: "https://tiles.openfreemap.org/styles/liberty",
  attribution: '<a href="https://openfreemap.org" target="_blank" rel="noreferrer">OpenFreeMap</a> &copy; <a href="https://www.openmaptiles.org/" target="_blank" rel="noreferrer">OpenMapTiles</a> Data from &copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">OpenStreetMap</a> contributors',
  maxZoom: 19
};

let configPromise = null;
function loadMapConfig() {
  configPromise ||= api.get("/api/map/config")
    .then(res => (res.data?.styleUrl || res.data?.tileUrl ? res.data : FALLBACK))
    .catch(() => { configPromise = null; return FALLBACK; });
  return configPromise;
}

// MapLibre is large, so it loads only when a page shows a vector map.
let vectorPromise = null;
function loadVectorLayer() {
  vectorPromise ||= Promise.all([
    import("maplibre-gl"),
    import("maplibre-gl/dist/maplibre-gl-worker.mjs?url"),
    import("maplibre-gl/dist/maplibre-gl.css")
  ]).then(async ([maplibre, worker]) => {
    (maplibre.setWorkerUrl || maplibre.default?.setWorkerUrl)?.(worker.default);
    const { maplibreGL } = await import("@maplibre/maplibre-gl-leaflet");
    return maplibreGL;
  }).catch(error => { vectorPromise = null; throw error; });
  return vectorPromise;
}

// The free map service has no uptime promise. When it fails, say so on the map instead of leaving a
// blank grey box: the markers on top still come from our own server and stay correct.
function showMapNotice(map) {
  if (map._afMapNotice) return;
  const notice = L.control({ position: "bottomleft" });
  notice.onAdd = () => {
    const box = L.DomUtil.create("div", "af-map-notice");
    box.setAttribute("role", "status");
    box.textContent = "Map background is not loading right now. Truck positions and job details are still correct.";
    return box;
  };
  notice.addTo(map);
  map._afMapNotice = notice;
}

// Adds the base map under a Leaflet map's markers. onError runs when the map cannot load;
// without one, a short notice is shown on the map.
export function addBaseTiles(map, onError) {
  let removed = false;
  let failed = false;
  const fail = () => {
    if (removed || failed) return;
    failed = true;
    if (onError) onError();
    else showMapNotice(map);
  };
  map.once("unload", () => { removed = true; });
  loadMapConfig().then(async config => {
    if (removed) return;
    if (map.options.maxZoom == null) map.setMaxZoom(config.maxZoom);
    if (config.type === "raster" && config.tileUrl) {
      const layer = L.tileLayer(config.tileUrl, { maxZoom: config.maxZoom, attribution: config.attribution });
      let tileLoaded = false;
      layer.on("tileload", () => { tileLoaded = true; });
      layer.on("tileerror", () => { if (!tileLoaded) fail(); });
      layer.addTo(map);
      return;
    }
    const maplibreGL = await loadVectorLayer();
    if (removed) return;
    const layer = maplibreGL({ style: config.styleUrl, attributionControl: false }).addTo(map);
    map.attributionControl?.addAttribution(config.attribution);
    // Only a map that never loads counts as failed; later errors (one missing icon or tile) do not.
    const gl = layer.getMaplibreMap?.();
    if (gl) {
      let loaded = false;
      gl.once("load", () => { loaded = true; });
      gl.on("error", () => { if (!loaded) fail(); });
      // A server that never answers raises no error: give up waiting after 20 seconds.
      setTimeout(() => { if (!loaded) fail(); }, 20000);
    }
  }).catch(fail);
}
