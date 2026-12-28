// The figures of the monthly maintenance report. Only recorded facts; nothing is estimated.
const db = require("../db/connection");
const { assetComplianceRows } = require("./dispatchCompliance");
const { addDays, dateOf, daysBetween, lastDay, loadAssets, mondayOf, INSPECTION, LABELS } = require("./maintenanceOverview");
const { ukDateKey } = require("./maintenanceDates");
const { settingNumber, settingText } = require("../controllers/settingsController");

const ASSET = `j.asset_type, COALESCE(j.trailer_id, j.vehicle_id) AS asset_id, COALESCE(t.registration_number, v.registration_number) AS registration`;
const JOIN = `LEFT JOIN vehicles v ON v.id=j.vehicle_id LEFT JOIN trailers t ON t.id=j.trailer_id`;
const PMI = `('Safety inspection','6-week safety inspection','10-week safety inspection')`;

async function monthlyReport(month) {
  const start = `${month}-01`;
  const [year, number] = month.split("-").map(Number);
  const monthEnd = new Date(Date.UTC(year, number, 0)).toISOString().slice(0, 10);
  const today = ukDateKey();
  const end = monthEnd < today ? monthEnd : today;

  // Safety inspections: on time when done by the Sunday of the due week, counted from the one before.
  const [inspectionRows] = await db.query(
    `SELECT ${ASSET}, DATE_FORMAT(j.service_date, '%Y-%m-%d') AS done, COALESCE(v.inspection_frequency_weeks, t.inspection_frequency_weeks) AS weeks,
            (SELECT DATE_FORMAT(MAX(b.service_date), '%Y-%m-%d') FROM maintenance_jobs b
              WHERE b.asset_type=j.asset_type AND b.vehicle_id <=> j.vehicle_id AND b.trailer_id <=> j.trailer_id
                AND b.service_type IN ${PMI} AND b.status='completed' AND b.service_date < j.service_date) AS previous
     FROM maintenance_jobs j ${JOIN}
     WHERE j.status='completed' AND j.service_type IN ${PMI} AND j.service_date BETWEEN ? AND ? ORDER BY j.service_date, registration`,
    [start, end]
  );
  const inspections = inspectionRows.map((row) => {
    const weeks = Math.max(2, Number(row.weeks) || (row.asset_type === "trailer" ? settingNumber("trailer_inspection_weeks") : 6));
    const dueBy = row.previous ? addDays(mondayOf(row.previous), (weeks - 1) * 7 + 6) : "";
    return { registration: row.registration, done: row.done, dueBy, daysLate: dueBy && row.done > dueBy ? daysBetween(dueBy, row.done) : 0 };
  });
  const counted = inspections.filter((row) => row.dueBy);

  const [mots] = await db.query(
    `SELECT registration_snapshot AS registration, DATE_FORMAT(test_date, '%Y-%m-%d') AS date, result, failure_reason, retest_of
     FROM compliance_mot_tests WHERE test_date BETWEEN ? AND ? ORDER BY test_date`, [start, end]
  );
  const firstTests = mots.filter((row) => !row.retest_of);

  const defectAsset = `LEFT JOIN vehicles v ON v.id=d.vehicle_id LEFT JOIN trailers t ON t.id=d.trailer_id`;
  const [reported] = await db.query("SELECT severity, COUNT(*) AS n FROM defect_reports WHERE DATE(reported_at) BETWEEN ? AND ? GROUP BY severity", [start, end]);
  const [[resolved]] = await db.query(
    "SELECT COUNT(*) AS n, AVG(GREATEST(DATEDIFF(resolved_at, reported_at), 0)) AS days FROM defect_reports WHERE status='resolved' AND DATE(resolved_at) BETWEEN ? AND ?", [start, end]
  );
  const [openSerious] = await db.query(
    `SELECT IF(d.trailer_id IS NOT NULL, t.registration_number, v.registration_number) AS registration, d.defect_type, d.severity, DATE_FORMAT(d.reported_at, '%Y-%m-%d') AS reported
     FROM defect_reports d ${defectAsset}
     WHERE d.severity IN ('high','critical') AND DATE(d.reported_at) <= ? AND (d.status<>'resolved' OR DATE(d.resolved_at) > ?) ORDER BY d.reported_at`, [end, end]
  );

  const [vor] = await db.query(
    `SELECT IF(h.asset_type='trailer', t.registration_number, v.registration_number) AS registration, h.reason,
            DATE_FORMAT(h.since_date, '%Y-%m-%d') AS since, DATE_FORMAT(h.actual_return_date, '%Y-%m-%d') AS back
     FROM vor_history h LEFT JOIN vehicles v ON h.asset_type='vehicle' AND v.id=h.asset_id LEFT JOIN trailers t ON h.asset_type='trailer' AND t.id=h.asset_id
     WHERE h.since_date <= ? AND (h.actual_return_date IS NULL OR h.actual_return_date >= ?) ORDER BY h.since_date`, [end, start]
  );
  const offRoad = vor.map((row) => ({
    registration: row.registration || "Deleted vehicle", reason: row.reason || "", since: row.since, back: row.back || "",
    days: Math.max(1, daysBetween(row.since > start ? row.since : start, row.back && row.back < end ? row.back : addDays(end, 1)))
  }));
  const vorDays = offRoad.reduce((sum, row) => sum + row.days, 0);

  const [costs] = await db.query(
    `SELECT ${ASSET}, COUNT(*) AS jobs, SUM(COALESCE(j.final_cost_gbp, j.bill_amount_gbp, 0)) AS cost, SUM(j.final_cost_gbp IS NULL AND j.bill_amount_gbp IS NULL) AS unpriced
     FROM maintenance_jobs j ${JOIN}
     WHERE j.status='completed' AND j.service_date BETWEEN ? AND ? GROUP BY j.asset_type, asset_id, registration ORDER BY cost DESC, registration`, [start, end]
  );

  // The state now, not at the end of the month: this is the list to act on.
  const assets = await loadAssets();
  const actions = [];
  const coming = [];
  for (const asset of assets) {
    const reasons = asset.blockers.filter((reason) => reason !== "Off road (VOR)");
    if (reasons.length) actions.push({ registration: asset.registration, detail: reasons.join(", ") });
    if (asset.offRoad) continue;
    for (const [serviceType, due] of Object.entries(asset.due)) {
      const last = due && lastDay(serviceType, due);
      if (last && last >= today && last <= addDays(today, 30)) coming.push({ registration: asset.registration, what: LABELS[serviceType], date: last });
    }
  }
  // Off road today through a workshop job, without a VOR record: named, but its days are not known.
  if (end === today) {
    const recorded = new Set(offRoad.filter((row) => !row.back).map((row) => row.registration));
    for (const asset of assets.filter((item) => item.offRoad && !recorded.has(item.registration))) {
      offRoad.push({ registration: asset.registration, reason: asset.vorReason || "In the workshop or stopped", since: "", back: "", days: null });
    }
  }
  coming.sort((a, b) => a.date.localeCompare(b.date) || a.registration.localeCompare(b.registration));
  const overdueNow = [];
  for (const type of ["vehicle", "trailer"]) {
    const ids = assets.filter((asset) => asset.type === type).map((asset) => asset.id);
    for (const row of await assetComplianceRows(db, type, ids)) {
      if (Number(row.inspection_overdue)) overdueNow.push({ registration: row.registration_number, dueBy: lastDay(INSPECTION, dateOf(row.inspection_due)) });
    }
  }

  return {
    month, start, end, partMonth: end !== monthEnd, today, company: settingText("company_legal_name"),
    trucks: assets.filter((asset) => asset.type === "vehicle").length, trailers: assets.filter((asset) => asset.type === "trailer").length,
    inspections: { rows: inspections, done: inspections.length, counted: counted.length, onTime: counted.filter((row) => !row.daysLate).length, overdueNow },
    mot: { rows: mots, first: firstTests.length, firstPassed: firstTests.filter((row) => row.result === "pass").length },
    defects: { reported: Object.fromEntries(reported.map((row) => [row.severity, Number(row.n)])), resolved: Number(resolved.n), averageDays: resolved.days === null ? null : Number(resolved.days), openSerious },
    offRoad, vorDays,
    costs: { rows: costs.map((row) => ({ registration: row.registration || "Deleted vehicle", jobs: Number(row.jobs), cost: Number(row.cost), unpriced: Number(row.unpriced) })) },
    actions, coming
  };
}

module.exports = { monthlyReport };
