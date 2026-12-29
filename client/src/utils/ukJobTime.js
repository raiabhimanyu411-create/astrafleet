const clock = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
export function ukNow(value = new Date()) {
  const parts = Object.fromEntries(clock.formatToParts(value).map(p => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}
export function ukInstant(value) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value || '')) return null;
  const wall = Date.parse(`${value}:00Z`);
  if (!Number.isFinite(wall)) return null;
  const matches = [0, 60].map(offset => new Date(wall - offset * 60000)).filter(date => ukNow(date) === value);
  return matches.length === 1 ? matches[0] : null;
}
export function ukMinutes(start, end) {
  const a = ukInstant(start), b = ukInstant(end);
  return a && b ? Math.round((b - a) / 60000) : null;
}
export function ukAddMinutes(value, minutes) {
  const date = ukInstant(value);
  return date && Number.isFinite(Number(minutes)) ? ukNow(new Date(date.getTime() + Number(minutes) * 60000)) : '';
}
export function formatUkWall(value) {
  if (!value) return '—';
  const date = new Date(`${String(value).slice(0, 16)}:00Z`);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('en-GB', { timeZone: 'UTC', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
}

// Same rules as backend/utils/jobPlanning.js: blank stop times come from the drive time of each leg
// (legs[0] = collection to Drop 1), and a stop without times still takes its unloading time.
// work: "load", "unload" or "both" (loading and unloading one after the other), from the goods lines.
export const workMins = (work, unloadingMins, loadingMins) => (work === "both" ? unloadingMins + loadingMins : work === "load" ? loadingMins : unloadingMins);
const stopDwell = (stop, unloadingMins, loadingMins) => (["return", "waypoint"].includes(stop.stop_type) ? 0 : workMins(stop.work, unloadingMins, loadingMins));

export function fillStopTimes(stops, unloadEnd, legs, unloadingMins, loadingMins) {
  let previous = unloadEnd || "";
  return stops.map((stop, index) => {
    const drive = legs?.[index + 1]?.mins;
    const arrival = stop.planned_arrival || (!stop.planned_departure && previous && drive != null ? ukAddMinutes(previous, drive) : "");
    const departure = stop.planned_departure || (arrival ? ukAddMinutes(arrival, stopDwell(stop, unloadingMins, loadingMins)) : "");
    previous = departure;
    return { ...stop, planned_arrival: arrival, planned_departure: departure };
  });
}

export function plannedJobEnd(stops, unloadEnd, unloadingMins, loadingMins) {
  return stops.reduce((end, stop) => stop.planned_departure
    || (stop.planned_arrival ? ukAddMinutes(stop.planned_arrival, stopDwell(stop, unloadingMins, loadingMins)) : end ? ukAddMinutes(end, stopDwell(stop, unloadingMins, loadingMins)) : ""), unloadEnd || "");
}
