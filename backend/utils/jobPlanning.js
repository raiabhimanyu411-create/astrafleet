const { addWallMinutes, dateTimeKey, isDateTimeKey, wallMinutesBetween } = require('./jobDateTimes');
const { extractUkPostcode } = require('./postcodeGeo');

// Stored schedules are London wall times, not browser-local instants.
function validateSchedule(body) {
  const sequence = [
    ['Collection arrival', body.planned_departure], ['Collection departure', body.loading_done_time],
    ['Delivery arrival', body.calculated_arrival], ['Delivery departure', body.calculated_unload_end],
    ...(body.stops || []).flatMap((s, i) => [[`Stop ${i + 2} arrival`, s.planned_arrival], [`Stop ${i + 2} departure`, s.planned_departure]])
  ];
  let previous;
  for (const [label, value] of sequence) {
    if (!value) continue;
    if (!isDateTimeKey(value)) return `${label} must contain a valid UK date and time.`;
    if (previous && wallMinutesBetween(previous[1], value) < 0) return `${label} cannot be before ${previous[0].toLowerCase()}.`;
    previous = [label, value];
  }
  return '';
}

// Minutes at a place where goods are loaded, unloaded, or both one after the other (work: see workAt in jobGoods.js).
// Without goods lines for the place it is the job's unloading time.
function workMins(body, work) {
  const unloading = Number(body.unloading_duration_mins ?? 90), loading = Number(body.loading_duration_mins ?? 90);
  return work === 'both' ? unloading + loading : work === 'load' ? loading : unloading;
}

// Minutes spent at an extra stop when its times are blank; none on the way back or at a waypoint.
// The job form counts the same way (plannedJobEnd in client/src/utils/ukJobTime.js).
function stopDwellMins(body, index) {
  const stop = body.stops[index];
  if (['return', 'waypoint'].includes(stop.stop_type)) return 0;
  if (stop.work) return workMins(body, stop.work);
  const pickup = extractUkPostcode(body.pickup_address);
  if (index === body.stops.length - 1 && stop.stop_type !== 'pickup' && pickup && extractUkPostcode(stop.address) === pickup) return 0;
  return workMins(body, null);
}

// When the whole job is over: the last departure. A stop without times still takes its unloading time.
function plannedJobEnd(body) {
  let end = body.calculated_unload_end || (body.calculated_arrival ? addWallMinutes(dateTimeKey(body.calculated_arrival), workMins(body, body.drop_work)) : null);
  for (const [index, stop] of (body.stops || []).entries()) {
    if (stop.planned_departure) end = stop.planned_departure;
    else if (stop.planned_arrival) end = addWallMinutes(dateTimeKey(stop.planned_arrival), stopDwellMins(body, index));
    else if (end) end = addWallMinutes(dateTimeKey(end), stopDwellMins(body, index));
  }
  return end ? dateTimeKey(end) : null;
}

// Fills the times of extra stops that were left blank, from the drive time of each leg (legs[0] = collection to Drop 1).
// Typed times are never changed. With push, later stops move back when an added stop makes them impossible.
function fillStopTimes(body, legs, { push = false } = {}) {
  let previous = body.calculated_unload_end ? dateTimeKey(body.calculated_unload_end) : null;
  return (body.stops || []).map((stop, index) => {
    const leg = legs?.[index + 1]?.mins;
    const earliest = previous && Number.isFinite(leg) ? addWallMinutes(previous, leg) : null;
    const next = { ...stop };
    const typed = stop.planned_arrival ? dateTimeKey(stop.planned_arrival) : null;
    if (!typed && !(stop.planned_departure && !push)) next.planned_arrival = earliest;
    else if (push && typed && earliest && wallMinutesBetween(typed, earliest) > 0) {
      const stay = stop.planned_departure ? wallMinutesBetween(typed, dateTimeKey(stop.planned_departure)) : null;
      next.planned_arrival = earliest;
      if (stay !== null) next.planned_departure = addWallMinutes(earliest, stay);
    }
    if (!next.planned_departure && next.planned_arrival) next.planned_departure = addWallMinutes(dateTimeKey(next.planned_arrival), stopDwellMins(body, index));
    previous = next.planned_departure ? dateTimeKey(next.planned_departure) : null;
    return next;
  });
}

function normalisePlan(body) {
  const result = { ...body };
  for (const key of ['planned_departure', 'loading_done_time', 'calculated_arrival', 'calculated_unload_end', 'delivery_deadline']) {
    result[key] = body[key] ? dateTimeKey(body[key]) : null;
  }
  const loading = wallMinutesBetween(body.planned_departure, body.loading_done_time);
  const unloading = wallMinutesBetween(body.calculated_arrival, body.calculated_unload_end);
  if (loading !== null && loading >= 0) result.loading_duration_mins = loading;
  // Where goods are also loaded at Drop 1, its times say nothing about unloading alone: the typed minutes stay.
  if (unloading !== null && unloading >= 0 && !['both', 'load'].includes(body.drop_work)) result.unloading_duration_mins = unloading;
  const total = wallMinutesBetween(body.planned_departure, plannedJobEnd({ ...body, stops: body.stops || [], loading_duration_mins: result.loading_duration_mins ?? body.loading_duration_mins, unloading_duration_mins: result.unloading_duration_mins ?? body.unloading_duration_mins }));
  // Never carry a stale total after a date or stop edit.
  result.total_job_duration_mins = total !== null && total >= 0 ? total : null;
  return result;
}

function mergeJobUpdate(existing, patch, stops) {
  return { ...existing, freight_amount: existing.freight_amount_gbp, stops, ...patch };
}
module.exports = { fillStopTimes, plannedJobEnd, validateSchedule, normalisePlan, mergeJobUpdate, workMins };
