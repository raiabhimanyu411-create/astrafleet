// Base map for every map (admin web pages and the driver app), set once on the server.
// Default: OpenFreeMap vector map. Free, no API key, no usage limit, commercial use allowed,
// attribution required (openfreemap.org). The free OpenStreetMap tile server is not used: it blocks apps
// like ours with 403.
// Optional overrides:
//   MAP_STYLE_URL  another MapLibre style JSON URL (vector map)
//   MAP_TILE_URL   a raster tile URL with {z}/{x}/{y} instead, e.g. a paid provider with a key
const OPENFREEMAP_STYLE = "https://tiles.openfreemap.org/styles/liberty";
const OSM_CREDIT = '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">OpenStreetMap</a> contributors';
const OPENFREEMAP_CREDIT = '<a href="https://openfreemap.org" target="_blank" rel="noreferrer">OpenFreeMap</a> &copy; <a href="https://www.openmaptiles.org/" target="_blank" rel="noreferrer">OpenMapTiles</a> Data from ' + OSM_CREDIT;

const KNOWN_CREDITS = [
  [/openfreemap\.org/i, OPENFREEMAP_CREDIT],
  [/maptiler\.com/i, '&copy; <a href="https://www.maptiler.com/copyright/" target="_blank" rel="noreferrer">MapTiler</a> ' + OSM_CREDIT],
  [/stadiamaps\.com/i, '&copy; <a href="https://stadiamaps.com/" target="_blank" rel="noreferrer">Stadia Maps</a> ' + OSM_CREDIT],
  [/thunderforest\.com/i, '&copy; <a href="https://www.thunderforest.com/" target="_blank" rel="noreferrer">Thunderforest</a> ' + OSM_CREDIT]
];

const fill = value => value.replace(/\{[a-z]+\}/gi, "0");
function httpsUrl(value) {
  try { return new URL(fill(value)).protocol === "https:"; } catch { return false; }
}
function validTileUrl(value) {
  return Boolean(value) && /\{z\}/.test(value) && /\{x\}/.test(value) && /\{y\}/.test(value) && httpsUrl(value);
}

function mapTileConfig(env = process.env) {
  const tileUrl = String(env.MAP_TILE_URL || "").trim();
  const styleUrl = String(env.MAP_STYLE_URL || "").trim();
  if (tileUrl && !validTileUrl(tileUrl)) console.warn("[Map] MAP_TILE_URL must be an https URL with {z}, {x} and {y}; ignored.");
  if (styleUrl && !httpsUrl(styleUrl)) console.warn("[Map] MAP_STYLE_URL must be an https URL; ignored.");
  const maxZoom = Math.min(22, Math.max(1, Number(env.MAP_TILE_MAX_ZOOM) || 19));
  const creditFor = url => String(env.MAP_TILE_ATTRIBUTION || "").trim() || KNOWN_CREDITS.find(([test]) => test.test(url))?.[1] || OSM_CREDIT;

  if (validTileUrl(tileUrl)) return { type: "raster", tileUrl, styleUrl: null, attribution: creditFor(tileUrl), maxZoom };
  const style = httpsUrl(styleUrl) ? styleUrl : OPENFREEMAP_STYLE;
  return { type: "vector", tileUrl: null, styleUrl: style, attribution: creditFor(style), maxZoom };
}

// Origins the browser loads map data from: raster tiles are images; a vector map fetches its style,
// tiles, fonts and icons (connect-src) and draws icons as images (img-src).
function mapTileOrigins(config = mapTileConfig()) {
  const url = config.type === "raster" ? config.tileUrl : config.styleUrl;
  const host = new URL(fill(url)).host;
  // "{s}" subdomain URLs (a.tile…, b.tile…) need a wildcard for the parent domain.
  return [/\{s\}/.test(url) ? `https://*.${host.split(".").slice(1).join(".")}` : `https://${host}`];
}

module.exports = { mapTileConfig, mapTileOrigins, validTileUrl };
