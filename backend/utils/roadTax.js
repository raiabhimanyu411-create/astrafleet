// UK vehicle tax (VED) runs in whole calendar months. DVLA charges from the 1st of the month the vehicle
// is taxed, and tax always ends on the last day of a month: 6 months taxed on 24 Dec runs to 31 May.
// A renewal made while the old tax still runs (DVLA allows it from the 1st of the expiry month) starts
// on the 1st of the month after the old tax ends: renewing on 20 May when tax ends 31 May runs to 30 Nov.

function normaliseRoadTaxMonths(value) {
  return Number(value) === 12 ? 12 : 6;
}

function dateKey(value) {
  if (!value) return "";
  if (typeof value === "string") return value.slice(0, 10);
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const y = value.getFullYear();
    const m = String(value.getMonth() + 1).padStart(2, "0");
    const d = String(value.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  return "";
}

// Last day of the month `offset` months after the month of `key` (offset 0 = that month).
function lastDayOfMonth(key, offset) {
  const [y, m] = key.split("-").map(Number);
  const end = new Date(Date.UTC(y, m - 1 + offset + 1, 0));
  return end.toISOString().slice(0, 10);
}

// serviceDate: the day the vehicle was taxed. previousExpiry: when the tax it replaces ends, if known.
function roadTaxExpiry(serviceDate, months, previousExpiry = null) {
  const taxed = dateKey(serviceDate);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(taxed)) return "";
  const length = normaliseRoadTaxMonths(months);
  const previous = dateKey(previousExpiry);
  if (/^\d{4}-\d{2}-\d{2}$/.test(previous) && previous >= taxed) {
    return lastDayOfMonth(previous, length);
  }
  return lastDayOfMonth(taxed, length - 1);
}

// rows: completed road tax payments of ONE vehicle, any order: { id, service_date, road_tax_interval_months }.
// Each payment's expiry depends on the one before it. Returns Map(id -> expiry) and the latest expiry.
function roadTaxExpiries(rows) {
  const sorted = [...rows]
    .filter((row) => dateKey(row.service_date))
    .sort((a, b) => dateKey(a.service_date).localeCompare(dateKey(b.service_date)) || Number(a.id) - Number(b.id));
  const byId = new Map();
  let latest = null;
  for (const row of sorted) {
    latest = roadTaxExpiry(row.service_date, row.road_tax_interval_months, latest);
    byId.set(Number(row.id), latest);
  }
  return { byId, latest };
}

module.exports = { normaliseRoadTaxMonths, roadTaxExpiry, roadTaxExpiries };
