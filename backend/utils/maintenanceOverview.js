// What the maintenance office needs today, and the plan for one week. Dates and road-legal rules come from
// dispatchCompliance.js, so this always agrees with the rest of the TMS.
const db = require("../db/connection");
const { assetComplianceRows } = require("./dispatchCompliance");
const { GARAGE_BOOKED } = require("./garageDays");
const { ukDateKey, ukDisplayDate } = require("./maintenanceDates");
const { jobWindows } = require("./scheduleConflicts");

const LOOK_AHEAD_DAYS = 30;
const INSPECTION = "Safety inspection";
const dateOf = (value) => (value ? String(value).slice(0, 10) : "");
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function addDays(key, days) {
  const date = new Date(`${key}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}
const daysBetween = (from, to) => Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86400000);
const mondayOf = (key) => addDays(key, -((new Date(`${key}T12:00:00Z`).getUTCDay() + 6) % 7));

function whenText(today, due) {
  const days = daysBetween(today, due);
  if (days < 0) return `${plural(-days, "day")} ago`;
  if (days === 0) return "today";
  return days === 1 ? "tomorrow" : `in ${plural(days, "day")}`;
}

// Every truck and trailer with its due dates. inspection: the Monday of the due week.
async function loadAssets() {
  const [vehicles] = await db.query("SELECT id, tacho_calibration_expiry, vor_reason, vor_till FROM vehicles");
  const [trailers] = await db.query("SELECT id, vor_reason, vor_till FROM trailers");
  const [services] = await db.query(
    `SELECT vehicle_id, MIN(due_date) AS due FROM maintenance_jobs
     WHERE vehicle_id IS NOT NULL AND service_type='Full Service' AND status IN ('planned','booked','in_progress') GROUP BY vehicle_id`
  );
  const serviceDue = new Map(services.map((row) => [Number(row.vehicle_id), dateOf(row.due)]));
  const shape = (type, extra) => async (rows) => (await assetComplianceRows(db, type, rows.map((row) => row.id))).map((row) => {
    const own = extra.get(Number(row.id)) || {};
    return {
      type,
      id: Number(row.id),
      registration: row.registration_number,
      offRoad: ["maintenance", "stopped"].includes(row.status),
      vorReason: own.vor_reason || "",
      vorTill: dateOf(own.vor_till),
      blockers: row.blockers.all,
      due: {
        MOT: dateOf(row.mot_due),
        Insurance: dateOf(row.insurance_due),
        "Road Tax": dateOf(row.road_tax_due),
        "Tacho Calibration": dateOf(own.tacho_calibration_expiry),
        [INSPECTION]: dateOf(row.inspection_due),
        "Full Service": type === "vehicle" ? serviceDue.get(Number(row.id)) || "" : ""
      }
    };
  });
  const byId = (rows) => new Map(rows.map((row) => [Number(row.id), row]));
  return [
    ...await shape("vehicle", byId(vehicles))(vehicles),
    ...await shape("trailer", byId(trailers))(trailers)
  ].sort((a, b) => a.registration.localeCompare(b.registration));
}

// Last day the work is on time: an inspection may be done on any day of its due week.
const lastDay = (serviceType, due) => (serviceType === INSPECTION ? addDays(due, 6) : due);
const LABELS = { MOT: "MOT", Insurance: "Insurance", "Road Tax": "Road tax", "Tacho Calibration": "Tachograph calibration", [INSPECTION]: "Safety inspection", "Full Service": "Full service" };

async function garageBookings(where, params) {
  const [rows] = await db.query(
    `SELECT j.id, j.asset_type, COALESCE(j.trailer_id, j.vehicle_id) AS asset_id, j.service_type, j.garage_name,
            DATE_FORMAT(j.garage_date, '%Y-%m-%d') AS garage_date, COALESCE(v.registration_number, t.registration_number) AS registration
     FROM maintenance_jobs j LEFT JOIN vehicles v ON v.id=j.vehicle_id LEFT JOIN trailers t ON t.id=j.trailer_id
     WHERE ${GARAGE_BOOKED} AND ${where} ORDER BY j.garage_date, registration`,
    params
  );
  return rows;
}

// GET /api/maintenance/today. Groups of work, most urgent first; an empty group is left out.
async function todaySummary() {
  const today = ukDateKey();
  const assets = await loadAssets();
  const late = [];
  const soon = [];
  const missing = [];
  const offRoad = [];
  for (const asset of assets) {
    const base = { assetType: asset.type, assetId: asset.id, registration: asset.registration };
    if (asset.offRoad) {
      const waited = asset.vorTill && asset.vorTill < today;
      offRoad.push({
        ...base, what: asset.vorReason || "Off road", tone: waited ? "danger" : "neutral",
        detail: asset.vorTill ? `Expected back ${ukDisplayDate(asset.vorTill)}${waited ? `, ${whenText(today, asset.vorTill)}` : ""}` : "No return date set"
      });
      continue;
    }
    for (const [serviceType, due] of Object.entries(asset.due)) {
      if (!due) continue;
      const last = lastDay(serviceType, due);
      const item = { ...base, serviceType, what: LABELS[serviceType], dueDate: last };
      if (last < today) {
        const word = ["MOT", "Insurance", "Road Tax", "Tacho Calibration"].includes(serviceType) ? "Expired" : "Was due by";
        late.push({ ...item, detail: `${word} ${ukDisplayDate(last)}, ${whenText(today, last)}`, tone: "danger" });
      } else if (due <= addDays(today, LOOK_AHEAD_DAYS)) {
        const verb = serviceType === INSPECTION ? "Do it by" : ["MOT", "Insurance", "Road Tax", "Tacho Calibration"].includes(serviceType) ? "Runs out" : "Due";
        soon.push({ ...item, detail: `${verb} ${ukDisplayDate(last)}, ${whenText(today, last)}`, tone: daysBetween(today, last) <= 7 ? "warning" : "neutral" });
      }
    }
    const notRecorded = asset.blockers.filter((reason) => /not recorded$/.test(reason));
    if (notRecorded.length) missing.push({ ...base, what: "Cannot be used on a job", detail: notRecorded.join(", "), tone: "warning" });
  }
  const byDue = (a, b) => a.dueDate.localeCompare(b.dueDate) || a.registration.localeCompare(b.registration);
  late.sort(byDue);
  soon.sort(byDue);

  const garage = (await garageBookings("j.garage_date <= ?", [today])).map((row) => ({
    assetType: row.asset_type, assetId: Number(row.asset_id), registration: row.registration, serviceType: row.service_type,
    what: LABELS[row.service_type] || row.service_type,
    detail: row.garage_date === today
      ? `Today${row.garage_name ? ` at ${row.garage_name}` : ""}`
      : `Garage day was ${ukDisplayDate(row.garage_date)}. Record the work, or choose a new day.`,
    tone: row.garage_date === today ? "info" : "warning"
  }));

  const [defectRows] = await db.query(
    `SELECT d.id, d.defect_type, d.severity, d.workflow_status, d.reported_at, d.trailer_id, d.vehicle_id,
            IF(d.trailer_id IS NOT NULL, t.registration_number, v.registration_number) AS registration
     FROM defect_reports d LEFT JOIN vehicles v ON v.id=d.vehicle_id LEFT JOIN trailers t ON t.id=d.trailer_id
     WHERE d.status<>'resolved' ORDER BY FIELD(d.severity,'critical','high','medium','low'), d.reported_at`
  );
  const defects = defectRows.map((row) => {
    const serious = ["critical", "high"].includes(row.severity);
    const planned = !["reported", "reviewed"].includes(row.workflow_status);
    return {
      assetType: row.trailer_id ? "trailer" : "vehicle", assetId: Number(row.trailer_id || row.vehicle_id), defectId: row.id,
      registration: row.registration || "", what: row.defect_type,
      detail: `${row.severity[0].toUpperCase()}${row.severity.slice(1)}, reported ${ukDisplayDate(row.reported_at)}, ${planned ? "repair planned" : "no repair planned"}`,
      tone: serious && !planned ? "danger" : "warning"
    };
  });

  const [approvals] = await db.query(
    `SELECT id, asset_type, asset_id, registration_snapshot, inspection_date, inspector_name FROM compliance_inspections
     WHERE qa_status='submitted' ORDER BY inspection_date`
  );
  const [recalls] = await db.query(
    `SELECT r.id, r.asset_type, r.asset_id, r.recall_reference, r.due_date, COALESCE(IF(r.asset_type='trailer', t.registration_number, v.registration_number), '') AS registration
     FROM compliance_recalls r LEFT JOIN vehicles v ON r.asset_type='vehicle' AND v.id=r.asset_id LEFT JOIN trailers t ON r.asset_type='trailer' AND t.id=r.asset_id
     WHERE r.status<>'verified' ORDER BY r.due_date`
  );
  const [[bills]] = await db.query(
    "SELECT COUNT(*) AS n FROM maintenance_jobs WHERE bill_status='pending' AND bill_amount_gbp IS NOT NULL AND status NOT IN ('cancelled','failed')"
  );
  const waiting = [
    ...approvals.map((row) => ({
      assetType: row.asset_type, assetId: Number(row.asset_id), registration: row.registration_snapshot, open: "compliance",
      what: "Inspection to approve", detail: `Done ${ukDisplayDate(row.inspection_date)} by ${row.inspector_name}`, tone: "warning"
    })),
    ...recalls.map((row) => ({
      assetType: row.asset_type, assetId: Number(row.asset_id), registration: row.registration, open: "compliance",
      what: `Safety recall ${row.recall_reference}`, detail: `Due ${ukDisplayDate(row.due_date)}, ${whenText(today, dateOf(row.due_date))}`,
      tone: dateOf(row.due_date) < today ? "danger" : "warning"
    }))
  ];

  const groups = [
    { key: "late", title: "Late or expired", items: late },
    { key: "garage", title: "Garage today", items: garage },
    { key: "defects", title: "Open defects", items: defects },
    { key: "waiting", title: "Waiting for you", items: waiting },
    { key: "soon", title: `Due in the next ${LOOK_AHEAD_DAYS} days`, items: soon },
    { key: "missing", title: "Dates not recorded", items: missing },
    { key: "offRoad", title: "Off road", items: offRoad }
  ].filter((group) => group.items.length);
  return { date: today, groups, billsToApprove: Number(bills.n || 0), fleet: assets.length };
}

const GARAGE_WORK = ["MOT", "Tacho Calibration", INSPECTION, "Full Service"];
const PAPERWORK = ["Insurance", "Road Tax"];

// GET /api/maintenance/week?start=YYYY-MM-DD. One row per piece of garage work that has to be done by the end of that
// week or is booked in it, with the jobs of the truck per day, so a free day is easy to see.
async function weekPlan(anyDay) {
  const today = ukDateKey();
  const start = mondayOf(anyDay || addDays(today, 7));
  const days = Array.from({ length: 7 }, (_item, index) => addDays(start, index));
  const end = days[6];
  const assets = await loadAssets();
  const booked = await garageBookings("1=1", []);
  const bookingOf = (type, id, serviceType) => booked.find((row) => row.asset_type === type && Number(row.asset_id) === id && row.service_type === serviceType);

  const rows = [];
  const paperwork = [];
  for (const asset of assets) {
    const base = { assetType: asset.type, assetId: asset.id, registration: asset.registration, offRoad: asset.offRoad };
    for (const serviceType of GARAGE_WORK) {
      const due = asset.due[serviceType];
      const booking = bookingOf(asset.type, asset.id, serviceType);
      const inWeek = booking && booking.garage_date >= start && booking.garage_date <= end;
      if (!inWeek && !(due && due <= end)) continue;
      // Booked for another week: it is on that week's plan.
      if (booking && !inWeek && booking.garage_date >= today) continue;
      rows.push({
        ...base, serviceType, what: LABELS[serviceType], dueBy: due ? lastDay(serviceType, due) : "",
        late: Boolean(due && lastDay(serviceType, due) < today), jobId: booking?.id || null,
        garageDate: booking?.garage_date || "", garageName: booking?.garage_name || ""
      });
    }
    for (const serviceType of PAPERWORK) {
      const due = asset.due[serviceType];
      if (due && due <= end) paperwork.push({ ...base, serviceType, what: LABELS[serviceType], dueBy: due, late: due < today });
    }
  }
  // Repairs of reported defects.
  const [repairs] = await db.query(
    `SELECT j.id, j.asset_type, COALESCE(j.trailer_id, j.vehicle_id) AS asset_id, j.service_type, j.garage_name, DATE_FORMAT(j.due_date, '%Y-%m-%d') AS due,
            DATE_FORMAT(j.garage_date, '%Y-%m-%d') AS garage_date
     FROM maintenance_jobs j WHERE j.defect_id IS NOT NULL AND j.status IN ('planned','booked','in_progress')`
  );
  for (const row of repairs) {
    const inWeek = row.garage_date && row.garage_date >= start && row.garage_date <= end;
    if (!inWeek && (row.garage_date >= today || row.due > end)) continue;
    const asset = assets.find((item) => item.type === row.asset_type && item.id === Number(row.asset_id));
    if (!asset) continue;
    rows.push({
      assetType: asset.type, assetId: asset.id, registration: asset.registration, offRoad: asset.offRoad, serviceType: row.service_type,
      what: `Repair: ${row.service_type}`, dueBy: row.due, late: row.due < today, jobId: row.id, garageDate: row.garage_date || "", garageName: row.garage_name || "", repair: true
    });
  }

  const ids = (type) => rows.filter((row) => row.assetType === type).map((row) => row.assetId);
  const windows = { vehicle: await jobWindows(db, "vehicle", ids("vehicle")), trailer: await jobWindows(db, "trailer", ids("trailer")) };
  for (const row of rows) {
    const own = (windows[row.assetType].get(row.assetId) || []).filter((job) => job.start);
    row.jobs = Object.fromEntries(days.map((day) => [day, own.filter((job) => job.start < `${day}T18:00` && job.end > `${day}T06:00`).map((job) => job.code)]).filter(([, codes]) => codes.length));
  }
  rows.sort((a, b) => Number(b.late) - Number(a.late) || (a.dueBy || "9").localeCompare(b.dueBy || "9") || a.registration.localeCompare(b.registration));
  paperwork.sort((a, b) => a.dueBy.localeCompare(b.dueBy));
  const [garages] = await db.query(
    "SELECT garage_name FROM maintenance_jobs WHERE COALESCE(garage_name,'') NOT IN ('','-') GROUP BY garage_name ORDER BY COUNT(*) DESC, garage_name LIMIT 30"
  );
  return { today, start, end, days, rows, paperwork, garages: garages.map((row) => row.garage_name) };
}

module.exports = { GARAGE_WORK, INSPECTION, LABELS, addDays, dateOf, daysBetween, lastDay, loadAssets, mondayOf, todaySummary, weekPlan };
