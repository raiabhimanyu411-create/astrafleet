// MOT, insurance and road tax dates decide whether a truck may be dispatched, so a typed date must not
// quietly make an expired truck legal. Extending one by hand is an admin job (logged like every edit);
// everyone else records the renewal in Maintenance, where the date comes from the completed work.
// MOT is stricter: a later MOT date only comes from an MOT result with its certificate attached
// (Maintenance -> Compliance -> MOT), for admins too.
const { dateFieldError, ukDateKey } = require("./maintenanceDates");

const LEGAL_DATES = {
  mot_expiry: { label: "MOT", types: ["mot"], certificateOnly: true },
  insurance_expiry: { label: "Insurance", types: ["insurance"] },
  road_tax_expiry: { label: "Road tax", types: ["road tax", "road_tax"] }
};

const dateKey = value => (value ? String(value).slice(0, 10) : "");

// MOT and road tax last at most 12 months and insurance is renewed yearly, so a date more than two years
// ahead is a typo (e.g. 2036 for 2026) that would keep an unchecked truck "legal" for a decade.
const MAX_YEARS_AHEAD = 2;
function legalDateRangeIssue(column, value) {
  const next = dateKey(value);
  if (!next || !LEGAL_DATES[column]) return null;
  const { label } = LEGAL_DATES[column];
  const invalid = dateFieldError(next, `${label} expiry`);
  if (invalid) return { field: column, message: invalid };
  const today = ukDateKey();
  const limit = `${Number(today.slice(0, 4)) + MAX_YEARS_AHEAD}${today.slice(4)}`;
  if (next > limit) {
    return { field: column, message: `${label} expiry ${next} is more than ${MAX_YEARS_AHEAD} years away. Check the year on the certificate.` };
  }
  return null;
}

// values: { mot_expiry?, insurance_expiry?, road_tax_expiry? }. Only a date later than the one the
// dispatch check already uses is refused, so saving the rest of the form keeps working.
// Returns { status, body } or null.
async function legalDateChangeBlock(conn, req, vehicle, values) {
  for (const [column, { label, types, certificateOnly }] of Object.entries(LEGAL_DATES)) {
    const next = dateKey(values[column]);
    // Emptying a legal date is a correction too, so it is for admins; it can never make a truck legal.
    if (values[column] !== undefined && !next && dateKey(vehicle[column]) && req.sessionUser?.role !== "admin") {
      return { status: 403, body: { field: column, message: `Only an admin can remove the ${label} date.` } };
    }
    if (!next || next === dateKey(vehicle[column])) continue;
    const rangeIssue = legalDateRangeIssue(column, next);
    if (rangeIssue) return { status: 400, body: rangeIssue };
    if (req.sessionUser?.role === "admin" && !certificateOnly) continue;
    const [[record]] = await conn.query(
      "SELECT MAX(next_due_date) AS due FROM maintenance_records WHERE vehicle_id=? AND LOWER(service_type) IN (?)",
      [vehicle.id, types]
    );
    const current = [dateKey(vehicle[column]), dateKey(record?.due)].sort().pop();
    if (next > current && certificateOnly) {
      return {
        status: 403,
        body: { field: column, message: `The ${label} date comes from the MOT certificate. Record the MOT result with the certificate in Maintenance → Compliance → MOT.` }
      };
    }
    if (next > current) {
      return {
        status: 403,
        body: { field: column, message: `Only an admin can extend the ${label} date by hand. Record the renewal in Maintenance instead.` }
      };
    }
  }
  return null;
}

module.exports = { LEGAL_DATES, legalDateChangeBlock, legalDateRangeIssue };
