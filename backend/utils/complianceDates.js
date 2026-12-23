// MOT, insurance and road tax dates decide whether a truck may be dispatched, so a typed date must not
// quietly make an expired truck legal. Extending one by hand is an admin job (logged like every edit);
// everyone else records the renewal in Maintenance, where the date comes from the completed work.
const { dateFieldError } = require("./maintenanceDates");

const LEGAL_DATES = {
  mot_expiry: { label: "MOT", types: ["mot"] },
  insurance_expiry: { label: "Insurance", types: ["insurance"] },
  road_tax_expiry: { label: "Road tax", types: ["road tax", "road_tax"] }
};

const dateKey = value => (value ? String(value).slice(0, 10) : "");

// values: { mot_expiry?, insurance_expiry?, road_tax_expiry? }. Only a date later than the one the
// dispatch check already uses is refused, so saving the rest of the form keeps working.
// Returns { status, body } or null.
async function legalDateChangeBlock(conn, req, vehicle, values) {
  for (const [column, { label, types }] of Object.entries(LEGAL_DATES)) {
    const next = dateKey(values[column]);
    if (!next || next === dateKey(vehicle[column])) continue;
    const invalid = dateFieldError(next, `${label} expiry`);
    if (invalid) return { status: 400, body: { field: column, message: invalid } };
    if (req.sessionUser?.role === "admin") continue;
    const [[record]] = await conn.query(
      "SELECT MAX(next_due_date) AS due FROM maintenance_records WHERE vehicle_id=? AND LOWER(service_type) IN (?)",
      [vehicle.id, types]
    );
    const current = [dateKey(vehicle[column]), dateKey(record?.due)].sort().pop();
    if (next > current) {
      return {
        status: 403,
        body: { field: column, message: `Only an admin can extend the ${label} date by hand. Record the renewal in Maintenance instead.` }
      };
    }
  }
  return null;
}

module.exports = { LEGAL_DATES, legalDateChangeBlock };
