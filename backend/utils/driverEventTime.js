// When a driver taps a step without signal, the phone sends it later with the UK time of the tap (occurredAt).
// Use that time when it is believable: not in the future, not over a day old, and not before the job's last
// recorded step. Anything else falls back to now, so a wrong phone clock can never break the history.
const { dateTimeKey, isDateTimeKey, ukNowDateTimeKey, wallMinutesBetween } = require("./jobDateTimes");

const MAX_AGE_MINS = 24 * 60;

function tapTimeKey(value, now = ukNowDateTimeKey()) {
  if (typeof value !== "string" || !isDateTimeKey(value)) return null;
  const at = dateTimeKey(value);
  const age = wallMinutesBetween(at, now);
  return age == null || age < 0 || age > MAX_AGE_MINS ? null : at;
}

async function jobEventTime(conn, req, jobId) {
  const now = ukNowDateTimeKey();
  const at = tapTimeKey(req.body?.occurredAt, now);
  if (!at) return now;
  const [[last]] = await conn.query(`SELECT MAX(created_at) AS last_at FROM driver_job_status_events WHERE trip_id=?`, [jobId]);
  const floor = dateTimeKey(last?.last_at);
  return floor && floor > at && floor <= now ? floor : at;
}

module.exports = { jobEventTime, tapTimeKey };
