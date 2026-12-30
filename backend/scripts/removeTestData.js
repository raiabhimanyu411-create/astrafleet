// Remove the driver-app test data from a database.
//   node scripts/removeTestData.js            → dry run: lists what would be deleted, changes nothing
//   node scripts/removeTestData.js --apply    → deletes it, all in one transaction (all or nothing)
//
// What counts as test data (change with the options below):
//   jobs       trip code starts with   --job-prefix=TEST-DRIVER-APP-
//   customers  company name is exactly --customer="TEST CUSTOMER - DO NOT INVOICE"
//   vehicles   registration starts with --vehicle-prefix=TEST
// Jobs for the test customer are test data too. A real job (not matching the job prefix, not for the
// test customer) that uses a test vehicle stops the script: reassign or delete that job by hand first.
//
// Rows that point at these jobs, vehicles or customers (stops, POD, events, invoices, alerts,
// maintenance, VOR history ...) are found from the database itself and deleted with them.
// The activity log is never touched: it is a tamper-evident chain, and it should show the clean-up.
const db = require("../db/connection");

const option = (name, fallback) => {
  const hit = process.argv.find(arg => arg.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const APPLY = process.argv.includes("--apply");
const JOB_PREFIX = option("job-prefix", "TEST-DRIVER-APP-");
const CUSTOMER = option("customer", "TEST CUSTOMER - DO NOT INVOICE");
const VEHICLE_PREFIX = option("vehicle-prefix", "TEST");
const MAX_JOBS = 50; // a safety stop: this is a clean-up, not a bulk delete
const NEVER_TOUCH = new Set(["activity_logs", "user_sessions", "user_active_slots"]);

const like = prefix => `${prefix.replace(/[\\%_]/g, ch => `\\${ch}`)}%`;
const list = ids => (ids.length ? ids : [0]);

async function columnsByTable(conn) {
  const [rows] = await conn.query(
    `SELECT TABLE_NAME AS t, COLUMN_NAME AS c FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE()`
  );
  const map = new Map();
  for (const { t, c } of rows) {
    if (!map.has(t)) map.set(t, new Set());
    map.get(t).add(c);
  }
  return map;
}

async function main() {
  const conn = await db.getConnection();
  try {
    const [[{ dbName }]] = await conn.query("SELECT DATABASE() AS dbName");
    console.log(`Database: ${dbName}   Mode: ${APPLY ? "APPLY (deleting)" : "DRY RUN (nothing is changed)"}`);
    console.log(`Looking for: jobs "${JOB_PREFIX}…", customer "${CUSTOMER}", vehicles "${VEHICLE_PREFIX}…"\n`);

    const [customers] = await conn.query(`SELECT id, company_name FROM customers WHERE company_name = ?`, [CUSTOMER]);
    const [vehicles] = await conn.query(`SELECT id, registration_number, status FROM vehicles WHERE registration_number LIKE ?`, [like(VEHICLE_PREFIX)]);
    const customerIds = customers.map(row => row.id);
    const vehicleIds = vehicles.map(row => row.id);

    const [trips] = await conn.query(
      `SELECT id, trip_code, client_name, customer_id, vehicle_id, dispatch_status, deleted_at
       FROM trips
       WHERE trip_code LIKE ? OR customer_id IN (?) OR vehicle_id IN (?)`,
      [like(JOB_PREFIX), list(customerIds), list(vehicleIds)]
    );
    const isTestTrip = trip => String(trip.trip_code || "").startsWith(JOB_PREFIX) || customerIds.includes(trip.customer_id);
    const testTrips = trips.filter(isTestTrip);
    const realTripsOnTestVehicle = trips.filter(trip => !isTestTrip(trip));
    const tripIds = testTrips.map(trip => trip.id);

    console.log(`Customers (${customers.length}):`);
    customers.forEach(row => console.log(`  #${row.id} ${row.company_name}`));
    console.log(`Vehicles (${vehicles.length}):`);
    vehicles.forEach(row => console.log(`  #${row.id} ${row.registration_number} (${row.status})`));
    console.log(`Jobs (${testTrips.length}):`);
    testTrips.forEach(row => console.log(`  #${row.id} ${row.trip_code} · ${row.client_name || "—"} · ${row.dispatch_status}${row.deleted_at ? " · already in bin" : ""}`));

    if (realTripsOnTestVehicle.length) {
      console.log("\nSTOP: these jobs are not test jobs but use a test vehicle. Reassign or delete them first:");
      realTripsOnTestVehicle.forEach(row => console.log(`  #${row.id} ${row.trip_code} · ${row.client_name || "—"}`));
      process.exitCode = 1;
      return;
    }
    if (testTrips.length > MAX_JOBS) {
      console.log(`\nSTOP: ${testTrips.length} jobs matched, more than the safety limit of ${MAX_JOBS}. Check the options.`);
      process.exitCode = 1;
      return;
    }
    if (!customers.length && !vehicles.length && !testTrips.length) {
      console.log("\nNothing to remove.");
      return;
    }

    // Every other table that points at these rows, found from the live schema.
    const tables = await columnsByTable(conn);
    const plan = [];
    for (const [table, cols] of tables) {
      if (NEVER_TOUCH.has(table) || ["trips", "vehicles", "customers"].includes(table)) continue;
      const where = [];
      const params = [];
      if (cols.has("trip_id") && tripIds.length) { where.push("trip_id IN (?)"); params.push(tripIds); }
      if (cols.has("vehicle_id") && vehicleIds.length) { where.push("vehicle_id IN (?)"); params.push(vehicleIds); }
      if (cols.has("customer_id") && customerIds.length) { where.push("customer_id IN (?)"); params.push(customerIds); }
      if (cols.has("asset_type") && cols.has("asset_id") && vehicleIds.length) {
        where.push("(asset_type = 'vehicle' AND asset_id IN (?))"); params.push(vehicleIds);
      }
      if (table === "invoices" && cols.has("customer_name")) { where.push("customer_name = ?"); params.push(CUSTOMER); }
      if (!where.length) continue;
      const sqlWhere = where.join(" OR ");
      const [[{ n }]] = await conn.query(`SELECT COUNT(*) AS n FROM \`${table}\` WHERE ${sqlWhere}`, params);
      if (n > 0) plan.push({ table, sqlWhere, params, n });
    }
    const [[{ n: driversUsing }]] = await conn.query(
      `SELECT COUNT(*) AS n FROM drivers WHERE assigned_vehicle_id IN (?)`, [list(vehicleIds)]
    );

    console.log("\nLinked rows that go with them:");
    plan.forEach(item => console.log(`  ${item.table.padEnd(32)} ${item.n}`));
    if (driversUsing) console.log(`  drivers (default truck cleared)   ${driversUsing}`);
    if (!plan.length && !driversUsing) console.log("  none");

    if (!APPLY) {
      console.log("\nDry run only. Take a database backup, then run again with --apply to delete.");
      return;
    }

    await conn.beginTransaction();
    try {
      // Child rows can point at each other; retry the ones a foreign key holds back until none is left.
      let pending = plan;
      for (let round = 0; pending.length && round < 5; round += 1) {
        const held = [];
        for (const item of pending) {
          try {
            await conn.query(`DELETE FROM \`${item.table}\` WHERE ${item.sqlWhere}`, item.params);
          } catch (error) {
            if (error.code !== "ER_ROW_IS_REFERENCED_2") throw error;
            held.push(item);
          }
        }
        pending = held;
      }
      if (pending.length) throw new Error(`Could not delete from: ${pending.map(item => item.table).join(", ")}`);
      if (driversUsing) await conn.query(`UPDATE drivers SET assigned_vehicle_id = NULL WHERE assigned_vehicle_id IN (?)`, [vehicleIds]);
      if (tripIds.length) await conn.query(`DELETE FROM trips WHERE id IN (?)`, [tripIds]);
      if (vehicleIds.length) await conn.query(`DELETE FROM vehicles WHERE id IN (?)`, [vehicleIds]);
      if (customerIds.length) await conn.query(`DELETE FROM customers WHERE id IN (?)`, [customerIds]);
      await conn.commit();
    } catch (error) {
      await conn.rollback();
      throw error;
    }
    console.log(`\nDeleted ${testTrips.length} jobs, ${vehicles.length} vehicles, ${customers.length} customers and their linked rows.`);
  } finally {
    conn.release();
  }
}

main()
  .catch(error => {
    console.error(`Failed, nothing was changed: ${error.message}`);
    process.exitCode = 1;
  })
  .finally(() => db.end());
