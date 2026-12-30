// Who still has to be invoiced for completed jobs. A job with goods of several clients gets one invoice per client.
const db = require("../db/connection");
const { billingParties, ensureJobGoodsSchema, sameName } = require("./jobGoods");
const { BILLED_JOBS_SQL, ensureInvoiceTables } = require("./invoiceRules");
const { ukDateKey } = require("./maintenanceDates");
const { buildJobPoints } = require("./jobPunctuality");

const group = rows => rows.reduce((map, row) => map.set(Number(row.trip_id), [...(map.get(Number(row.trip_id)) || []), row]), new Map());

// trips: rows of completed jobs. Returns Map(trip id → [{ client, customerId, amount, goods, notDelivered, invoiceNo }]).
async function billingByTrip(trips, exceptInvoiceId = 0) {
  await ensureJobGoodsSchema();
  await ensureInvoiceTables();
  const ids = trips.map(trip => trip.id);
  if (!ids.length) return new Map();
  const [lineRows] = await db.query("SELECT * FROM job_goods WHERE trip_id IN (?) ORDER BY trip_id, line_no, id", [ids]);
  const lines = group(lineRows);
  const withGoods = [...lines.keys()];
  const stops = withGoods.length ? group((await db.query("SELECT * FROM job_stops WHERE trip_id IN (?) ORDER BY trip_id, stop_order", [withGoods]))[0]) : new Map();
  const [invoiceRows] = await db.query(`SELECT b.* FROM ${BILLED_JOBS_SQL} b WHERE b.id<>? AND b.trip_id IN (?)`, [Number(exceptInvoiceId) || 0, ids]);
  const invoices = group(invoiceRows);
  return new Map(trips.map(trip => {
    const goods = lines.get(Number(trip.id)) || [];
    const parties = billingParties(trip, goods, goods.length ? buildJobPoints(trip, stops.get(Number(trip.id)) || []) : []);
    const made = invoices.get(Number(trip.id)) || [];
    return [Number(trip.id), parties.map(party => {
      // One client on the job: any invoice for the job is theirs, however the name was typed.
      const invoice = parties.length === 1 ? made[0] : made.find(row => sameName(row.client_name, party.client));
      return { ...party, invoiceId: invoice?.id || null, invoiceNo: invoice?.invoice_no || null };
    })];
  }));
}

const JOB_FIELDS = `t.id, t.trip_code, t.client_name, t.customer_id, t.freight_amount_gbp, t.dispatch_status, t.pickup_address, t.drop_address,
  t.primary_drop_type, t.primary_drop_status, t.driver_job_status, t.actual_departure`;

// The day the last delivery of a job was finished: the supply date of its invoice.
const DELIVERED_SQL = `DATE_FORMAT(GREATEST(COALESCE(t.primary_drop_completed_at, '1970-01-01 00:00:00'),
    COALESCE((SELECT MAX(COALESCE(s.actual_departure, s.actual_arrival)) FROM job_stops s WHERE s.trip_id=t.id AND s.stop_type='delivery'), '1970-01-01 00:00:00')), '%Y-%m-%d') AS delivered_on,
  DATE_FORMAT(COALESCE(t.actual_arrival, t.calculated_unload_end, t.eta, t.planned_departure, t.created_at), '%Y-%m-%d') AS planned_on`;
// Older jobs have no finished time: then the planned day, never a day in the future.
const deliveredOn = trip => {
  const day = trip.delivered_on > "1970-01-01" ? trip.delivered_on : trip.planned_on || ukDateKey();
  return day < ukDateKey() ? day : ukDateKey();
};

const place = (hub, address) => {
  const text = String(address || "").trim();
  return hub || text.toUpperCase().match(/\b([A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2})\b/)?.[1] || text.split(",")[0].trim();
};
const laneOf = trip => { const from = place(trip.origin_hub, trip.pickup_address), to = place(trip.destination_hub, trip.drop_address); return from && to ? `${from} to ${to}` : ""; };

// Completed jobs with everything an invoice needs. where: extra SQL on t.
async function completedJobs(where = "", params = []) {
  const [rows] = await db.query(
    `SELECT ${JOB_FIELDS}, t.pod_status, t.reference, r.origin_hub, r.destination_hub, ${DELIVERED_SQL}
     FROM trips t LEFT JOIN routes r ON r.id=t.route_id
     WHERE t.deleted_at IS NULL AND t.dispatch_status='completed' ${where} ORDER BY t.id DESC`, params);
  return rows;
}

// Delivered work without an invoice, one row per client of a job.
async function jobsToInvoice(where, params) {
  const jobs = await completedJobs(where, params);
  const parties = await billingByTrip(jobs);
  return jobs.flatMap(trip => {
    const all = parties.get(Number(trip.id));
    return all.filter(party => !party.invoiceNo && (party.goods.length || !party.notDelivered.length)).map(party => ({
      tripId: trip.id, code: trip.trip_code, client: party.client, customerId: party.customerId, amount: party.amount, clientsOnJob: all.length,
      goods: party.goods.join(", "), deliveredOn: deliveredOn(trip), lane: laneOf(trip), reference: trip.reference || "", podStatus: trip.pod_status
    }));
  });
}

module.exports = { JOB_FIELDS, billingByTrip, completedJobs, deliveredOn, jobsToInvoice, laneOf };
