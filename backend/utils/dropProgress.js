// What the driver did at every point of a job, for the expanded panel on the jobs list: a status and POD per
// stop, and one timeline. Built only from what the driver app already saves, so it also covers past jobs.
const db = require("../db/connection");
const { dateTimeKey, fmtUkDateTime } = require("./jobDateTimes");

const LABELS = {
  pickup: { pending: "Pending", arrived: "Arrived", completed: "Collected", skipped: "Not collected" },
  drop: { pending: "Pending", arrived: "Arrived", completed: "Delivered", skipped: "Not delivered" },
  other: { pending: "Pending", arrived: "Arrived", completed: "Completed", skipped: "Skipped" }
};
const TONES = { pending: "neutral", arrived: "warning", completed: "success", skipped: "danger" };
// Reasons the driver endpoints write on a job status event when a drop changes it. The drop has its own entry here.
const DROP_EVENT_REASON = /^Drop \d+ (delivered\.$|completed; moving to next drop\.$|not delivered: )/;

// trip id → Map(drop key → outcome). Says whether a signature / photo exists, never loads the images.
async function loadDropOutcomesByTrip(tripIds) {
  const byTrip = new Map();
  if (!tripIds.length) return byTrip;
  try {
    const [rows] = await db.query(
      `SELECT trip_id, drop_key, outcome, notes, recorded_at,
              signature_data IS NOT NULL AS has_signature, photo_data IS NOT NULL AS has_photo
       FROM job_drop_outcomes WHERE trip_id IN (?)`,
      [tripIds]
    );
    for (const row of rows) {
      if (!byTrip.has(row.trip_id)) byTrip.set(row.trip_id, new Map());
      byTrip.get(row.trip_id).set(String(row.drop_key), row);
    }
  } catch (error) {
    // The table is created by the first drop the driver app closes.
    if (error.code !== "ER_NO_SUCH_TABLE") console.error("[Drop progress] Skipped:", error.message);
  }
  return byTrip;
}

// One entry per point of buildJobPoints(), in route order.
function describeStops(trip, points, stops = [], outcomes = new Map()) {
  const stopTypes = new Map(stops.map(stop => [String(stop.id), stop.stop_type]));
  return points.map(point => {
    // Older apps fail the whole job at once and leave its open drops as they were.
    const failedWithJob = trip.driver_job_status === "failed_delivery" && point.kind === "drop" && ["pending", "arrived"].includes(point.status);
    const status = failedWithJob ? "skipped" : point.status;
    const row = outcomes.get(point.key);
    const outcome = row && ((row.outcome === "delivered" && status === "completed") || (row.outcome === "failed" && status === "skipped")) ? row : null;
    const words = point.kind === "pickup" || stopTypes.get(point.key) === "pickup" ? LABELS.pickup : point.kind === "drop" ? LABELS.drop : LABELS.other;
    const closedAt = outcome ? dateTimeKey(outcome.recorded_at) : point.actualDeparture;
    return {
      key: point.key,
      label: point.label,
      kind: point.kind,
      status,
      statusLabel: words[status] || words.pending,
      tone: TONES[status] || "neutral",
      reason: status !== "skipped" ? "" : (outcome?.notes || (failedWithJob && trip.failed_delivery_reason) || ""),
      notes: status === "completed" ? outcome?.notes || "" : "",
      arrivedAtRaw: point.actualArrival || "",
      closedAtRaw: ["completed", "skipped"].includes(status) && !failedWithJob ? closedAt || "" : "",
      failedWithJob,
      hasSignature: Boolean(Number(outcome?.has_signature || 0)),
      hasPhoto: Boolean(Number(outcome?.has_photo || 0))
    };
  });
}

// Merges the job status events with an arrived / delivered / not delivered entry for every drop, in time order.
// events: [{ id, status, label, tone, reason, source, driverName, at, atRaw }], already in time order.
function buildDriverTimeline(events, stopProgress, driverName = "Driver") {
  const dropEntries = [];
  let lastKnown = "";
  for (const stop of stopProgress) {
    if (stop.kind === "pickup") { lastKnown = stop.closedAtRaw || stop.arrivedAtRaw || ""; continue; }
    const entry = (step, label, tone, atRaw, reason = "") => {
      if (atRaw) lastKnown = atRaw;
      dropEntries.push({
        id: `${stop.key}-${step}`, status: `stop_${step}`, label, tone, reason, source: "driver", driverName,
        at: atRaw ? fmtUkDateTime(atRaw) : "Time not recorded", atRaw, sortAt: atRaw || lastKnown
      });
    };
    if (stop.arrivedAtRaw) entry("arrived", stop.kind === "waypoint" || stop.kind === "return" ? `Arrived at ${stop.label.toLowerCase()}` : `Arrived at ${stop.label}`, "warning", stop.arrivedAtRaw);
    // A whole-job failure is already one event with its own time and reason.
    if (stop.failedWithJob) continue;
    if (stop.status === "skipped" || (stop.status === "completed" && stop.closedAtRaw)) {
      entry(stop.status, `${stop.label} ${stop.statusLabel.toLowerCase()}`, stop.tone, stop.closedAtRaw, stop.reason);
    }
  }

  const drop1Arrived = dropEntries.some(entry => entry.id === "drop-1-arrived");
  const anyClosed = dropEntries.some(entry => entry.status !== "stop_arrived");
  const jobEntries = events
    .filter(event => !(event.status === "arrived_drop" && drop1Arrived))
    .filter(event => !(event.status === "in_transit" && anyClosed && DROP_EVENT_REASON.test(event.reason)))
    .map(event => anyClosed && ["delivered", "failed_delivery"].includes(event.status)
      ? { ...event, label: event.status === "delivered" ? "Job completed" : event.label, reason: DROP_EVENT_REASON.test(event.reason) ? "" : event.reason }
      : event);

  // Within the same minute: journey steps first, then the drops, then the end of the job.
  const rank = entry => entry.sortAt !== undefined ? 1 : ["delivered", "failed_delivery"].includes(entry.status) ? 2 : 0;
  return [...jobEntries, ...dropEntries]
    .map((entry, index) => ({ entry, index, time: entry.sortAt ?? entry.atRaw ?? "", rank: rank(entry) }))
    .sort((a, b) => a.time.localeCompare(b.time) || a.rank - b.rank || a.index - b.index)
    .map(({ entry: { sortAt, ...entry } }) => entry);
}

module.exports = { buildDriverTimeline, describeStops, loadDropOutcomesByTrip };
