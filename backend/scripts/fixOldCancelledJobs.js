// One-time fix for jobs cancelled before 27 Dec 2026.
//
// Back then "Cancel job" (Job page) and "Block" (Jobs list) both called the same code, which set the job
// to "blocked" and wrote an activity row saying "delete" although the job was kept. Result: cancelled jobs
// showed as Blocked and counted in Dispatch Issues, the bell said "deleted job", and Activity offered a
// Restore that failed. The old rows cannot tell a cancel from a Jobs-list block, so check the list first.
//
//   node scripts/fixOldCancelledJobs.js                          → dry run: lists the jobs, changes nothing
//   node scripts/fixOldCancelledJobs.js --apply                  → every listed job becomes Cancelled
//   node scripts/fixOldCancelledJobs.js --apply --keep-blocked=TRP-0012,TRP-0031
//                                                                → those stay Blocked (they were real blocks)
//
// For every listed job (cancelled or kept blocked) a new activity row is added that corrects the old
// "delete" row, so the "deleted job" notification and the Restore button go away. The old row is never
// edited: the activity log is a tamper-evident chain.
//
// Skipped: jobs that are really deleted now, jobs deleted and restored since, jobs whose status was
// changed again after the old row (their current status is not from the cancel), and rows already fixed.
const db = require("../db/connection");
const { logActivity } = require("../utils/auditLogger");

const APPLY = process.argv.includes("--apply");
const keepArg = process.argv.find(arg => arg.startsWith("--keep-blocked="));
const KEEP_BLOCKED = new Set((keepArg ? keepArg.slice("--keep-blocked=".length) : "")
  .split(",").map(code => code.trim().toUpperCase()).filter(Boolean));

const SCRIPT_REQ = { headers: { "user-agent": "scripts/fixOldCancelledJobs.js" }, ip: null };
const SCRIPT_ACTOR = { id: null, name: "Data fix (old cancelled jobs)", role: "system" };

async function findCandidates() {
  const [rows] = await db.query(
    `SELECT l.id AS log_id, l.entity_id, l.reason, l.reason_category, l.actor_name, l.created_at,
            t.id AS trip_id, t.trip_code, t.dispatch_status, t.deleted_at, t.cancellation_reason,
            EXISTS (SELECT 1 FROM activity_logs r WHERE r.action_key='restore' AND r.entity_id=l.entity_id
                      AND r.entity_type IN ('job','trip') AND r.id > l.id) AS restored_later,
            EXISTS (SELECT 1 FROM activity_logs s WHERE s.action_key='status_update' AND s.entity_id=l.entity_id
                      AND s.entity_type IN ('job','trip') AND s.id > l.id
                      AND JSON_EXTRACT(s.details, '$.correctsLogId') IS NULL) AS status_changed_later,
            EXISTS (SELECT 1 FROM activity_logs f WHERE f.action_key='status_update' AND f.entity_id=l.entity_id
                      AND CAST(JSON_UNQUOTE(JSON_EXTRACT(f.details, '$.correctsLogId')) AS UNSIGNED) = l.id) AS already_fixed
     FROM activity_logs l
     JOIN trips t ON t.id = CAST(l.entity_id AS UNSIGNED)
     WHERE l.action_key='delete' AND l.entity_type IN ('job','trip')
     ORDER BY l.id`
  );
  const list = [];
  const skipped = [];
  for (const row of rows) {
    const why = row.already_fixed ? "already fixed"
      : row.deleted_at ? "really deleted now"
      : row.restored_later ? "was deleted and restored (a real delete)"
      : null;
    if (why) { skipped.push({ ...row, why }); continue; }
    // Status changed after the old row (reset to planned, completed...): only the log needs correcting.
    const setStatus = row.dispatch_status === "blocked" && !row.status_changed_later;
    list.push({ ...row, setStatus });
  }
  return { list, skipped };
}

async function main() {
  const [[{ name }]] = await db.query("SELECT DATABASE() AS name");
  console.log(`Database: ${name}${APPLY ? "" : "   (dry run, nothing is changed — add --apply to fix)"}\n`);

  const { list, skipped } = await findCandidates();
  const unknownKeep = [...KEEP_BLOCKED].filter(code => !list.some(row => String(row.trip_code).toUpperCase() === code));
  if (unknownKeep.length) {
    console.log(`Not in the list below, check the job code: ${unknownKeep.join(", ")}`);
    process.exitCode = 1;
    return;
  }

  if (!list.length) console.log("No old cancelled jobs to fix.");
  for (const row of list) {
    const keep = KEEP_BLOCKED.has(String(row.trip_code).toUpperCase());
    const action = !row.setStatus ? `status stays ${row.dispatch_status} (changed later), only the log is corrected`
      : keep ? "stays Blocked (--keep-blocked), log corrected"
      : "Blocked → Cancelled, log corrected";
    console.log(`${row.trip_code}  ${String(row.created_at).slice(0, 16)}  by ${row.actor_name || "?"}`);
    console.log(`    reason: ${row.reason || row.cancellation_reason || "—"}`);
    console.log(`    ${action}`);
  }
  if (skipped.length) {
    console.log(`\nSkipped ${skipped.length}:`);
    for (const row of skipped) console.log(`  ${row.trip_code}: ${row.why}`);
  }
  if (!APPLY || !list.length) return;

  let fixed = 0;
  for (const row of list) {
    const keep = KEEP_BLOCKED.has(String(row.trip_code).toUpperCase());
    const toCancelled = row.setStatus && !keep;
    if (toCancelled) {
      await db.query(
        "UPDATE trips SET dispatch_status='cancelled' WHERE id=? AND dispatch_status='blocked' AND deleted_at IS NULL",
        [row.trip_id]
      );
    }
    await logActivity(SCRIPT_REQ, {
      actor: SCRIPT_ACTOR,
      module: "jobs",
      action: "status_update",
      entityType: "job",
      entityId: row.trip_id,
      entityLabel: row.trip_code,
      reason: `Data fix: activity #${row.log_id} said "delete" but the job was ${keep ? "blocked" : "cancelled"}, not deleted.`,
      details: {
        correctsLogId: String(row.log_id),
        status: toCancelled ? "cancelled" : row.dispatch_status,
        from: row.dispatch_status,
        via: "data-fix"
      }
    });
    // logActivity never throws (a failed audit row must not break a request), so check it was written.
    const [[written]] = await db.query(
      `SELECT id FROM activity_logs WHERE action_key='status_update' AND entity_id=?
         AND CAST(JSON_UNQUOTE(JSON_EXTRACT(details, '$.correctsLogId')) AS UNSIGNED) = ?`,
      [String(row.trip_id), Number(row.log_id)]
    );
    if (!written) {
      console.error(`\nStopped: could not write the correction for ${row.trip_code}. Fixed so far: ${fixed}.`);
      process.exitCode = 1;
      return;
    }
    fixed += 1;
  }
  console.log(`\nDone: ${fixed} job${fixed === 1 ? "" : "s"} fixed. Running the script again finds nothing new.`);
}

main()
  .catch((error) => { console.error("Failed:", error.message); process.exitCode = 1; })
  .finally(() => db.end && db.end());
