// Goods on a job that already exists: adding another client's goods (also while the job is on the road), and
// deciding what happens to goods a customer refused.
const db = require("../db/connection");
const { emitJobUpdate } = require("../realtime");
const { logActivity } = require("../utils/auditLogger");
const { noteToDriver } = require("../utils/driverNotice");
const { ukNowDateTimeKey } = require("../utils/jobDateTimes");
const {
  ensureJobGoodsSchema, goodsFreight, goodsState, goodsText, readGoodsLines, sameName, stopTypeFromGoods, workAt
} = require("../utils/jobGoods");
const { jobHasStarted } = require("../utils/jobHandover");
const { buildJobPoints } = require("../utils/jobPunctuality");
const { checkScheduleClashes } = require("../utils/scheduleConflicts");
const { workMins } = require("../utils/jobPlanning");
const { extractUkPostcode } = require("../utils/postcodeGeo");
const { ensureJobCostSchema, customerBlock, matchCustomerByName, refreshJobRouteEstimate } = require("./jobController");
const { getSettingsMap } = require("./settingsController");

const OPEN = ["planned", "loading", "active"];
const DONE = ["completed", "skipped"];
class Refused extends Error {
  constructor(status, message, field) { super(message); this.status = status; this.field = field; }
}

// Runs one change on a locked job and commits it. `work` returns { body, notice, log }.
async function changeJob(req, res, work) {
  const conn = await db.getConnection();
  try {
    await ensureJobCostSchema();
    await ensureJobGoodsSchema();
    await conn.beginTransaction();
    const [[job]] = await conn.query(
      `SELECT t.*, r.origin_hub, r.destination_hub FROM trips t LEFT JOIN routes r ON r.id = t.route_id
       WHERE t.id=? AND t.deleted_at IS NULL FOR UPDATE`, [req.params.id]);
    if (!job) throw new Refused(404, "Job not found.");
    const [stops] = await conn.query("SELECT * FROM job_stops WHERE trip_id=? ORDER BY stop_order, id FOR UPDATE", [job.id]);
    const [lines] = await conn.query("SELECT * FROM job_goods WHERE trip_id=? ORDER BY line_no, id FOR UPDATE", [job.id]);
    const result = await work(conn, { job, stops, lines, points: buildJobPoints(job, stops) });
    await conn.commit();
    result.notice?.send();
    await logActivity(req, { module: "jobs", action: result.action, entityType: "job", entityId: job.id, entityLabel: job.trip_code, details: result.log });
    emitJobUpdate({ jobId: Number(job.id), source: "job-goods", driverId: job.driver_id, previousDriverId: job.driver_id });
    res.json(result.body);
  } catch (error) {
    await conn.rollback();
    if (error instanceof Refused) return res.status(error.status).json({ field: error.field, message: error.message });
    res.status(500).json({ message: "The goods could not be saved.", error: error.message });
  } finally {
    conn.release();
  }
}

// Puts a new stop into the route after the point `after` (default: the last one before the way back).
// `route` is the list of { key, stop } in driving order and is changed in place. Returns the new stop's key.
async function insertStop(conn, job, points, route, { address, after }, type) {
  const clean = String(address || "").trim();
  if (!clean) throw new Refused(400, "Enter the address of the new stop.", "address");
  if (!extractUkPostcode(clean)) throw new Refused(400, "End the new address with its UK postcode, so the miles and times can be worked out.", "address");
  const status = key => points.find(point => point.key === key);
  let backIndex = route.findIndex(item => status(item.key)?.kind === "return");
  if (backIndex < 0) backIndex = route.length;
  const index = after ? route.findIndex(item => item.key === String(after)) : backIndex - 1;
  if (index < 1 || index >= backIndex) throw new Refused(400, "A new stop can be placed after Drop 1 or any later stop, before the way back to the yard.", "after");
  const next = route[index + 1] && status(route[index + 1].key);
  if (next && (DONE.includes(next.status) || next.actualArrival)) throw new Refused(409, `The driver is already at or past ${next.label}, so a new stop cannot be placed before it.`, "after");
  const [saved] = await conn.query(
    "INSERT INTO job_stops (trip_id, stop_order, stop_type, address) VALUES (?, ?, ?, ?)", [job.id, route.length, type, clean]);
  const key = String(saved.insertId);
  route.splice(index + 1, 0, { key, isNew: true });
  return key;
}

// Saves the new order, the stop types, the load text, the freight and the times, and checks the bookings again.
async function settleRoute(conn, job, points, route, before) {
  const [lines] = await conn.query("SELECT * FROM job_goods WHERE trip_id=? ORDER BY line_no, id", [job.id]);
  const [stops] = await conn.query("SELECT id, stop_type FROM job_stops WHERE trip_id=?", [job.id]);
  for (const [index, item] of route.slice(2).entries()) {
    const stop = stops.find(row => String(row.id) === item.key);
    // A last stop back at the collection was the way home before that type existed: say so, so it stays one.
    const type = points.find(point => point.key === item.key)?.kind === "return" ? "return" : stopTypeFromGoods(item.key, stop.stop_type, lines);
    await conn.query("UPDATE job_stops SET stop_order=?, stop_type=? WHERE id=?", [index + 1, type, stop.id]);
  }
  const drop1 = stopTypeFromGoods("drop-1", null, lines) === "pickup" ? "pickup" : null;
  await conn.query(
    "UPDATE trips SET primary_drop_type=?, load_description=?, freight_amount_gbp=COALESCE(?, freight_amount_gbp) WHERE id=?",
    [drop1, goodsText(lines), goodsFreight(lines), job.id]);
  // A place that now also loads (or unloads) keeps the truck longer; the later stops move back with it.
  for (const { key } of route.slice(1).filter(item => !item.isNew)) {
    const point = points.find(item => item.key === key);
    if (!point || point.kind === "return" || DONE.includes(point.status)) continue;
    const extra = workMins(job, workAt(key, lines)) - workMins(job, before.length ? workAt(key, before) : "unload");
    if (extra <= 0) continue;
    if (key === "drop-1") await conn.query("UPDATE trips SET calculated_unload_end = calculated_unload_end + INTERVAL ? MINUTE WHERE id=?", [extra, job.id]);
    else await conn.query("UPDATE job_stops SET planned_departure = planned_departure + INTERVAL ? MINUTE WHERE id=?", [extra, key]);
  }
  await refreshJobRouteEstimate(conn, job.id, { push: true });
  const [[plan]] = await conn.query("SELECT * FROM trips WHERE id=?", [job.id]);
  const clash = await checkScheduleClashes(conn, { driver: job.driver_id, vehicle: job.vehicle_id, trailer: job.trailer_id }, { ...plan, from_now: jobHasStarted(job) }, job.id);
  if (clash) throw new Refused(409, `With this added the job takes longer. ${clash.body.message.split(" Choose another")[0]} Move that job first, or give it another driver or truck.`);
  return { miles: plan.estimated_distance_km == null ? null : Math.round(plan.estimated_distance_km * 0.621371) };
}

// Jobs booked before goods lines existed get lines for what they already carry: one per drop.
async function writeExistingLoad(conn, job, points, lines) {
  if (!lines.length) {
    const drops = points.filter(point => point.kind === "drop");
    for (const [index, drop] of drops.entries()) {
      await conn.query(
        "INSERT INTO job_goods (trip_id, line_no, description, load_point, unload_point, price_gbp) VALUES (?, ?, ?, 'pickup', ?, ?)",
        [job.id, index + 1, String(job.load_description || "").trim().slice(0, 255) || "Goods", drop.key, index ? null : job.freight_amount_gbp]);
    }
    return drops.length;
  }
  // The agreed freight must not be lost once the job's freight is added up from its lines.
  if (job.freight_amount_gbp != null && !lines.some(line => line.price_gbp != null)) {
    await conn.query("UPDATE job_goods SET price_gbp=? WHERE id=?", [job.freight_amount_gbp, (lines.find(line => !line.client_name) || lines[0]).id]);
  }
  return Math.max(...lines.map(line => line.line_no));
}

const placeOf = value => (value && typeof value === "object" ? { address: value.address, after: value.after || null } : null);

// POST /api/jobs/:id/goods
// { description, pallets, weight_kg, client_name, price_gbp, load_at, unload_at }
// load_at / unload_at: a point of the job ("pickup", "drop-1", a stop id) or a new stop { address, after }.
// unload_at.after may be "load": straight after the new loading stop.
exports.addGoods = (req, res) => changeJob(req, res, async (conn, { job, stops, lines, points }) => {
  if (!OPEN.includes(job.dispatch_status)) throw new Refused(409, `This job is ${job.dispatch_status}, so goods cannot be added to it. Create a new job.`);
  const { load_at: loadAt = "pickup", unload_at: unloadAt } = req.body || {};
  const newLoad = placeOf(loadAt), newUnload = placeOf(unloadAt);
  const point = key => points.find(item => item.key === String(key));
  if (!newLoad) {
    const from = point(loadAt);
    if (!from) throw new Refused(400, "Choose where the goods are loaded.", "load_at");
    if (DONE.includes(from.status)) throw new Refused(409, `The driver has already left ${from.label}. Choose a later stop, or a new address.`, "load_at");
  }
  if (!newUnload) {
    const to = point(unloadAt);
    if (!to) throw new Refused(400, "Choose where the goods are unloaded.", "unload_at");
    if (DONE.includes(to.status)) throw new Refused(409, `${to.label} is already finished. Choose a later stop, or a new address.`, "unload_at");
  }

  const route = [{ key: "pickup" }, { key: "drop-1" }, ...stops.map(stop => ({ key: String(stop.id) }))];
  const loadKey = newLoad ? await insertStop(conn, job, points, route, newLoad, "pickup") : String(loadAt);
  const unloadKey = newUnload
    ? await insertStop(conn, job, points, route, { ...newUnload, after: newUnload.after === "load" ? loadKey : newUnload.after }, "delivery") : String(unloadAt);
  const kinds = Object.fromEntries(points.map(item => [item.key, item.kind]));
  const { error, lines: [line] = [] } = readGoodsLines([{ ...req.body, load_point: loadKey, unload_point: unloadKey }], route.map(item => item.key), kinds);
  if (error) throw new Refused(400, error, "goods");

  const blocked = await customerBlock(conn, null, [line], [job.customer_id, ...lines.map(item => item.customer_id)]);
  if (blocked) throw new Refused(blocked.status, blocked.body.message, "client_name");
  const lastLine = await writeExistingLoad(conn, job, points, lines);
  const client = line.client_name && !sameName(line.client_name, job.client_name) ? line.client_name : null;
  await conn.query("INSERT INTO job_goods SET ?", [{
    trip_id: job.id, line_no: lastLine + 1, description: line.description, pallets: line.pallets, weight_kg: line.weight_kg,
    load_point: loadKey, unload_point: unloadKey, price_gbp: line.price_gbp,
    client_name: client, customer_id: client ? await matchCustomerByName(conn, client) : null
  }]);
  const { miles } = await settleRoute(conn, job, points, route, lines);
  const addressOf = (place, key) => place?.address?.trim() || point(key)?.label || "";
  const notice = await noteToDriver(conn, {
    driverId: job.driver_id, tripId: job.id,
    body: `Goods added to ${job.trip_code}: ${goodsText([line])}. Load at ${addressOf(newLoad, loadKey)}, unload at ${addressOf(newUnload, unloadKey)}. Please check your updated route.`
  });
  return {
    action: "add_goods", notice, log: { description: line.description, client, price_gbp: line.price_gbp },
    body: { message: miles == null ? "Goods added. The road distance could not be worked out just now, so check the times of the later stops." : `Goods added. The job is now ${miles} miles.` }
  };
});

// POST /api/jobs/:id/goods/:goodsId/decision  { decision: "yard" | "redeliver" | "loaded", unload_at: { address, after } | stop id }
exports.decideGoods = (req, res) => changeJob(req, res, async (conn, { job, stops, lines, points }) => {
  const line = lines.find(item => Number(item.id) === Number(req.params.goodsId));
  if (!line) throw new Refused(404, "Goods line not found on this job.");
  const { decision, unload_at: unloadAt } = req.body || {};
  // The drop there was refused, but these goods were put on the truck all the same.
  if (decision === "loaded") {
    if (goodsState(line, points, job.dispatch_status) !== "not_collected") throw new Refused(409, "These goods are not marked as not collected.");
    await conn.query("UPDATE job_goods SET loaded_anyway=1 WHERE id=?", [line.id]);
    return { action: "goods_loaded", log: { description: line.description }, body: { message: "Saved: the goods are on the truck." } };
  }
  if (!["yard", "redeliver"].includes(decision)) throw new Refused(400, "Choose: back to the yard, or deliver again.");
  if (!["refused", "to_yard"].includes(goodsState(line, points, job.dispatch_status))) throw new Refused(409, "These goods were not refused, or it is already decided.");
  const open = OPEN.includes(job.dispatch_status);
  const route = [{ key: "pickup" }, { key: "drop-1" }, ...stops.map(stop => ({ key: String(stop.id) }))];
  const from = points.find(point => point.key === line.unload_point)?.label || "the drop";

  if (decision === "yard") {
    await conn.query("UPDATE job_goods SET resolution='yard', resolution_note=?, resolved_at=? WHERE id=?", [`Refused at ${from}`, ukNowDateTimeKey(), line.id]);
    let notice;
    if (open) {
      if (!points.some(point => point.kind === "return")) {
        const yard = String((await getSettingsMap()).company_yard_address || "").trim() || job.pickup_address || job.origin_hub;
        const [saved] = await conn.query("INSERT INTO job_stops (trip_id, stop_order, stop_type, address) VALUES (?, ?, 'return', ?)", [job.id, stops.length + 1, yard]);
        route.push({ key: String(saved.insertId) });
        await settleRoute(conn, job, [...points, { key: String(saved.insertId), kind: "return" }], route, lines);
      }
      notice = await noteToDriver(conn, { driverId: job.driver_id, tripId: job.id, body: `${job.trip_code}: bring "${line.description}" (refused at ${from}) back to the yard.` });
    }
    return { action: "goods_to_yard", notice, log: { description: line.description }, body: { message: "Decided: back to the yard." } };
  }

  if (!open) throw new Refused(409, "This job is closed. Book the goods again on a new job.");
  const place = placeOf(unloadAt);
  const target = !place && points.find(point => point.key === String(unloadAt));
  if (!place && (!target || DONE.includes(target.status) || target.kind === "return")) throw new Refused(400, "Choose where the goods go now: a later stop or a new address.", "unload_at");
  const key = place ? await insertStop(conn, job, points, route, place, "delivery") : target.key;
  if (route.findIndex(item => item.key === key) <= route.findIndex(item => item.key === line.unload_point)) throw new Refused(400, "Choose a stop after the one that refused the goods.", "unload_at");
  await conn.query("UPDATE job_goods SET refused_point=unload_point, unload_point=?, resolution=NULL, resolution_note=?, resolved_at=? WHERE id=?", [key, `Refused at ${from}, delivering again`, ukNowDateTimeKey(), line.id]);
  await settleRoute(conn, job, points, route, lines);
  const notice = await noteToDriver(conn, {
    driverId: job.driver_id, tripId: job.id, body: `${job.trip_code}: deliver "${line.description}" (refused at ${from}) to ${place ? String(place.address).trim() : target.label}. Please check your updated route.`
  });
  return { action: "goods_redeliver", notice, log: { description: line.description }, body: { message: "Decided: the driver delivers it on this trip." } };
});
