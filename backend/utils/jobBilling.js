// Who still has to be invoiced for completed jobs. A job with goods of several clients gets one invoice per client.
const db = require("../db/connection");
const { billingParties, ensureJobGoodsSchema, sameName } = require("./jobGoods");
const { buildJobPoints } = require("./jobPunctuality");

const group = rows => rows.reduce((map, row) => map.set(Number(row.trip_id), [...(map.get(Number(row.trip_id)) || []), row]), new Map());

// trips: rows of completed jobs. Returns Map(trip id → [{ client, customerId, amount, goods, notDelivered, invoiceNo }]).
async function billingByTrip(trips, exceptInvoiceId = 0) {
  await ensureJobGoodsSchema();
  const ids = trips.map(trip => trip.id);
  if (!ids.length) return new Map();
  const [lineRows] = await db.query("SELECT * FROM job_goods WHERE trip_id IN (?) ORDER BY trip_id, line_no, id", [ids]);
  const lines = group(lineRows);
  const withGoods = [...lines.keys()];
  const stops = withGoods.length ? group((await db.query("SELECT * FROM job_stops WHERE trip_id IN (?) ORDER BY trip_id, stop_order", [withGoods]))[0]) : new Map();
  const [invoiceRows] = await db.query("SELECT id, trip_id, invoice_no, client_name FROM invoices WHERE deleted_at IS NULL AND id<>? AND trip_id IN (?)", [Number(exceptInvoiceId) || 0, ids]);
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

module.exports = { JOB_FIELDS, billingByTrip };
