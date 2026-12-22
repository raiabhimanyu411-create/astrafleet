// Base-map tiles for every map (admin web pages and the driver app), set once on the server.
// The free OpenStreetMap tile server must not be used by apps like ours, and it blocks the
// driver app with 403. Set MAP_TILE_URL to a provider with an API key, for example:
//   MAP_TILE_URL=https://api.maptiler.com/maps/streets-v2/256/{z}/{x}/{y}.png?key=YOUR_KEY
// Tile keys for these providers are browser keys: every map client sees them anyway.
const OSM_URL = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
const OSM_CREDIT = '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">OpenStreetMap</a> contributors';

const KNOWN_CREDITS = [
  [/maptiler\.com/i, '&copy; <a href="https://www.maptiler.com/copyright/" target="_blank" rel="noreferrer">MapTiler</a> ' + OSM_CREDIT],
  [/stadiamaps\.com/i, '&copy; <a href="https://stadiamaps.com/" target="_blank" rel="noreferrer">Stadia Maps</a> ' + OSM_CREDIT],
  [/thunderforest\.com/i, '&copy; <a href="https://www.thunderforest.com/" target="_blank" rel="noreferrer">Thunderforest</a> ' + OSM_CREDIT]
];

function validTileUrl(value) {
  if (!value || !/\{z\}/.test(value) || !/\{x\}/.test(value) || !/\{y\}/.test(value)) return false;
  try { return new URL(value.replace(/\{[a-z]+\}/gi, "0")).protocol === "https:"; } catch { return false; }
}

function mapTileConfig(env = process.env) {
  const custom = String(env.MAP_TILE_URL || "").trim();
  if (custom && !validTileUrl(custom)) console.warn("[Map] MAP_TILE_URL must be an https URL with {z}, {x} and {y}; using OpenStreetMap.");
  const configured = validTileUrl(custom);
  const tileUrl = configured ? custom : OSM_URL;
  const attribution = String(env.MAP_TILE_ATTRIBUTION || "").trim()
    || (configured ? (KNOWN_CREDITS.find(([test]) => test.test(tileUrl))?.[1] || OSM_CREDIT) : OSM_CREDIT);
  const maxZoom = Math.min(22, Math.max(1, Number(env.MAP_TILE_MAX_ZOOM) || 19));
  return { configured, tileUrl, attribution, maxZoom };
}

// Origins the browser must be allowed to load tile images from (Content-Security-Policy img-src).
function mapTileOrigins(config = mapTileConfig()) {
  const host = new URL(config.tileUrl.replace(/\{[a-z]+\}/gi, "0")).host;
  // "{s}" subdomain URLs (a.tile…, b.tile…) need a wildcard for the parent domain.
  const origin = /\{s\}/.test(config.tileUrl) ? `https://*.${host.split(".").slice(1).join(".")}` : `https://${host}`;
  return [...new Set([origin, "https://*.openstreetmap.org"])];
}

module.exports = { mapTileConfig, mapTileOrigins, validTileUrl };
