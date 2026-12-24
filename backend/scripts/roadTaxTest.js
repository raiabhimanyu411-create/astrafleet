const { test } = require("node:test");
const assert = require("node:assert/strict");
const { roadTaxExpiry, roadTaxExpiries } = require("../utils/roadTax");

test("new road tax counts from the 1st of the month it is taxed", () => {
  assert.equal(roadTaxExpiry("2026-12-24", 6), "2027-05-31");
  assert.equal(roadTaxExpiry("2026-12-01", 6), "2027-05-31");
  assert.equal(roadTaxExpiry("2026-12-31", 12), "2027-11-30");
  assert.equal(roadTaxExpiry("2027-08-31", 6), "2028-01-31");
  assert.equal(roadTaxExpiry("2027-09-15", 6), "2028-02-29");
});

test("a renewal before the old tax ends runs on from it", () => {
  assert.equal(roadTaxExpiry("2027-05-20", 6, "2027-05-31"), "2027-11-30");
  assert.equal(roadTaxExpiry("2027-05-31", 12, "2027-05-31"), "2028-05-31");
});

test("tax paid after the old tax ran out starts again in its own month", () => {
  assert.equal(roadTaxExpiry("2027-07-10", 6, "2027-05-31"), "2027-12-31");
});

test("payments of one truck are counted in date order", () => {
  const chain = roadTaxExpiries([
    { id: 2, service_date: "2027-05-20", road_tax_interval_months: 6 },
    { id: 1, service_date: "2026-12-24", road_tax_interval_months: 6 },
    { id: 3, service_date: "2027-11-02", road_tax_interval_months: 12 }
  ]);
  assert.equal(chain.byId.get(1), "2027-05-31");
  assert.equal(chain.byId.get(2), "2027-11-30");
  assert.equal(chain.byId.get(3), "2028-11-30");
  assert.equal(chain.latest, "2028-11-30");
});

test("bad or missing dates give no expiry", () => {
  assert.equal(roadTaxExpiry("", 6), "");
  assert.equal(roadTaxExpiry("not a date", 6), "");
  assert.equal(roadTaxExpiries([]).latest, null);
});
