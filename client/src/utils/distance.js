// Distances are saved in km (odometers, service intervals) and shown to office staff in UK miles.
export const KM_PER_MILE = 1.609344;

// km -> whole miles, for a box or a label. Empty stays empty.
export function kmToMiles(km) {
  if (km === "" || km == null || !Number.isFinite(Number(km))) return "";
  return String(Math.round(Number(km) / KM_PER_MILE));
}

// Typed miles -> whole km to save. Empty stays empty.
export function milesToKm(miles) {
  if (miles === "" || miles == null || !Number.isFinite(Number(miles))) return "";
  return String(Math.round(Number(miles) * KM_PER_MILE));
}

export function formatMiles(km) {
  const miles = kmToMiles(km);
  return miles === "" ? "" : `${Number(miles).toLocaleString("en-GB")} miles`;
}

// Like milesToKm, but an untouched box sends back the km it was loaded from, so opening and saving
// a record never shifts the saved reading by a rounding step.
export function milesToKmKeeping(miles, originalKm) {
  if (originalKm !== "" && originalKm != null && kmToMiles(originalKm) === String(miles ?? "").trim()) return String(originalKm);
  return milesToKm(miles);
}
