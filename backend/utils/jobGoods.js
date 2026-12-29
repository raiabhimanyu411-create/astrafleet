// Goods on a job: what is loaded where, unloaded where, for which client and at what price.
// One line is enough for a simple A to B job. Points are "pickup", "drop-1" or a job_stops id, like everywhere else.
// Jobs saved before goods lines existed have none: they keep working from the load description and stop types.
const db = require("../db/connection");

let schemaReady = null;

async function addColumn(table, column, definition) {
  const [rows] = await db.query(`SHOW COLUMNS FROM ${table} LIKE ?`, [column]);
  if (rows.length) return;
  try {
    await db.query(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  } catch (error) {
    if (error.code !== "ER_DUP_FIELDNAME") throw error;
  }
}

function ensureJobGoodsSchema() {
  schemaReady ||= (async () => {
    await db.query(
      `CREATE TABLE IF NOT EXISTS job_goods (
        id INT AUTO_INCREMENT PRIMARY KEY,
        trip_id INT NOT NULL,
        line_no INT NOT NULL DEFAULT 1,
        description VARCHAR(255) NOT NULL,
        pallets DECIMAL(6,1) DEFAULT NULL,
        weight_kg DECIMAL(10,2) DEFAULT NULL,
        load_point VARCHAR(40) NOT NULL DEFAULT 'pickup',
        unload_point VARCHAR(40) NOT NULL DEFAULT 'drop-1',
        customer_id INT DEFAULT NULL,
        client_name VARCHAR(160) DEFAULT NULL,
        price_gbp DECIMAL(10,2) DEFAULT NULL,
        resolution ENUM('yard','redeliver') DEFAULT NULL,
        resolution_note VARCHAR(255) DEFAULT NULL,
        resolved_at DATETIME DEFAULT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_job_goods_trip (trip_id),
        CONSTRAINT fk_job_goods_trip FOREIGN KEY (trip_id) REFERENCES trips (id) ON DELETE CASCADE
      ) ENGINE=InnoDB`
    );
    await db.query(
      `CREATE TABLE IF NOT EXISTS job_handovers (
        id INT AUTO_INCREMENT PRIMARY KEY,
        trip_id INT NOT NULL,
        from_driver_id INT DEFAULT NULL,
        to_driver_id INT DEFAULT NULL,
        changes TEXT NOT NULL,
        reason TEXT NOT NULL,
        meeting_place VARCHAR(255) DEFAULT NULL,
        changed_by VARCHAR(160) DEFAULT NULL,
        created_at DATETIME NOT NULL,
        accepted_at DATETIME DEFAULT NULL,
        INDEX idx_job_handovers_trip (trip_id),
        CONSTRAINT fk_job_handovers_trip FOREIGN KEY (trip_id) REFERENCES trips (id) ON DELETE CASCADE
      ) ENGINE=InnoDB`
    );
    // "pickup" when goods are only loaded at the first stop, nothing delivered there.
    await addColumn("trips", "primary_drop_type", "VARCHAR(20) DEFAULT NULL");
    // Drive time and distance of every leg, from the last route estimate: [{ mins, km }].
    await addColumn("trips", "estimated_legs_json", "TEXT DEFAULT NULL");
    await addColumn("trailers", "pallet_spaces", "INT DEFAULT NULL");
    // Loaded although the drop at the same stop was refused.
    await addColumn("job_goods", "loaded_anyway", "TINYINT(1) NOT NULL DEFAULT 0");
    // The drop that refused the goods, when they are delivered somewhere else on the same trip.
    await addColumn("job_goods", "refused_point", "VARCHAR(40) DEFAULT NULL");
    const [columns] = await db.query("SHOW COLUMNS FROM job_stops LIKE 'stop_type'");
    if (columns[0]?.Type && !/'return'/.test(columns[0].Type)) {
      await db.query("ALTER TABLE job_stops MODIFY stop_type ENUM('pickup','delivery','waypoint','return') NOT NULL DEFAULT 'delivery'");
    }
  })().catch(error => {
    schemaReady = null;
    throw error;
  });
  return schemaReady;
}

const group = rows => rows.reduce((map, row) => map.set(Number(row.trip_id), [...(map.get(Number(row.trip_id)) || []), row]), new Map());

async function goodsByTrip(conn, tripIds) {
  if (!tripIds.length) return new Map();
  const [rows] = await conn.query("SELECT * FROM job_goods WHERE trip_id IN (?) ORDER BY trip_id, line_no, id", [tripIds]);
  return group(rows);
}

const positive = (value, max) => {
  if (value === "" || value == null) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 && number <= max ? number : NaN;
};

// Checks the goods lines of a job form. `order` is the list of point keys in driving order.
// Returns { error } or { lines }, with empty lines dropped.
function readGoodsLines(goods, order, kinds = {}) {
  if (!Array.isArray(goods)) return { error: "Goods must be a list." };
  const lines = [];
  for (const [index, line] of goods.entries()) {
    const description = String(line?.description || "").trim();
    const rest = [line?.pallets, line?.weight_kg, line?.price_gbp, line?.client_name].some(value => String(value ?? "").trim() !== "");
    const name = goods.length > 1 ? `Goods line ${index + 1}` : "Goods";
    if (!description) {
      if (rest || goods.length === 1) return { error: `${name}: enter what the goods are.` };
      continue;
    }
    if (description.length > 255) return { error: `${name}: the description is too long (at most 255 characters).` };
    const pallets = positive(line.pallets, 999);
    const weight = positive(line.weight_kg, 100000);
    const price = positive(line.price_gbp, 1000000);
    if (Number.isNaN(pallets)) return { error: `${name}: pallets must be a number of zero or more.` };
    if (Number.isNaN(weight)) return { error: `${name}: weight must be a number of kg, at most 100,000.` };
    if (Number.isNaN(price)) return { error: `${name}: price must be zero or more.` };
    const loadPoint = String(line.load_point || "pickup");
    const unloadPoint = String(line.unload_point || "drop-1");
    const from = order.indexOf(loadPoint);
    const to = order.indexOf(unloadPoint);
    if (from < 0) return { error: `${name}: choose where the goods are loaded.` };
    if (to < 0) return { error: `${name}: choose where the goods are unloaded.` };
    if (to <= from) return { error: `${name}: the goods must be unloaded at a later stop than where they are loaded.` };
    if (["return", "waypoint"].includes(kinds[loadPoint])) return { error: `${name}: goods cannot be loaded at the way back to the yard or at a waypoint.` };
    lines.push({
      id: Number(line.id) || null, description, pallets, weight_kg: weight, price_gbp: price,
      load_point: loadPoint, unload_point: unloadPoint,
      customer_id: Number(line.customer_id) || null, client_name: String(line.client_name || "").trim() || null
    });
  }
  if (!lines.length) return { error: "Enter at least one goods line." };
  return { lines };
}

// "12 pallets of tiles, Steel (3 pallets)": the text every page and the driver app already show for the load.
function goodsText(lines) {
  return [...new Set(lines.map(line => (Number(line.pallets) > 0 && !/pallet/i.test(line.description)
    ? `${line.description} (${Number(line.pallets)} pallet${Number(line.pallets) === 1 ? "" : "s"})` : line.description)))].join(", ");
}

// Freight of the job when at least one line has a price, else null (the freight box is used).
function goodsFreight(lines) {
  if (!lines.some(line => line.price_gbp != null)) return null;
  return Math.round(lines.reduce((sum, line) => sum + Number(line.price_gbp || 0), 0) * 100) / 100;
}

// What a stop is, from the goods: only loaded there = pickup, anything unloaded = delivery, no goods = unchanged.
function stopTypeFromGoods(key, current, lines) {
  if (current === "return") return "return";
  if (lines.some(line => line.unload_point === key || line.refused_point === key)) return "delivery";
  if (lines.some(line => line.load_point === key)) return "pickup";
  return current || "delivery";
}

// What happens at a place: "load", "unload", "both", or null when no goods line names it. Decides how long the truck stays.
function workAt(key, lines) {
  const on = lines.some(line => line.load_point === key), off = lines.some(line => line.unload_point === key);
  return on && off ? "both" : on ? "load" : off ? "unload" : null;
}

// The most pallets and kg on the truck at any moment of the trip.
function mostOnBoard(lines, order) {
  let pallets = 0, weight = 0, mostPallets = 0, mostWeight = 0;
  for (const key of order) {
    for (const line of lines) if (line.unload_point === key) { pallets -= Number(line.pallets || 0); weight -= Number(line.weight_kg || 0); }
    for (const line of lines) if (line.load_point === key) { pallets += Number(line.pallets || 0); weight += Number(line.weight_kg || 0); }
    mostPallets = Math.max(mostPallets, pallets);
    mostWeight = Math.max(mostWeight, weight);
  }
  return { pallets: Math.round(mostPallets * 10) / 10, weightKg: Math.round(mostWeight) };
}

const GOODS_STATE = {
  waiting: ["Not loaded yet", "neutral"], on_board: ["On the truck", "warning"], delivered: ["Delivered", "success"],
  not_collected: ["Not collected", "danger"], refused: ["Not delivered: decide what happens", "danger"],
  to_yard: ["Coming back to the yard", "warning"], at_yard: ["Back at the yard", "neutral"], rebooked: ["Booked again", "neutral"]
};

// Where each goods line is now, from what the driver recorded at its two points.
function goodsState(line, points, dispatchStatus) {
  const from = points.find(point => point.key === line.load_point);
  const to = points.find(point => point.key === line.unload_point);
  const over = ["completed", "blocked", "failed", "cancelled"].includes(dispatchStatus);
  if (line.resolution === "redeliver" && to?.status !== "completed" && (over || to?.status === "skipped")) return "rebooked";
  if (from?.status === "skipped") { if (!Number(line.loaded_anyway)) return "not_collected"; }
  else if (from?.status !== "completed") return "waiting";
  if (to?.status === "completed" || (to?.kind === "return" && dispatchStatus === "completed")) return "delivered";
  if (to?.status === "skipped") {
    if (line.resolution === "yard") return points.some(point => point.kind === "return" && point.status === "completed") || over ? "at_yard" : "to_yard";
    return "refused";
  }
  return "on_board";
}

// Goods lines for the office screens.
function describeGoods(lines, points, { dispatchStatus, jobClient } = {}) {
  const label = key => points.find(point => point.key === key)?.label || "Removed stop";
  return lines.map(line => {
    const state = goodsState(line, points, dispatchStatus);
    return {
      id: line.id, description: line.description,
      pallets: line.pallets == null ? null : Number(line.pallets), weightKg: line.weight_kg == null ? null : Number(line.weight_kg),
      loadPoint: line.load_point, loadLabel: label(line.load_point), unloadPoint: line.unload_point, unloadLabel: label(line.unload_point),
      refusedPoint: line.refused_point || null, refusedLabel: line.refused_point ? label(line.refused_point) : "",
      customerId: line.customer_id, client: line.client_name || jobClient || "—", clientName: line.client_name || "",
      priceValue: line.price_gbp == null ? null : Number(line.price_gbp),
      state, stateLabel: GOODS_STATE[state][0], stateTone: GOODS_STATE[state][1],
      resolution: line.resolution || null, resolutionNote: line.resolution_note || ""
    };
  });
}

// The same lines for the driver: no client and no price, ever.
function goodsForDriver(lines, key) {
  const pick = field => lines.filter(line => line[field] === key).map(line => ({
    id: line.id, description: line.description, pallets: line.pallets == null ? null : Number(line.pallets), weightKg: line.weight_kg == null ? null : Number(line.weight_kg)
  }));
  return { unload: pick("unload_point"), load: pick("load_point") };
}

const sameName = (a, b) => String(a || "").trim().replace(/\s+/g, " ").toLowerCase() === String(b || "").trim().replace(/\s+/g, " ").toLowerCase();

// Who is billed for a job: one entry per client, with the sum of their goods lines.
// Goods that were not delivered are left out of the sum and named, so the office decides about them.
function billingParties(trip, lines, points = []) {
  const jobClient = trip.client_name || "";
  if (!lines.length) return [{ client: jobClient, customerId: trip.customer_id || null, amount: trip.freight_amount_gbp == null ? null : Number(trip.freight_amount_gbp), goods: [], notDelivered: [] }];
  const parties = [];
  for (const line of lines) {
    const client = line.client_name || jobClient;
    let party = parties.find(item => sameName(item.client, client));
    if (!party) parties.push(party = { client, customerId: line.client_name ? line.customer_id || null : trip.customer_id || null, amount: null, goods: [], notDelivered: [] });
    const undelivered = points.length && ["refused", "to_yard", "at_yard", "rebooked", "not_collected"].includes(goodsState(line, points, trip.dispatch_status));
    party[undelivered ? "notDelivered" : "goods"].push(line.description);
    if (!undelivered && line.price_gbp != null) party.amount = Math.round((Number(party.amount || 0) + Number(line.price_gbp)) * 100) / 100;
  }
  if (parties.length === 1 && !lines.some(line => line.price_gbp != null)) parties[0].amount = trip.freight_amount_gbp == null ? null : Number(trip.freight_amount_gbp);
  return parties;
}

// Changes of driver, truck or trailer after a job started.
async function handoversByTrip(conn, tripIds) {
  if (!tripIds.length) return new Map();
  const [rows] = await conn.query("SELECT * FROM job_handovers WHERE trip_id IN (?) ORDER BY created_at, id", [tripIds]);
  return group(rows);
}

module.exports = {
  billingParties, describeGoods, ensureJobGoodsSchema, goodsByTrip, goodsForDriver, goodsFreight, goodsState, goodsText,
  handoversByTrip, mostOnBoard, readGoodsLines, sameName, stopTypeFromGoods, workAt
};
