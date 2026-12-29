// Forward planning on the client: the same overlap rule as the server (backend/utils/scheduleConflicts.js),
// used to grey out a driver / truck / trailer that is already booked at the time of a job.
// Times are UK wall-clock strings "YYYY-MM-DDTHH:mm", so plain string comparison orders them.
const DEFAULT_WINDOW_MINS = 480;

function addMinutes(key, minutes) {
  const [date, time] = key.split("T");
  const [y, m, d] = date.split("-").map(Number);
  const [hh, mm] = time.split(":").map(Number);
  return new Date(Date.UTC(y, m - 1, d, hh, mm + minutes)).toISOString().slice(0, 16);
}

// { start, end } of a job from the Jobs list / board shape, or null when it has no collection time.
export function jobWindowOf(job) {
  const start = String(job?.departureRaw || "").slice(0, 16);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(start)) return null;
  const candidates = [job.calculatedUnloadEnd, job.etaRaw].map((value) => String(value || "").slice(0, 16)).filter((value) => value > start);
  // With more stops after Drop 1 the job ends at the last of them.
  const total = Number(job.totalJobDurationMins) > 0 ? addMinutes(start, Number(job.totalJobDurationMins)) : "";
  const lastStop = (job.stops || []).map((stop) => String(stop.plannedDepartureRaw || stop.plannedArrivalRaw || "").slice(0, 16)).sort().pop() || "";
  const latest = [candidates[0] || "", total, lastStop].sort().pop();
  const end = latest > start ? latest : addMinutes(start, Number(job.totalJobDurationMins) > 0 ? Number(job.totalJobDurationMins) : DEFAULT_WINDOW_MINS);
  return { start, end };
}

// The first booked job of `resource` (row with booked_windows) that overlaps `job`, or null.
export function clashFor(resource, job) {
  const window = jobWindowOf(job);
  return (resource?.booked_windows || []).find((booked) => {
    if (Number(booked.jobId) === Number(job?.id)) return false;
    if (!window || !booked.start) return true;
    return booked.start < window.end && booked.end > window.start;
  }) || null;
}

// "JOB-12 05 Dec 07:00–14:00"
export function describeBooking(booked) {
  if (!booked) return "";
  const [date, time] = String(booked.start || "").split("T");
  if (!date) return booked.code;
  const [y, m, d] = date.split("-").map(Number);
  const day = new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-GB", { day: "2-digit", month: "short", timeZone: "UTC" });
  return `${booked.code} ${day} ${time}–${String(booked.end || "").slice(11, 16)}`;
}
