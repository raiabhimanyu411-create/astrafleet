// The full history of a job: everything that changed, when (UK time, to the second), who did it and why.
// It is not written by each screen: the job is read before and after every change and the differences are saved, so
// nothing the office or the driver changes can be left out. Reads: GET /api/jobs/:id/history (utils/jobLive.js).
const db = require("../db/connection");
const { tapTimeKey } = require("./driverEventTime");
const { dateTimeKey, fmtUkDateTime, ukNowDateTimeKey, wallMinutesBetween } = require("./jobDateTimes");
const { goodsText } = require("./jobGoods");
const { assessPunctuality, buildJobPoints } = require("./jobPunctuality");

let schemaReady = null;
function ensureHistorySchema() {
  schemaReady ||= createSchema().catch(error => { schemaReady = null; throw error; });
  return schemaReady;
}
async function createSchema() {
  await db.query(
    `CREATE TABLE IF NOT EXISTS job_history (
      id INT AUTO_INCREMENT PRIMARY KEY,
      trip_id INT NOT NULL,
      at DATETIME NOT NULL,
      has_seconds TINYINT(1) NOT NULL DEFAULT 1,
      received_at DATETIME DEFAULT NULL,
      kind VARCHAR(30) NOT NULL,
      tone VARCHAR(12) NOT NULL DEFAULT 'neutral',
      label VARCHAR(255) NOT NULL,
      changes TEXT DEFAULT NULL,
      reason TEXT DEFAULT NULL,
      point_key VARCHAR(40) DEFAULT NULL,
      late_mins INT DEFAULT NULL,
      actor_name VARCHAR(120) DEFAULT NULL,
      source VARCHAR(12) NOT NULL DEFAULT 'office',
      INDEX idx_job_history (trip_id, at, id),
      CONSTRAINT fk_job_history_trip FOREIGN KEY (trip_id) REFERENCES trips (id) ON DELETE CASCADE
    ) ENGINE=InnoDB`
  );
  // Columns the comparison reads that otherwise appear only when the first GPS event or job list asks for them.
  for (const [column, type] of [["pickup_arrived_at", "DATETIME"], ["primary_drop_departed_at", "DATETIME"], ["eta_updated_at", "DATETIME"], ["delay_reason", "TEXT"]]) {
    const [found] = await db.query("SHOW COLUMNS FROM trips LIKE ?", [column]);
    if (!found.length) await db.query(`ALTER TABLE trips ADD COLUMN ${column} ${type} DEFAULT NULL`).catch(error => { if (error.code !== "ER_DUP_FIELDNAME") throw error; });
  }
}

const SECONDS = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", second: "2-digit" });
const ukNowSeconds = (now = new Date()) => `${ukNowDateTimeKey(now)}:${String(SECONDS.format(now)).padStart(2, "0")}`;
const secondsOf = value => String(value || "").match(/T?\d{2}:\d{2}:(\d{2})/)?.[1] || null;
// "2026-12-29 10:18:04" or a minute key → "2026-12-29T10:18:04"
const withSeconds = value => (value ? `${dateTimeKey(value)}:${secondsOf(value) || "00"}` : "");

// When it happened. A step saved without signal carries the time of the tap (newer apps: with its seconds).
function eventTime(occurredAt) {
  const now = ukNowSeconds();
  const tap = tapTimeKey(occurredAt);
  if (!tap || tap === now.slice(0, 16)) return { at: now, exact: true, receivedAt: null };
  const seconds = secondsOf(occurredAt);
  return { at: `${tap}:${seconds || "00"}`, exact: Boolean(seconds), receivedAt: now };
}

async function insert(conn, tripId, entries, { at, exact = true, receivedAt = null, actorName, source }) {
  for (const entry of entries) {
    await conn.query(
      `INSERT INTO job_history (trip_id, at, has_seconds, received_at, kind, tone, label, changes, reason, point_key, late_mins, actor_name, source)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [tripId, entry.at || at, exact ? 1 : 0, receivedAt, entry.kind, entry.tone || "neutral", String(entry.label).slice(0, 255),
        entry.changes?.length ? JSON.stringify(entry.changes) : null, entry.reason ? String(entry.reason).slice(0, 2000) : null,
        entry.pointKey || null, entry.lateMins ?? null, String(actorName || "").slice(0, 120) || null, source]
    );
  }
}

// One line written by hand, for things that are not a change of the job itself (GPS, a note, a verified POD).
// Never throws: the history must not stop the work it describes.
async function addHistory(conn, tripId, entry, { source = "office", actorName = null, occurredAt } = {}) {
  try {
    await ensureHistorySchema();
    await insert(conn, tripId, [entry], { ...eventTime(occurredAt), actorName, source });
  } catch (error) { console.error("[Job history] Not saved:", error.message); }
}

async function optional(conn, sql, params) {
  try { return (await conn.query(sql, params))[0]; }
  catch (error) { if (error.code === "ER_NO_SUCH_TABLE") return []; throw error; }
}

// Everything the history compares. No signatures or photos are loaded.
async function takeSnapshot(conn, tripId) {
  const [[trip]] = await conn.query(
    `SELECT t.id, t.trip_code, t.client_name, t.customer_id, t.route_id, t.driver_id, t.vehicle_id, t.trailer_id, t.dispatch_status, t.driver_job_status,
            t.priority_level, t.planned_departure, t.loading_done_time, t.calculated_arrival, t.calculated_unload_end, t.delivery_deadline, t.eta, t.eta_updated_at,
            t.dock_window, t.actual_departure, t.actual_arrival, t.primary_drop_status, t.primary_drop_arrived_at, t.primary_drop_completed_at, t.primary_drop_departed_at,
            t.primary_drop_type, t.pickup_arrived_at, t.pickup_address, t.drop_address, t.freight_amount_gbp, t.reference, t.load_id, t.load_description,
            t.special_instructions, t.dispatcher_notes, t.cancellation_reason, t.delay_reason, t.failed_delivery_reason, t.pod_status, t.deleted_at,
            r.origin_hub, r.destination_hub, c.company_name AS customer_name, d.full_name AS driver_name,
            v.registration_number AS vehicle_name, COALESCE(tr.trailer_code, tr.registration_number) AS trailer_name
     FROM trips t
     LEFT JOIN routes r ON r.id=t.route_id LEFT JOIN customers c ON c.id=t.customer_id LEFT JOIN drivers d ON d.id=t.driver_id
     LEFT JOIN vehicles v ON v.id=t.vehicle_id LEFT JOIN trailers tr ON tr.id=t.trailer_id
     WHERE t.id=?`, [tripId]);
  if (!trip) return null;
  const [stops] = await conn.query("SELECT * FROM job_stops WHERE trip_id=? ORDER BY stop_order, id", [tripId]);
  const goods = await optional(conn, "SELECT * FROM job_goods WHERE trip_id=? ORDER BY line_no, id", [tripId]);
  const outcomes = await optional(conn, "SELECT drop_key, outcome, notes, signature_data IS NOT NULL AS signed, photo_data IS NOT NULL AS photo FROM job_drop_outcomes WHERE trip_id=?", [tripId]);
  const handovers = await optional(conn, "SELECT id, reason, meeting_place, accepted_at FROM job_handovers WHERE trip_id=? ORDER BY id", [tripId]);
  return { trip, stops, goods, outcomes, handovers, points: buildJobPoints(trip, stops) };
}

const STATUS = { planned: "Planned", loading: "Loading", active: "In transit", blocked: "Blocked", completed: "Completed", failed: "Failed", cancelled: "Cancelled" };
const shownTime = value => (value ? fmtUkDateTime(value) : "not set");
const shownText = value => (value == null || String(value).trim() === "" ? "empty" : String(value).trim().slice(0, 300));
const money = value => (value == null ? "empty" : `£${Number(value).toFixed(2)}`);
const TEXT = value => (value == null ? "" : String(value).trim());
const FIELDS = [
  ["client", "Client", shownText], ["pickup_address", "Collection address", shownText], ["drop_address", "First delivery address", shownText],
  ["planned_departure", "Arrive at collection", shownTime], ["loading_done_time", "Leave collection", shownTime],
  ["calculated_arrival", "Arrive at first stop", shownTime], ["calculated_unload_end", "Leave first stop", shownTime], ["delivery_deadline", "Deliver by", shownTime],
  ["dock_window", "Dock window", shownText], ["freight_amount_gbp", "Freight", money], ["priority_level", "Priority", shownText], ["reference", "Reference", shownText],
  ["load_id", "Load ID", shownText], ["load_description", "Load", shownText], ["special_instructions", "Instructions", shownText], ["dispatcher_notes", "Office notes", shownText],
  ["actual_departure", "Really left collection", shownTime], ["actual_arrival", "Really arrived at delivery", shownTime]
];
const asKey = (show, value) => (show === shownTime ? (value ? dateTimeKey(value) : "") : show === money ? (value == null ? "" : Number(value).toFixed(2)) : TEXT(value));

function lateOf(snapshot, key, which) {
  const { points } = assessPunctuality(snapshot.points, { dispatchStatus: snapshot.trip.dispatch_status });
  const point = points.find(item => item.key === key);
  return (which === "arrival" ? point?.arrivalDelayMins : point?.departureDelayMins) ?? null;
}
const nameOfGoods = line => goodsText([line]);
const labelOf = (snapshot, key) => snapshot.points.find(point => point.key === String(key))?.label || "a removed stop";

// Changed times, addresses, texts, stops and goods, as "what: from → to".
function detailChanges(before, after, skip = new Set()) {
  const changes = [];
  const value = (snapshot, key) => (key === "client" ? snapshot.trip.customer_name || snapshot.trip.client_name : snapshot.trip[key]);
  for (const [key, what, show] of FIELDS) {
    if (skip.has(key)) continue;
    const from = value(before, key), to = value(after, key);
    if (asKey(show, from) !== asKey(show, to)) changes.push({ what, from: show(from), to: show(to) });
  }
  for (const stop of after.stops) {
    const old = before.stops.find(item => item.id === stop.id), label = labelOf(after, stop.id);
    if (!old) { changes.push({ what: `${label} added`, to: shownText(stop.address) }); continue; }
    if (TEXT(old.address) !== TEXT(stop.address)) changes.push({ what: `${label} address`, from: shownText(old.address), to: shownText(stop.address) });
    for (const [key, what] of [["planned_arrival", "arrival"], ["planned_departure", "departure"]]) {
      if (asKey(shownTime, old[key]) !== asKey(shownTime, stop[key])) changes.push({ what: `${label} ${what}`, from: shownTime(old[key]), to: shownTime(stop[key]) });
    }
    for (const [key, what] of [["contact_name", "contact"], ["contact_phone", "phone"], ["notes", "notes"]]) {
      if (TEXT(old[key]) !== TEXT(stop[key])) changes.push({ what: `${label} ${what}`, from: shownText(old[key]), to: shownText(stop[key]) });
    }
  }
  for (const stop of before.stops) if (!after.stops.some(item => item.id === stop.id)) changes.push({ what: `${labelOf(before, stop.id)} removed`, from: shownText(stop.address) });
  const order = (snapshot, other) => snapshot.stops.filter(stop => other.stops.some(item => item.id === stop.id)).map(stop => stop.id).join();
  if (order(before, after) !== order(after, before)) changes.push({ what: "Order of the stops", from: "old order", to: after.points.slice(1).map(point => point.label).join(", ") });
  for (const line of after.goods) {
    const old = before.goods.find(item => item.id === line.id);
    if (!old) continue;   // a new line has its own entry
    if (nameOfGoods(old) !== nameOfGoods(line)) changes.push({ what: "Goods", from: nameOfGoods(old), to: nameOfGoods(line) });
    if (TEXT(old.load_point) !== TEXT(line.load_point)) changes.push({ what: `${line.description}: load at`, from: labelOf(before, old.load_point), to: labelOf(after, line.load_point) });
    if (TEXT(old.unload_point) !== TEXT(line.unload_point) && !line.refused_point) changes.push({ what: `${line.description}: unload at`, from: labelOf(before, old.unload_point), to: labelOf(after, line.unload_point) });
    if (asKey(money, old.price_gbp) !== asKey(money, line.price_gbp)) changes.push({ what: `${line.description}: price`, from: money(old.price_gbp), to: money(line.price_gbp) });
    if (TEXT(old.client_name) !== TEXT(line.client_name)) changes.push({ what: `${line.description}: client`, from: shownText(old.client_name), to: shownText(line.client_name) });
  }
  for (const line of before.goods) if (!after.goods.some(item => item.id === line.id)) changes.push({ what: "Goods removed", from: nameOfGoods(line) });
  return changes;
}

function newGoods(before, after, orderAdded) {
  // A job without goods lines first gets lines for what it already carried; the added order comes last.
  if (!before.goods.length) return orderAdded ? after.goods.slice(-1) : [];
  return after.goods.filter(line => !before.goods.some(item => item.id === line.id));
}
const goodsAdded = (line, after) => ({
  kind: "goods", tone: "info", label: `Order added: ${nameOfGoods(line)}`,
  changes: [{ what: "Load at", to: labelOf(after, line.load_point) }, { what: "Unload at", to: labelOf(after, line.unload_point) },
    ...(line.client_name ? [{ what: "Client", to: line.client_name }] : []), ...(line.price_gbp != null ? [{ what: "Price", to: money(line.price_gbp) }] : [])]
});

function goodsDecisions(before, after) {
  return after.goods.flatMap(line => {
    const old = before.goods.find(item => item.id === line.id);
    if (!old) return [];
    const from = labelOf(after, old.unload_point);
    if (line.resolution !== old.resolution && line.resolution === "yard") return [{ kind: "goods", tone: "warning", label: `Refused goods go back to the yard: ${nameOfGoods(line)}`, reason: `Refused at ${from}` }];
    if (line.resolution !== old.resolution && line.resolution === "redeliver") return [{ kind: "goods", tone: "warning", label: `Refused goods booked again on a new job: ${nameOfGoods(line)}`, reason: `Refused at ${from}` }];
    if (line.refused_point && line.unload_point !== old.unload_point) return [{ kind: "goods", tone: "warning", label: `Refused goods will be delivered again: ${nameOfGoods(line)}`, changes: [{ what: "Unload at", from, to: labelOf(after, line.unload_point) }] }];
    if (Number(line.loaded_anyway) && !Number(old.loaded_anyway)) return [{ kind: "goods", label: `Goods were loaded after all: ${nameOfGoods(line)}` }];
    return [];
  });
}

function assetEntries(before, after, reason) {
  const entries = [];
  const handover = after.handovers.length > before.handovers.length ? after.handovers[after.handovers.length - 1] : null;
  for (const [kind, label] of [["driver", "Driver"], ["vehicle", "Truck"], ["trailer", "Trailer"]]) {
    if (TEXT(before.trip[`${kind}_id`]) === TEXT(after.trip[`${kind}_id`])) continue;
    const from = before.trip[`${kind}_name`], to = after.trip[`${kind}_name`];
    entries.push({
      kind: "asset", tone: handover ? "warning" : from && !to ? "danger" : "info",
      label: !from ? `${label} assigned: ${to}` : !to ? `${label} taken off: ${from}` : `${label} changed: ${from} → ${to}`,
      reason: handover?.reason || (from ? reason : ""), changes: handover?.meeting_place ? [{ what: "Meeting place", to: handover.meeting_place }] : []
    });
  }
  return entries;
}

function officeEntries(before, after, { reason, orderAdded }) {
  if (!before) {
    const { trip } = after;
    return [{
      kind: "created", tone: "info", label: `Job ${trip.trip_code} created`,
      changes: [{ what: "Client", to: trip.customer_name || trip.client_name || "not set" }, ...after.points.map(point => ({
        what: point.label, to: [point.key === "pickup" ? trip.pickup_address || trip.origin_hub : point.key === "drop-1" ? trip.drop_address || trip.destination_hub : after.stops.find(stop => String(stop.id) === point.key)?.address,
          point.plannedArrival && fmtUkDateTime(point.plannedArrival)].filter(Boolean).join(", ")
      })), ...(after.goods.length || trip.load_description ? [{ what: "Load", to: after.goods.length ? goodsText(after.goods) : shownText(trip.load_description) }] : []),
      ...(trip.freight_amount_gbp != null ? [{ what: "Freight", to: money(trip.freight_amount_gbp) }] : [])]
    }, ...assetEntries({ trip: {}, handovers: [] }, after, "")];
  }
  const entries = [], from = before.trip.dispatch_status, to = after.trip.dispatch_status;
  if (!before.trip.deleted_at && after.trip.deleted_at) return [{ kind: "status", tone: "danger", label: "Job deleted", reason }];
  if (from !== to) {
    const closed = ["blocked", "failed", "cancelled"].includes(to);
    const label = to === "completed" ? "Job completed" : closed ? `Job ${STATUS[to].toLowerCase()}` : ["blocked", "failed", "cancelled"].includes(from) ? `Job opened again: ${STATUS[from]} → ${STATUS[to]}` : `Status: ${STATUS[from]} → ${STATUS[to]}`;
    entries.push({ kind: to === "planned" ? "reopened" : "status", tone: closed ? "danger" : to === "completed" ? "success" : "info", label, reason: closed ? after.trip.cancellation_reason || reason : reason });
  }
  entries.push(...assetEntries(before, after, reason));
  if (TEXT(after.trip.delay_reason) && TEXT(before.trip.delay_reason) !== TEXT(after.trip.delay_reason)) {
    const point = latePoint(after);
    entries.push({ kind: "late_reason", tone: "warning", label: point ? `Late at ${point.label}: reason given by the office` : "Delay reported by the office", reason: after.trip.delay_reason, pointKey: point?.key, lateMins: point?.mins });
  }
  entries.push(...newGoods(before, after, orderAdded).map(line => goodsAdded(line, after)), ...goodsDecisions(before, after));
  const changes = detailChanges(before, after);
  if (changes.length) entries.push({ kind: "edit", label: entries.some(entry => entry.kind === "goods") ? "Route and times updated" : "Job details changed", changes });
  return entries;
}

const JOB_STEPS = {
  accepted: ["Driver accepted the job", "info"], arrived_pickup: ["Arrived at the collection", "warning", "pickup", "arrival"],
  loaded: ["Loaded", "warning"], failed_delivery: ["Job stopped: not delivered", "danger"], delivered: ["Job completed", "success"]
};
function driverEntries(before, after, { reason, at }) {
  const entries = [], from = before.trip.driver_job_status, to = after.trip.driver_job_status;
  const waiting = snapshot => snapshot.handovers.filter(item => !item.accepted_at).length;
  if (waiting(before) > waiting(after)) entries.push({ kind: "driver", tone: "info", label: `${after.trip.driver_name || "The new driver"} took over the trip` });

  const moved = dateTimeKey(before.trip.planned_departure) !== dateTimeKey(after.trip.planned_departure);
  if (moved) return [...entries, { kind: "reopened", tone: "warning", label: "Driver moved the delivery to a new time", reason, changes: detailChanges(before, after) }];

  const steps = [];
  for (const point of after.points.slice(1)) {
    const old = before.points.find(item => item.key === point.key);
    if (!old || old.status === point.status || point.status === "pending") continue;
    const outcome = after.outcomes.find(item => item.drop_key === point.key);
    if (point.status === "arrived") steps.push({ kind: "driver", tone: "warning", label: `Arrived at ${point.label}`, pointKey: point.key, lateMins: lateOf(after, point.key, "arrival") });
    else if (point.status === "completed") {
      const off = after.goods.filter(line => line.unload_point === point.key), on = after.goods.filter(line => line.load_point === point.key);
      const proof = [Number(outcome?.signed) && "signature", Number(outcome?.photo) && "photo"].filter(Boolean).join(" and ");
      steps.push({
        kind: "driver", tone: "success", label: point.kind === "drop" ? `${point.label} delivered` : point.kind === "load" ? `${point.label} collected` : `Left ${point.label.toLowerCase()}`,
        pointKey: point.key, lateMins: lateOf(after, point.key, "departure"),
        changes: [off.length && { what: "Unloaded", to: goodsText(off) }, on.length && { what: "Loaded", to: goodsText(on) }, proof && { what: "Proof of delivery", to: proof }, outcome?.notes && { what: "Note", to: outcome.notes }].filter(Boolean)
      });
    } else steps.push({ kind: "driver", tone: "danger", label: `${point.label} not ${point.kind === "load" ? "collected" : point.kind === "drop" ? "delivered" : "visited"}`, pointKey: point.key, reason: outcome?.notes || reason });
  }

  const started = to === "in_transit" && !["in_transit", "arrived_drop"].includes(from);
  if (started) entries.push({ kind: "driver", tone: "success", label: `Left the collection, going to ${after.points[1].label}`, pointKey: "pickup", lateMins: lateOf(after, "pickup", "departure") });
  entries.push(...steps);
  if (from !== to && JOB_STEPS[to] && !(to === "accepted" && !from)) {
    const [label, tone, pointKey, which] = JOB_STEPS[to];
    // buildJobPoints knows the collection arrival only from GPS or the event list, so it is worked out from now.
    const lateMins = which ? wallDelay(after.trip.planned_departure, after.trip.pickup_arrived_at || at) : null;
    const oldProof = to === "delivered" && !after.outcomes.length && after.trip.pod_status === "uploaded";   // older apps: one proof for the whole job
    entries.push({ kind: "driver", label, tone, pointKey, lateMins, changes: oldProof ? [{ what: "Proof of delivery", to: "sent" }] : [], reason: to === "failed_delivery" && !steps.some(step => step.tone === "danger") ? reason || after.trip.failed_delivery_reason : "" });
  }
  if (before.trip.eta_updated_at !== after.trip.eta_updated_at || (after.trip.eta_updated_at && dateTimeKey(before.trip.eta) !== dateTimeKey(after.trip.eta))) {
    const next = after.points.find(point => point.driverEta);
    entries.push({
      kind: "eta", tone: "info", label: `Driver sent a new arrival time${next ? ` for ${next.label}` : ""}`, pointKey: next?.key,
      changes: [{ what: "Arrival", from: shownTime(before.points.find(point => point.key === next?.key)?.driverEta || next?.plannedArrival || before.trip.eta), to: shownTime(after.trip.eta) }]
    });
  }
  return entries;
}
function wallDelay(planned, actual) {
  return planned ? wallMinutesBetween(dateTimeKey(planned), dateTimeKey(actual)) : null;
}

// Compares and saves. `before` is null for a new job. Never throws.
async function recordChange(conn, tripId, before, { source, actorName, reason, occurredAt, orderAdded }) {
  try {
    const after = await takeSnapshot(conn, tripId);
    if (!after) return;
    const cleanReason = TEXT(reason);
    const when = eventTime(occurredAt);
    const entries = source === "driver" ? driverEntries(before, after, { reason: cleanReason, at: when.at }) : officeEntries(before, after, { reason: cleanReason, orderAdded });
    await insert(conn, tripId, entries, { ...when, actorName: actorName || (source === "driver" ? after.trip.driver_name : null), source });
    return { code: after.trip.trip_code, entries };
  } catch (error) { console.error("[Job history] Not saved:", error.message); }
}

// The Activity Report gets the same differences as the job's history. `held` are the entries the request wrote itself.
async function logJobChanges(req, id, held, saved) {
  const { logActivity } = require("./auditLogger");
  const changes = (saved?.entries || []).flatMap(entry => (entry.changes?.length ? (entry.kind === "edit" || entry.kind === "created" ? [] : [{ what: entry.label }]).concat(entry.changes)
    : [{ what: entry.label }]));
  // The job had no other change than the entry already says ("Deleted job ...").
  const list = held.length ? held : changes.length ? [{ module: "jobs", action: "update", entityType: "job", entityId: id }] : [];
  for (const [index, entry] of list.entries()) {
    const own = entry.details || {};
    const useful = index === 0 && changes.length && entry.action !== "delete" && entry.action !== "status_update" ? { changes }
      : entry.action === "status_update" && own.from ? { changes: [{ what: "Status", from: STATUS[own.from] || own.from, to: STATUS[own.status] || own.status }, ...changes.filter(item => item.from !== undefined || /assigned|taken off|changed/.test(item.what))] } : {};
    await logActivity(req, { ...entry, entityLabel: entry.entityLabel || saved?.code, details: { ...own, ...useful } });
  }
}

// Express middleware for the office routes: the answer goes out once the history is saved, so the screen that asked
// already sees it. `newId` reads the id of a job that was just created from the answer.
function trackJob(newId) {
  return async (req, res, next) => {
    const tripId = newId ? null : Number(req.params.id);
    let before = null;
    try {
      await ensureHistorySchema();
      if (tripId) before = await takeSnapshot(db, tripId);
    } catch (error) { console.error("[Job history] Not started:", error.message); return next(); }
    req.jobLog = [];
    const send = res.json.bind(res);
    res.json = body => {
      const id = newId ? newId(body) : tripId;
      const held = req.jobLog || [];
      req.jobLog = null;
      if (res.statusCode >= 400 || !id || (!newId && !before)) {
        logJobChanges(req, id, held).finally(() => send(body));
        return res;
      }
      const { change_reason, reason, delete_reason } = req.body || {};
      recordChange(db, id, before, { source: "office", actorName: req.sessionUser?.name, reason: change_reason || reason || delete_reason, orderAdded: /\/goods\/?$/.test(req.path) })
        .then(saved => logJobChanges(req, id, held, saved)).finally(() => send(body));
      return res;
    };
    next();
  };
}

// The place where the job is late right now: the next open point, or the one the driver is at.
function latePoint({ trip, points }) {
  if (["completed", "cancelled", "failed", "blocked"].includes(trip.dispatch_status)) return null;
  const { graceMins, points: assessed } = assessPunctuality(points, { dispatchStatus: trip.dispatch_status });
  const index = assessed.findIndex(point => !["completed", "skipped"].includes(point.status)), open = assessed[index];
  if (!open) return null;
  // Left the last stop late and not there yet: that delay comes along, unless the driver sent their own arrival time.
  const left = !open.actualArrival && !open.driverEta && open.plannedArrival ? assessed[index - 1]?.departureDelayMins : null;
  const mins = Math.max(open.overdue?.mins ?? -Infinity, open.actualArrival ? open.arrivalDelayMins ?? -Infinity : -Infinity, left ?? -Infinity);
  return mins > graceMins ? { key: open.key, label: open.label, mins } : null;
}

// Reasons for being late, oldest first, per job. A job planned again starts without its old ones.
async function lateReasons(conn, tripIds) {
  const byTrip = new Map();
  if (!tripIds.length) return byTrip;
  const rows = await optional(conn, "SELECT h.trip_id, h.at, h.point_key, h.reason, h.late_mins, h.actor_name, h.source FROM job_history h WHERE h.trip_id IN (?) AND h.kind='late_reason' AND h.id > COALESCE((SELECT MAX(r.id) FROM job_history r WHERE r.trip_id=h.trip_id AND r.kind='reopened'), 0) ORDER BY h.at, h.id", [tripIds]);
  for (const row of rows) byTrip.set(Number(row.trip_id), [...(byTrip.get(Number(row.trip_id)) || []), row]);
  return byTrip;
}
// Ask again only when it became more than 15 minutes worse than at the last reason.
const ASK_AGAIN_MINS = 15;
function lateToExplain(snapshot, reasons = []) {
  const late = latePoint(snapshot);
  if (!late) return null;
  // A job of an earlier day that nobody started is a missed job, not a late driver.
  const started = !["offered", "accepted", "", null, undefined].includes(snapshot.trip.driver_job_status);
  if (!started && dateTimeKey(snapshot.trip.planned_departure).slice(0, 10) !== ukNowDateTimeKey().slice(0, 10)) return null;
  const last = reasons[reasons.length - 1];
  return { ...late, ask: !last || late.mins > Number(last.late_mins || 0) + ASK_AGAIN_MINS };
}

module.exports = {
  addHistory, ensureHistorySchema, latePoint, lateReasons, lateToExplain, recordChange, takeSnapshot, trackJob, ukNowSeconds, withSeconds
};
