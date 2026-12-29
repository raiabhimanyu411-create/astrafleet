// The points of a job in driving order, with one numbering and one meaning for every screen and the driver app:
//   pickup (collection) → drop-1 → extra stops. An extra stop, or Drop 1, can be a delivery ("drop"), a place where
//   goods are only loaded ("load"), a waypoint, or the way back to the yard ("return").
// Deliveries and loading points share one count, so "Drop 3" is the third point for the office and for the driver.
const { extractUkPostcode } = require("./postcodeGeo");

// Marked as the yard, or (jobs saved before that existed) the last stop at the collection postcode.
function isReturnStop(stop, pickupPostcode, lastStopId) {
  if (!stop) return false;
  if (stop.stop_type === "return") return true;
  if (stop.stop_type === "pickup") return false;
  return Boolean(pickupPostcode) && stop.id === lastStopId && extractUkPostcode(stop.address) === pickupPostcode;
}

function describeRoute(trip, stops = []) {
  const pickupPostcode = extractUkPostcode(trip.pickup_address || trip.origin_hub);
  const lastStopId = stops.length ? stops[stops.length - 1].id : null;
  let number = 0;
  const numbered = kind => `${kind === "load" ? "Pickup" : "Drop"} ${++number}`;
  const drop1Kind = trip.primary_drop_type === "pickup" ? "load" : "drop";
  return [
    { key: "pickup", kind: "pickup", label: "Collection", address: trip.pickup_address || trip.origin_hub || "" },
    { key: "drop-1", kind: drop1Kind, label: numbered(drop1Kind), address: trip.drop_address || trip.destination_hub || "" },
    ...stops.map(stop => {
      const kind = isReturnStop(stop, pickupPostcode, lastStopId) ? "return"
        : stop.stop_type === "waypoint" ? "waypoint" : stop.stop_type === "pickup" ? "load" : "drop";
      return {
        key: String(stop.id),
        kind,
        label: kind === "return" ? "Return point" : kind === "waypoint" ? "Waypoint" : numbered(kind),
        address: stop.address || "",
        stop
      };
    })
  ];
}

module.exports = { describeRoute, isReturnStop };
