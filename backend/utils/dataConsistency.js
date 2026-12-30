// One-time tidy-ups that keep numbers consistent across pages. Safe to run on every start: each only
// touches rows that still need it.
//   1. Jobs with a typed client name but no customer account are linked to one (created if new), so the
//      Customers page counts their jobs and invoices.
//   2. Completed jobs without a cost-rate snapshot are frozen on today's rates, so their profit stops
//      changing whenever Settings change.
//   3. Four old sample alerts were saved in Hinglish. Everything on screen is UK English, so their text is corrected.
const db = require("../db/connection");
const { backfillCompletedSnapshots } = require("./jobCostSettings");

async function linkJobCustomers(conn = db) {
  const { matchCustomerByName } = require("../controllers/jobController");
  const [rows] = await conn.query(
    `SELECT id, client_name, client_phone FROM trips
     WHERE customer_id IS NULL AND client_name IS NOT NULL AND TRIM(client_name) NOT IN ('', 'Internal dispatch') AND deleted_at IS NULL`
  );
  let linked = 0;
  for (const row of rows) {
    const customerId = await matchCustomerByName(conn, row.client_name, { phone: row.client_phone });
    if (customerId) {
      await conn.query("UPDATE trips SET customer_id=? WHERE id=? AND customer_id IS NULL", [customerId, row.id]);
      linked += 1;
    }
  }
  return linked;
}

const SAMPLE_ALERT_TEXT = [
  ["%Rest-rule breach%", "%Leeds to London%", "A new driver must be confirmed for the Leeds to London trip after a rest-rule breach."],
  ["%LON-MAN lane%", "%ETA review%", "ETA review is required because of traffic load on the LON-MAN lane."],
  ["%Driver CPC renewal%", "%", "Release approval is on hold because Driver CPC renewal is pending."],
  ["%Billing release%", "%POD scan%", "Billing release is blocked because the POD scan is missing."]
];

async function correctSampleAlerts(conn = db) {
  const { ensureOfficeAlerts } = require("./officeAlerts");
  await ensureOfficeAlerts();
  let changed = 0;
  for (const [one, two, text] of SAMPLE_ALERT_TEXT) {
    for (const [table, column] of [["control_room_alerts", "description"], ["office_alerts", "body"]]) {
      const [result] = await conn.query(`UPDATE ${table} SET ${column}=? WHERE ${column} LIKE ? AND ${column} LIKE ? AND ${column} <> ?`, [text, one, two, text]);
      changed += result.affectedRows;
    }
  }
  return changed;
}

async function runDataConsistency() {
  const corrected = await correctSampleAlerts().catch(error => { console.error("[Data] Sample alert text:", error.message); return 0; });
  if (corrected) console.log(`[Data] Corrected the text of ${corrected} sample alert(s).`);
  const linked = await linkJobCustomers();
  const frozen = await backfillCompletedSnapshots(db);
  if (linked || frozen) console.log(`[Data] Linked ${linked} job(s) to customer accounts; froze cost rates on ${frozen} completed job(s).`);
  return { linked, frozen };
}

module.exports = { correctSampleAlerts, runDataConsistency, linkJobCustomers };
