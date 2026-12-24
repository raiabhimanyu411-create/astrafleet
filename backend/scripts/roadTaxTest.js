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

test("a first renewal runs on from the expiry that was running when it was paid", () => {
  // Tax typed by hand to 31 Dec, renewed early on 24 Dec for 6 months -> 30 June, not 31 May.
  const chain = roadTaxExpiries([
    { id: 1, service_date: "2026-12-24", road_tax_interval_months: 6, road_tax_prior_expiry: "2026-12-31" }
  ]);
  assert.equal(chain.latest, "2027-06-30");
  // A saved prior expiry that had already run out is ignored.
  assert.equal(roadTaxExpiries([
    { id: 1, service_date: "2026-12-24", road_tax_interval_months: 6, road_tax_prior_expiry: "2026-11-30" }
  ]).latest, "2027-05-31");
});

test("an admin correction of a payment's expiry wins and the next renewal runs on from it", () => {
  const chain = roadTaxExpiries([
    { id: 1, service_date: "2026-12-24", road_tax_interval_months: 6, road_tax_expiry_override: "2027-06-30" },
    { id: 2, service_date: "2027-06-10", road_tax_interval_months: 6 }
  ]);
  assert.equal(chain.byId.get(1), "2027-06-30");
  assert.equal(chain.byId.get(2), "2027-12-31");
});

test("an old expiry far in the future is not a renewal", () => {
  // Typed expiry 31 Jul 2027, payment 24 Dec 2026: DVLA would not sell that as a renewal.
  assert.equal(roadTaxExpiry("2026-12-24", 6, "2027-07-31"), "2027-05-31");
  // One month before the expiry month still counts as a renewal.
  assert.equal(roadTaxExpiry("2026-11-05", 6, "2026-12-31"), "2027-06-30");
  assert.equal(roadTaxExpiry("2026-10-31", 6, "2026-12-31"), "2027-03-31");
});
