// One name for one thing, on every office page (tester review, Dec 2026).
// Before: a running job was "On the Road", "In Transit" and "Active"; a truck that fails a legal check was
// "Not Road-Legal", "Do Not Dispatch" and "Do Not Send Out"; a job was also called a "Trip".
// Pages take their words from here, so they cannot drift apart again.
// The driver app and the driver web panel keep their own words.

export const NOT_ROAD_LEGAL = "Not Road-Legal";
export const ON_THE_ROAD = "On the Road";

// trips.dispatch_status → what the office reads.
export const JOB_STATUS_NAME = {
  planned: "Planned",
  loading: "Loading",
  active: ON_THE_ROAD,
  completed: "Completed",
  blocked: "Blocked",
  failed: "Failed",
  cancelled: "Cancelled"
};

// vehicles.status → what the office reads.
export const VEHICLE_STATUS_NAME = {
  available: "Available",
  planned: "On a Job",
  in_transit: ON_THE_ROAD,
  maintenance: "Off Road",
  stopped: "Off Road"
};

export function jobStatusName(status) {
  return JOB_STATUS_NAME[status] || status;
}

// "Not Road-Legal: MOT expired, insurance expired"
export function notRoadLegalText(reasons = []) {
  return reasons.length ? `${NOT_ROAD_LEGAL}: ${reasons.join(", ")}` : NOT_ROAD_LEGAL;
}
