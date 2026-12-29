// Helpers for the points of a job (collection, drops, pickups on the way, waypoints, yard).
export const isDone = point => ["completed", "skipped"].includes(point.status);

// What stands in the round badge of a point: C, 1, 2…, W for a waypoint, R for the return to the yard.
export function pointBadge(point) {
  if (!point) return "";
  if (point.kind === "pickup") return "C";
  if (point.kind === "return") return "R";
  if (point.kind === "waypoint") return "W";
  return point.label.replace(/\D/g, "");
}

export const addressOfPoint = (job, key) => key === "pickup" ? job.pickupAddress : key === "drop-1" ? job.dropAddress
  : job.stops?.find(stop => String(stop.id) === String(key))?.address || "";
