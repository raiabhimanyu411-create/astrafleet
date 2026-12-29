// The top of an open job on the Jobs page: where the truck is going, when it arrives and leaves, how late it is and why,
// and its last GPS position; and under it the whole history (utils/jobHistory.js).
const db = require("../db/connection");
const { ensureHistorySchema, latePoint, lateReasons, takeSnapshot, withSeconds } = require("./jobHistory");
const { addWallMinutes, dateTimeKey, fmtUkDateTime, ukNowDateTimeKey, wallMinutesBetween } = require("./jobDateTimes");
const { buildDriverTimeline, describeStops, loadDropOutcomesByTrip } = require("./dropProgress");
const { handoverTimeline, jobHasStarted } = require("./jobHandover");
const { handoversByTrip } = require("./jobGoods");
const { assessPunctuality, buildJobPoints } = require("./jobPunctuality");
const { GPS_LABEL, driverKnowsBetter, gpsArrival, within } = require("./gpsRoad");
const { describeTruck } = require("./liveTracking");
const { coordinatesForPostcodes, extractUkPostcode } = require("./postcodeGeo");

const GPS_FRESH_MINS = 15;
const done = point => ["completed", "skipped"].includes(point.status);
const later = (a, b) => (!a ? b : !b ? a : a > b ? a : b);

function addressOf(trip, stops, key) {
  if (key === "pickup") return trip.pickup_address || trip.origin_hub || "";
  if (key === "drop-1") return trip.drop_address || trip.destination_hub || "";
  return stops.find(stop => String(stop.id) === key)?.address || "";
}

// Expected times for every point still to do, carried on from where the job really is.
// gps: { key, arrive } by the truck's own position (utils/gpsRoad.js); a later time from the driver wins.
function expectedTimes(points, now, gps = null) {
  let shift = 0;   // minutes behind plan so far; being early is not carried on
  const expected = new Map();
  for (const point of points) {
    if (done(point)) { shift = Math.max(0, wallMinutesBetween(point.plannedDeparture, point.actualDeparture) ?? shift); continue; }
    const plan = point.plannedArrival ? addWallMinutes(point.plannedArrival, shift) : null;
    const byGps = gps?.key === point.key && !point.actualArrival && !driverKnowsBetter(point.driverEta, gps);
    const arrive = point.actualArrival || (byGps && gps.arrive) || point.driverEta || (point.status === "arrived" ? null : plan);
    const stay = point.plannedArrival && point.plannedDeparture ? Math.max(0, wallMinutesBetween(point.plannedArrival, point.plannedDeparture)) : null;
    // Nothing can still be expected in the past: from here on the clock is the earliest possible time.
    const from = point.actualArrival || (arrive && later(arrive, now));
    const leave = from && stay != null ? later(addWallMinutes(from, stay), point.actualArrival ? now : "") : null;
    expected.set(point.key, { arrive, leave, basis: point.actualArrival ? "actual" : byGps ? "gps" : point.driverEta ? "driver" : shift > 0 ? "delay" : "plan", passed: !point.actualArrival && Boolean(arrive) && arrive < now });
    if (leave && point.plannedDeparture) shift = Math.max(0, wallMinutesBetween(point.plannedDeparture, leave));
    else if (from && point.plannedArrival) shift = Math.max(0, wallMinutesBetween(point.plannedArrival, from));
  }
  return expected;
}

function describeLive({ trip, stops, points }, reasons, now = ukNowDateTimeKey(), gps = null) {
  if (!["planned", "loading", "active"].includes(trip.dispatch_status)) return null;
  const started = jobHasStarted(trip) || Boolean(trip.actual_departure);
  const assessed = assessPunctuality(points, { dispatchStatus: trip.dispatch_status, now }).points;
  const index = assessed.findIndex(point => !done(point));
  // Its day has passed and nobody started: the "Missed" alert says so, there is no arrival to expect.
  if (!started && dateTimeKey(trip.planned_departure).slice(0, 10) < now.slice(0, 10)) return null;
  const place = point => point && { key: point.key, label: point.label, address: addressOf(trip, stops, point.key) };
  if (index < 0) return { state: "finishing" };
  const point = assessed[index], expected = expectedTimes(assessed, now, gps), times = expected.get(point.key);
  const here = point.status === "arrived" || (point.key === "pickup" && ["arrived_pickup", "loaded"].includes(trip.driver_job_status));
  const late = latePoint({ trip, points });
  const last = expected.get(assessed[assessed.length - 1].key);
  const expectedLate = !here && times.arrive && point.plannedArrival ? wallMinutesBetween(point.plannedArrival, times.passed ? now : times.arrive) : null;
  // The GPS knows better than the plan plus the old delay: time may have been made up on the road.
  const lateMins = times.basis === "gps" ? Math.max(0, expectedLate ?? 0) : Math.max(0, here ? late?.mins ?? 0 : expectedLate ?? 0, late?.mins ?? 0);
  return {
    state: here ? "at" : started ? "going" : "waiting",
    from: started && index > 0 ? place(assessed[index - 1]) : null, to: place(point),
    since: here ? point.actualArrival || null : null, leftAt: index > 0 ? assessed[index - 1].actualDeparture || null : null,
    plannedArrival: point.plannedArrival || null, plannedDeparture: point.plannedDeparture || null,
    arrive: here ? null : times.arrive || null, arrivalPassed: times.passed, leave: times.leave || null, basis: times.basis,
    lateMins: lateMins > 15 ? lateMins : 0,
    next: place(assessed[index + 1]) || null,
    finish: assessed.length - 1 > index ? last?.leave || last?.arrive || null : null,
    finishLabel: assessed[assessed.length - 1].kind === "return" ? "Back at the yard" : "Last stop done",
    reason: lateMins > 15 && reasons.length ? reasonOf(reasons[reasons.length - 1], assessed) : null
  };
}
const reasonOf = (row, points) => ({
  text: row.reason, by: row.actor_name || (row.source === "driver" ? "Driver" : "Office"), source: row.source, at: withSeconds(row.at),
  pointKey: row.point_key, pointLabel: points.find(point => point.key === row.point_key)?.label || ""
});

// Straight-line miles: only to say roughly how far, the arrival time never comes from it.
function milesBetween(a, b) {
  const rad = degrees => degrees * Math.PI / 180;
  const h = Math.sin(rad(b.latitude - a.latitude) / 2) ** 2 + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(rad(b.longitude - a.longitude) / 2) ** 2;
  return 3958.8 * 2 * Math.asin(Math.sqrt(h));
}
async function lastGps(trip, live) {
  if (!trip.vehicle_id || !live || live.state === "waiting") return null;
  const [[truck]] = await db.query("SELECT v.*, TIMESTAMPDIFF(MINUTE, last_ping_at, NOW()) AS age FROM vehicles v WHERE id=?", [trip.vehicle_id]);
  if (truck?.gps_latitude == null || truck.gps_longitude == null || !truck.last_ping_at) return null;
  const here = { latitude: Number(truck.gps_latitude), longitude: Number(truck.gps_longitude) };
  const road = live.state === "going" ? await within(gpsArrival(truck, describeTruck(truck), live.to.address), 4000).catch(() => null) : null;
  let miles = null;
  if (!road && live.state === "going") {
    const code = extractUkPostcode(live.to.address);
    try { const place = (await coordinatesForPostcodes([code])).get(code); if (place) miles = Math.round(milesBetween(here, place)); } catch { /* the distance is only extra */ }
  }
  return { ...here, at: withSeconds(truck.last_ping_at), ageMins: Math.max(0, Number(truck.age) || 0), fresh: Number(truck.age) <= GPS_FRESH_MINS, miles: road ? road.miles : miles, byRoad: Boolean(road), arrive: road?.arrive || null, mins: road?.mins ?? null, place: GPS_LABEL.test(truck.current_location || "") ? "" : truck.current_location || "", speedMph: Math.round(Number(truck.speed_kph || 0) * 0.621371) };
}

// What was saved before the full history existed: driver steps and handovers, to the minute.
async function olderEntries(snapshot, before) {
  const { trip, stops } = snapshot;
  const [events] = await db.query(
    "SELECT e.*, d.full_name AS driver_name FROM driver_job_status_events e LEFT JOIN drivers d ON d.id=e.driver_id WHERE e.trip_id=? ORDER BY e.created_at, e.id", [trip.id]);
  const LABEL = {
    offered: ["Job offered", "neutral"], accepted: ["Accepted", "neutral"], arrived_pickup: ["Arrived at the collection", "warning"], loaded: ["Loaded", "warning"], in_transit: ["On the road", "success"],
    arrived_drop: ["Arrived at drop", "warning"], delivered: ["Delivered", "success"], failed_delivery: ["Failed delivery", "danger"], declined: ["Declined", "danger"], taken_over: ["Took over the trip", "neutral"]
  };
  const points = assessPunctuality(buildJobPoints(trip, stops, events), { dispatchStatus: trip.dispatch_status }).points;
  const progress = describeStops(trip, points, stops, (await loadDropOutcomesByTrip([trip.id])).get(trip.id));
  const handovers = (await handoversByTrip(db, [trip.id])).get(Number(trip.id)) || [];
  const steps = events.map(event => ({
    id: event.id, status: event.status, label: LABEL[event.status]?.[0] || event.status, tone: LABEL[event.status]?.[1] || "neutral", reason: event.reason || "",
    source: event.source, driverName: event.driver_name || trip.driver_name || "Driver", at: "", atRaw: dateTimeKey(event.created_at)
  }));
  const changes = handoverTimeline(handovers, fmtUkDateTime).map(entry => ({ ...entry, atRaw: dateTimeKey(entry.atRaw) }));
  return buildDriverTimeline([...steps, ...changes].sort((a, b) => a.atRaw.localeCompare(b.atRaw)), progress, trip.driver_name || "Driver")
    .filter(entry => !before || !entry.atRaw || entry.atRaw < before.slice(0, 16))
    .map((entry, index) => ({
      id: `old-${index}`, at: entry.atRaw || "", exact: false, receivedAt: null, kind: entry.status === "handover" ? "asset" : "driver", tone: entry.tone, label: entry.label,
      changes: [], reason: entry.reason || "", pointKey: null, lateMins: null, by: entry.driverName, source: entry.source === "dispatch" ? "office" : "driver"
    }));
}

async function createdEntry(trip) {
  const [[row]] = await db.query("SELECT created_at FROM trips WHERE id=?", [trip.id]);
  let by = "";
  try {
    const [[log]] = await db.query("SELECT actor_name FROM activity_logs WHERE module_key IN ('jobs','trips') AND action_key='create' AND entity_id=? ORDER BY id LIMIT 1", [String(trip.id)]);
    by = log?.actor_name || "";
  } catch { /* the activity log is made on first use */ }
  return { id: "created", at: withSeconds(row.created_at), exact: true, receivedAt: null, kind: "created", tone: "info", label: `Job ${trip.trip_code} created`, changes: [], reason: "", pointKey: null, lateMins: null, by, source: "office" };
}

// GET /api/jobs/:id/history
async function jobHistory(tripId) {
  await ensureHistorySchema();
  const snapshot = await takeSnapshot(db, tripId);
  if (!snapshot || snapshot.trip.deleted_at) return null;
  const { trip, stops } = snapshot;
  const [arrivals] = await db.query("SELECT status, created_at FROM driver_job_status_events WHERE trip_id=? AND status='arrived_pickup' ORDER BY created_at, id", [tripId]);
  snapshot.points = buildJobPoints(trip, stops, arrivals);
  const [rows] = await db.query("SELECT * FROM job_history WHERE trip_id=? ORDER BY at, id", [tripId]);
  const reasons = (await lateReasons(db, [tripId])).get(Number(tripId)) || [];
  const history = rows.map(row => ({
    id: row.id, at: withSeconds(row.at), exact: Boolean(Number(row.has_seconds)), receivedAt: row.received_at ? withSeconds(row.received_at) : null, kind: row.kind, tone: row.tone, label: row.label,
    changes: row.changes ? JSON.parse(row.changes) : [], reason: row.reason || "", pointKey: row.point_key, lateMins: row.late_mins, by: row.actor_name || "", source: row.source
  }));
  const complete = rows.some(row => row.kind === "created");
  const firstSaved = rows.map(row => withSeconds(row.received_at || row.at)).sort()[0] || null;
  const older = complete ? [] : [await createdEntry(trip), ...await olderEntries(snapshot, firstSaved)];
  let live = describeLive(snapshot, reasons);
  const gps = live && await lastGps(trip, live);
  if (gps?.arrive) live = describeLive(snapshot, reasons, undefined, { key: live.to.key, arrive: gps.arrive, mins: gps.mins });
  if (live) live.gps = gps;
  return { live, complete, history: [...older, ...history], lateReasons: reasons.map(row => reasonOf(row, snapshot.points)), stops: stops.length };
}

module.exports = { addressOf, describeLive, expectedTimes, jobHistory };
