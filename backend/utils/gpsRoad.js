// What a truck's GPS position means: the place it is near, the road and time left to its next stop, and the road it has
// driven on a job. Place and road come from the same free services as the job form; they only ever get a point on the
// map, never which truck, driver or client it is. When they do not answer, everything falls back to the plan.
const db = require("../db/connection");
const { addWallMinutes, dateTimeKey, ukNowDateTimeKey, wallMinutesBetween } = require("./jobDateTimes");
const { LATE_GRACE_MINS } = require("./jobPunctuality");
const { coordinatesForPostcodes, extractUkPostcode } = require("./postcodeGeo");

const RETRY_MS = 60000, LEG_FRESH_MS = 5 * 60000, KEEP = 1000;
const PATH_STEP_M = 200, PATH_MAX_ACCURACY_M = 500, PATH_KEEP_DAYS = 90;
const servicesOff = () => process.env.POSTCODE_GEOCODING_ENABLED === "false";

function metresBetween(a, b) {
  const rad = degrees => degrees * Math.PI / 180;
  const h = Math.sin(rad(b.latitude - a.latitude) / 2) ** 2 + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(rad(b.longitude - a.longitude) / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(h)));
}
const position = (latitude, longitude) => (latitude == null || longitude == null || !Number.isFinite(Number(latitude)) || !Number.isFinite(Number(longitude)) ? null : { latitude: Number(latitude), longitude: Number(longitude) });

// One request at a time, so a big fleet does not flood a free service. The same question is asked once, and not
// again for a minute when it failed.
const answers = new Map();
let line = Promise.resolve();
function ask(key, freshMs, url) {
  const known = answers.get(key);
  if (known && (known.pending || Date.now() - known.at < (known.value ? freshMs : RETRY_MS))) return known.pending || Promise.resolve(known.value);
  if (servicesOff()) return Promise.resolve(null);
  if (answers.size >= KEEP) answers.delete(answers.keys().next().value);
  const entry = { at: Date.now(), value: known?.value || null };
  entry.pending = line = line.then(async () => {
    const stop = new AbortController(), timer = setTimeout(() => stop.abort(), 6000);
    try {
      const response = await fetch(url, { signal: stop.signal });
      entry.value = response.ok ? await response.json() : null;
    } catch { entry.value = null; } finally { clearTimeout(timer); }
    entry.at = Date.now();
    entry.pending = null;
    return entry.value;
  });
  answers.set(key, entry);
  return entry.pending;
}
const within = (promise, ms) => { let timer; return Promise.race([promise, new Promise(resolve => { timer = setTimeout(resolve, ms, null); })]).finally(() => clearTimeout(timer)); };

const GPS_LABEL = /^GPS -?\d/;
const gpsLabel = (here, accuracy) => `GPS ${here.latitude.toFixed(5)}, ${here.longitude.toFixed(5)}${accuracy != null && Number.isFinite(Number(accuracy)) ? ` · ±${Math.round(accuracy)}m` : ""}`;

// "Near Trafford, M17 1PG"; null when nothing is known there (abroad, on a ferry, no answer).
async function placeNear(here) {
  const latitude = here.latitude.toFixed(2), longitude = here.longitude.toFixed(2);
  const data = await ask(`place ${latitude},${longitude}`, 30 * 24 * 60 * 60000, `https://api.postcodes.io/postcodes?lon=${longitude}&lat=${latitude}&limit=1&widesearch=true`);
  const found = data?.result?.[0];
  if (!found?.postcode) return null;
  const area = [found.admin_district, found.region, found.country].find(Boolean);
  return `Near ${[area, found.postcode].filter(Boolean).join(", ")}`.slice(0, 160);
}

// Puts the place name where the bare coordinates are, on every page that shows the truck. A newer position or a place
// typed by the office in the meantime is left alone.
async function nameTruckPlace(vehicle) {
  const here = position(vehicle.gps_latitude, vehicle.gps_longitude);
  if (!here || !GPS_LABEL.test(vehicle.current_location || "")) return null;
  const place = await placeNear(here).catch(() => null);
  if (place) await db.query("UPDATE vehicles SET current_location=? WHERE id=? AND current_location=?", [place, vehicle.id, vehicle.current_location]);
  return place;
}

// Miles by road and minutes for a truck from here to an address, or null.
async function roadLeft(here, address) {
  const postcode = extractUkPostcode(address);
  if (!postcode || servicesOff()) return null;
  const to = (await coordinatesForPostcodes([postcode])).get(postcode);
  if (!to) return null;
  const straight = metresBetween(here, to);
  if (straight < 300) return { miles: 0, mins: 0 };
  // Asked from a point about a mile around the truck; the last bit is taken from how much nearer it is now.
  const from = { latitude: Number((Math.round(here.latitude / 0.02) * 0.02).toFixed(2)), longitude: Number((Math.round(here.longitude / 0.03) * 0.03).toFixed(2)) };
  const base = straight > 8000 ? from : { latitude: Number(here.latitude.toFixed(3)), longitude: Number(here.longitude.toFixed(3)) };
  const data = await ask(`road ${base.latitude},${base.longitude} ${postcode}`, LEG_FRESH_MS,
    `https://router.project-osrm.org/route/v1/driving/${base.longitude},${base.latitude};${to.longitude},${to.latitude}?overview=false&alternatives=false&steps=false`);
  const route = data?.routes?.[0];
  if (!Number.isFinite(route?.distance) || !Number.isFinite(route?.duration)) return null;
  const share = Math.min(1.25, straight / Math.max(1, metresBetween(base, to)));
  const mins = require("../controllers/jobController").truckDriveMins(route.duration * share, route.distance * share);
  return { miles: Math.round(route.distance * share / 1609.344), mins };
}

// When a truck gets to its next stop by its own GPS, or null when the position is old or the road is not known.
// truck: describeTruck() of the row. address: where it goes next.
async function gpsArrival(row, truck, address) {
  const here = position(row.gps_latitude, row.gps_longitude);
  if (!here || truck.stale || !address) return null;
  const left = await roadLeft(here, address).catch(() => null);
  if (!left) return null;
  // Minutes driven since the position came in are already behind it; standing still, the clock runs on.
  const driven = truck.speed >= 5 ? Math.min(truck.mins || 0, left.mins) : 0;
  return { ...left, arrive: addWallMinutes(ukNowDateTimeKey(), left.mins - driven) };
}

// A later time given by the driver wins: they know about the queue or the break. Not when the truck is nearly there.
const NEARLY_THERE_MINS = 10;
const driverKnowsBetter = (driverEta, gps) => Boolean(driverEta) && dateTimeKey(driverEta) >= gps.arrive && gps.mins > NEARLY_THERE_MINS;

// The arrival to show. A time from the GPS or the driver is late as soon as it is behind the plan, not only once it has passed.
function chooseArrival(next, gps) {
  const behind = eta => (next.planned && eta ? wallMinutesBetween(next.planned, eta) : null);
  if (!gps || driverKnowsBetter(next.driverEta, gps)) {
    const lateMins = next.driverEta ? behind(next.driverEta) : null;
    return { ...next, basis: next.driverEta ? "driver" : "plan", lateMins, passed: next.passed || lateMins > LATE_GRACE_MINS };
  }
  const lateMins = behind(gps.arrive);
  return { ...next, eta: gps.arrive, basis: "gps", miles: gps.miles, lateMins, passed: lateMins > LATE_GRACE_MINS };
}

let pathReady = null;
function ensurePathSchema() {
  pathReady ||= db.query(
    `CREATE TABLE IF NOT EXISTS truck_path_points (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      trip_id INT NOT NULL,
      vehicle_id INT NOT NULL,
      latitude DECIMAL(9,6) NOT NULL,
      longitude DECIMAL(9,6) NOT NULL,
      at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_truck_path (trip_id, id),
      INDEX idx_truck_path_vehicle (vehicle_id),
      INDEX idx_truck_path_at (at),
      CONSTRAINT fk_truck_path_trip FOREIGN KEY (trip_id) REFERENCES trips (id) ON DELETE CASCADE,
      CONSTRAINT fk_truck_path_vehicle FOREIGN KEY (vehicle_id) REFERENCES vehicles (id) ON DELETE CASCADE
    )`).catch(error => { pathReady = null; throw error; });
  return pathReady;
}

// One point about every 200 metres. Old ones go after 90 days.
const lastPoint = new Map();
let cleanedOn = "";
async function savePathPoint({ tripId, vehicleId, latitude, longitude, accuracy }) {
  if (accuracy > PATH_MAX_ACCURACY_M) return;
  await ensurePathSchema();
  const here = position(latitude, longitude), key = `${tripId}:${vehicleId}`;
  if (!lastPoint.has(key)) {
    const [[row]] = await db.query("SELECT latitude, longitude FROM truck_path_points WHERE trip_id=? AND vehicle_id=? ORDER BY id DESC LIMIT 1", [tripId, vehicleId]);
    if (row) lastPoint.set(key, position(row.latitude, row.longitude));
  }
  const before = lastPoint.get(key);
  if (before && metresBetween(before, here) < PATH_STEP_M) return;
  if (lastPoint.size >= KEEP) lastPoint.clear();
  lastPoint.set(key, here);
  await db.query("INSERT INTO truck_path_points (trip_id, vehicle_id, latitude, longitude) VALUES (?,?,?,?)", [tripId, vehicleId, latitude, longitude]);
  const today = ukNowDateTimeKey().slice(0, 10);
  if (cleanedOn !== today) {
    cleanedOn = today;
    await db.query("DELETE FROM truck_path_points WHERE at < NOW() - INTERVAL ? DAY", [PATH_KEEP_DAYS]);
  }
}

// The road driven on a job: parts of [longitude, latitude]. A new part starts after another truck took over, or when the
// GPS was away for a while (gap: drawn dashed, the road in between is not known).
async function drivenPath(tripId) {
  if (!tripId) return [];
  await ensurePathSchema();
  const [rows] = await db.query("SELECT vehicle_id, latitude, longitude, at FROM truck_path_points WHERE trip_id=? ORDER BY id", [tripId]);
  const parts = [];
  let before = null;
  for (const row of rows) {
    const here = { ...position(row.latitude, row.longitude), vehicle: row.vehicle_id, at: new Date(row.at) };
    const spot = [here.longitude, here.latitude];
    const same = before?.vehicle === here.vehicle;
    const lost = same && here.at - before.at > 10 * 60000 && metresBetween(before, here) > 3000;
    if (lost) parts.push({ gap: true, coordinates: [[before.longitude, before.latitude], spot] });
    if (!same || lost) parts.push({ gap: false, coordinates: [spot] });
    else parts[parts.length - 1].coordinates.push(spot);
    before = here;
  }
  return parts.filter(part => part.coordinates.length > 1);
}

module.exports = { GPS_LABEL, chooseArrival, driverKnowsBetter, drivenPath, gpsArrival, gpsLabel, nameTruckPlace, savePathPoint, within };
