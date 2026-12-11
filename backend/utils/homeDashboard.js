// "My dashboard": one home screen per office role (utils/workspaceRoles.js).
// Every dashboard answers the same three questions, in this order:
//   attention  what needs me right now (each item says what is wrong and links to where to fix it)
//   kpis       the few numbers this role is judged on
//   panels     short working lists (tomorrow's jobs, expiring documents, money owed ...)
// The numbers come from the same rules the other pages use, so they always agree:
//   jobs, P&L, late / missed   jobController.listJobs (same code as the Jobs page)
//   road-legal trucks / drivers utils/dispatchCompliance.js     fleet counts  utils/fleetCounts.js
// Money (revenue, cost, profit, invoices) is only built for roles allowed to see it.
const db = require("../db/connection");
const { assetBlockers, driverBlockers } = require("./dispatchCompliance");
const { fleetCounts } = require("./fleetCounts");
const { ukDateKey } = require("./maintenanceDates");
const { WORKSPACE_ROLES } = require("./workspaceRoles");

const OPEN = ["planned", "loading", "active"];
const DAY_MS = 86400000;

const addDays = (key, days) => {
  const date = new Date(`${key}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};
const dateOf = (value) => (value ? String(value).slice(0, 10) : "");
const money = (value) => Math.round(Number(value || 0) * 100) / 100;
const GBP = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP", minimumFractionDigits: 2, maximumFractionDigits: 2 });
const gbp = (value) => GBP.format(money(value));
const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
const daysBetween = (fromKey, toKey) => Math.round((new Date(`${toKey}T12:00:00Z`) - new Date(`${fromKey}T12:00:00Z`)) / DAY_MS);
const fmtDay = (key) => {
  if (!key) return "—";
  const [y, m, d] = key.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-GB", { day: "2-digit", month: "short", timeZone: "UTC" });
};
const inDays = (today, key) => {
  const n = daysBetween(today, key);
  if (n < 0) return `${-n} day${n === -1 ? "" : "s"} ago`;
  if (n === 0) return "today";
  if (n === 1) return "tomorrow";
  return `in ${n} days`;
};

// Runs the Jobs page's own list handler, so every job number here matches the Jobs page exactly.
async function loadJobs() {
  const { listJobs } = require("../controllers/jobController");
  let body = null;
  let status = 200;
  const res = { status(code) { status = code; return this; }, json(data) { body = data; return this; } };
  await listJobs({ query: {}, params: {}, headers: {}, body: {}, sessionUser: { id: 0, role: "admin", name: "Dashboard" } }, res);
  if (status >= 400 || !body) throw new Error(body?.message || "Jobs could not be loaded.");
  return body.jobs || [];
}

const jobLink = (job) => `/admin/jobs/${job.id}`;
const jobTitle = (job) => `${job.code} · ${job.customer || "No customer"}`;
const isOpen = (job) => OPEN.includes(job.status);

// ── Shared building blocks ─────────────────────────────────────────────────────────────────────────

async function complianceSnapshot(today) {
  const [vehicles] = await db.query("SELECT id, registration_number, status, mot_expiry, insurance_expiry, road_tax_expiry FROM vehicles");
  const [trailers] = await db.query("SELECT id, COALESCE(registration_number, trailer_code) AS registration_number, trailer_code, status, mot_expiry FROM trailers");
  const [drivers] = await db.query(
    `SELECT id, full_name, employee_code, shift_status, license_expiry, medical_expiry, cpc_expiry, tacho_card_expiry, dvla_check_date
     FROM drivers WHERE archived_at IS NULL`
  );
  const vehicleBlocks = await assetBlockers(db, "vehicle", vehicles.map((row) => row.id));
  const trailerBlocks = await assetBlockers(db, "trailer", trailers.map((row) => row.id));
  const driverBlocks = await driverBlockers(db, drivers.map((row) => row.id));

  // Documents running out in the next 30 days (already-expired ones are in the blockers above).
  const soon = addDays(today, 30);
  const expiring = [];
  const pushIfSoon = (key, item) => {
    const day = dateOf(key);
    if (day && day >= today && day <= soon) expiring.push({ ...item, date: day });
  };
  for (const v of vehicles) {
    pushIfSoon(v.mot_expiry, { what: "MOT", who: v.registration_number, to: `/admin/vehicles/${v.id}` });
    pushIfSoon(v.insurance_expiry, { what: "Insurance", who: v.registration_number, to: `/admin/vehicles/${v.id}` });
    pushIfSoon(v.road_tax_expiry, { what: "Road tax", who: v.registration_number, to: `/admin/vehicles/${v.id}` });
  }
  for (const t of trailers) pushIfSoon(t.mot_expiry, { what: "Annual test", who: t.registration_number, to: "/admin/vehicles" });
  for (const d of drivers) {
    pushIfSoon(d.license_expiry, { what: "Driving licence", who: d.full_name, to: `/admin/drivers/${d.id}` });
    pushIfSoon(d.medical_expiry, { what: "D4 medical", who: d.full_name, to: `/admin/drivers/${d.id}` });
    pushIfSoon(d.cpc_expiry, { what: "Driver CPC", who: d.full_name, to: `/admin/drivers/${d.id}` });
    pushIfSoon(d.tacho_card_expiry, { what: "Tacho card", who: d.full_name, to: `/admin/drivers/${d.id}` });
    if (d.dvla_check_date) {
      const next = new Date(`${dateOf(d.dvla_check_date)}T12:00:00Z`);
      next.setUTCMonth(next.getUTCMonth() + 6);
      pushIfSoon(next.toISOString().slice(0, 10), { what: "DVLA licence check", who: d.full_name, to: `/admin/drivers/${d.id}` });
    }
  }
  expiring.sort((a, b) => a.date.localeCompare(b.date));
  return { vehicles, trailers, drivers, vehicleBlocks, trailerBlocks, driverBlocks, expiring };
}

async function unreadDriverMessages() {
  try {
    const [rows] = await db.query(
      `SELECT d.id, d.full_name, COUNT(*) AS unread, MAX(m.sent_at) AS last_at,
              SUBSTRING_INDEX(GROUP_CONCAT(m.body ORDER BY m.sent_at DESC SEPARATOR '\\n'), '\\n', 1) AS last_body
       FROM driver_messages m JOIN drivers d ON d.id = m.driver_id
       WHERE m.sender_role = 'driver' AND m.is_read = 0
       GROUP BY d.id, d.full_name ORDER BY last_at DESC`
    );
    return rows;
  } catch (error) {
    if (error.code === "ER_NO_SUCH_TABLE") return [];
    throw error;
  }
}

async function invoiceSnapshot(today) {
  const [rows] = await db.query(
    `SELECT i.id, i.invoice_no, i.trip_id, i.client_name, i.payment_status, i.due_date, i.issued_at,
            COALESCE(i.total_gbp, i.amount_gbp, 0) AS total,
            COALESCE((SELECT SUM(p.amount_gbp) FROM invoice_payments p WHERE p.invoice_id = i.id), 0) AS paid
     FROM invoices i WHERE i.deleted_at IS NULL`
  );
  const open = rows
    .filter((row) => !["paid", "draft"].includes(row.payment_status))
    .map((row) => ({ ...row, balance: money(Number(row.total) - Number(row.paid)), due: dateOf(row.due_date) }))
    .filter((row) => row.balance > 0);
  const overdue = open.filter((row) => row.due && row.due < today);
  const monthStart = `${today.slice(0, 7)}-01`;
  const [[paidMonth]] = await db.query(
    "SELECT COALESCE(SUM(amount_gbp), 0) AS total FROM invoice_payments WHERE payment_date >= ? AND payment_date <= ?",
    [monthStart, today]
  );
  return { rows, open, overdue, invoicedTripIds: new Set(rows.filter((row) => row.trip_id).map((row) => Number(row.trip_id))), paidThisMonth: money(paidMonth.total) };
}

async function payoutsDue(today) {
  try {
    const [rows] = await db.query(
      `SELECT id, payout_reference, vendor_name, amount_gbp, due_date, payout_status FROM vendor_payouts
       WHERE deleted_at IS NULL AND payout_status <> 'paid' AND due_date <= ? ORDER BY due_date`,
      [addDays(today, 14)]
    );
    return rows;
  } catch (error) {
    if (["ER_NO_SUCH_TABLE", "ER_BAD_FIELD_ERROR"].includes(error.code)) return [];
    throw error;
  }
}

// Completed jobs in a date window (by collection date), with the same P&L the Jobs page shows.
function profitWindow(jobs, fromKey, toKey) {
  const done = jobs.filter((job) => job.status === "completed" && dateOf(job.departureRaw) >= fromKey && dateOf(job.departureRaw) <= toKey);
  const priced = done.filter((job) => job.freightValue != null && job.economics);
  const revenue = money(priced.reduce((sum, job) => sum + Number(job.freightValue), 0));
  const cost = money(priced.reduce((sum, job) => sum + Number(job.economics.totalCost), 0));
  return { jobs: done, priced, revenue, cost, profit: money(revenue - cost), unpriced: done.length - priced.length };
}

// ── Role dashboards ────────────────────────────────────────────────────────────────────────────────

async function plannerHome({ today }) {
  const jobs = await loadJobs();
  const tomorrow = addDays(today, 1);
  const fleet = await fleetCounts(db);
  const messages = await unreadDriverMessages();
  // One line per job: the first (most serious) problem leads, later ones are added to the same line.
  const byJob = new Map();
  const attention = {
    push(item) {
      const existing = item.jobId && byJob.get(item.jobId);
      if (existing) { existing.detail += ` · ${item.short || item.detail}`; return; }
      if (item.jobId) byJob.set(item.jobId, item);
      list.push(item);
    }
  };
  const list = [];

  for (const job of jobs.filter((item) => isOpen(item) && item.complianceIssues?.length)) {
    attention.push({ jobId: job.id, tone: "danger", title: jobTitle(job), detail: `Do not dispatch: ${job.complianceIssues.join(" · ")}`, action: { label: "Fix assignment", to: jobLink(job) } });
  }
  for (const job of jobs.filter((item) => item.status === "blocked")) {
    attention.push({ jobId: job.id, tone: "danger", title: jobTitle(job), detail: `Blocked · ${job.cancellationReason || "no reason recorded"}`, action: { label: "Open job", to: jobLink(job) } });
  }
  for (const job of jobs.filter((item) => isOpen(item) && item.missed)) {
    attention.push({ jobId: job.id, tone: "danger", title: jobTitle(job), detail: `Missed collection — planned ${job.departure}, nothing recorded`, action: { label: "Open job", to: jobLink(job) } });
  }
  for (const job of jobs.filter((item) => isOpen(item) && item.etaRisk && !item.missed)) {
    attention.push({ jobId: job.id, tone: "warning", title: jobTitle(job), detail: `Running late · ETA ${job.eta}${job.driverAssigned ? ` · ${job.driver}` : ""}`, action: { label: "Open job", to: jobLink(job) } });
  }
  const soonKey = addDays(today, 2);
  const unassigned = jobs.filter((job) => job.status === "planned" && (!job.driverAssigned || !job.vehicleAssigned) && dateOf(job.departureRaw) <= soonKey);
  for (const job of unassigned) {
    const missing = [!job.driverAssigned && "driver", !job.vehicleAssigned && "truck"].filter(Boolean).join(" and ");
    attention.push({ jobId: job.id, tone: "warning", title: jobTitle(job), detail: `No ${missing} · collects ${job.departure}`, short: `No ${missing}`, action: { label: "Assign", to: `/admin/planning?day=${dateOf(job.departureRaw) < today ? today : dateOf(job.departureRaw)}` } });
  }

  const todayJobs = jobs.filter((job) => dateOf(job.departureRaw) === today && job.status !== "cancelled");
  const tomorrowJobs = jobs.filter((job) => dateOf(job.departureRaw) === tomorrow && job.status !== "cancelled");

  const [vehicles] = await db.query("SELECT id, registration_number, truck_type, current_location FROM vehicles WHERE id IN (?)", [[...fleet.freeIds, 0]]);
  const [drivers] = await db.query(
    `SELECT d.id, d.full_name, d.employee_code FROM drivers d
     WHERE d.archived_at IS NULL AND d.shift_status = 'ready' AND d.compliance_status <> 'blocked'
       AND NOT EXISTS (SELECT 1 FROM trips t WHERE t.driver_id = d.id AND t.deleted_at IS NULL
                         AND (t.dispatch_status IN ('loading','active')
                              OR (t.dispatch_status = 'planned' AND DATE(t.planned_departure) <= CURDATE())))
     ORDER BY d.full_name`
  );
  const blocked = await driverBlockers(db, drivers.map((row) => row.id));
  const readyDrivers = drivers.filter((row) => !blocked.has(Number(row.id)));

  return {
    attention: list,
    kpis: [
      { label: "Jobs today", value: todayJobs.length, hint: `${todayJobs.filter((job) => job.status === "completed").length} delivered`, to: "/admin/jobs" },
      { label: "On the road", value: fleet.onRoad, hint: `${fleet.booked} booked, not started`, to: "/admin/tracking" },
      { label: "Need assigning (48h)", value: unassigned.length, tone: unassigned.length ? "warning" : "success", to: "/admin/jobs" },
      { label: "Free legal trucks", value: fleet.free, hint: `${fleet.notLegal} not road-legal`, tone: fleet.free ? "success" : "warning", to: "/admin/vehicles" },
      { label: "Ready drivers", value: readyDrivers.length, tone: readyDrivers.length ? "success" : "warning", to: "/admin/drivers" },
      { label: "Unread driver messages", value: messages.reduce((sum, row) => sum + Number(row.unread), 0), tone: messages.length ? "warning" : "neutral", to: "/admin/drivers" }
    ],
    panels: [
      {
        key: "tomorrow", title: `Tomorrow · ${fmtDay(tomorrow)}`, to: "/admin/planning", empty: "No jobs booked for tomorrow yet.",
        rows: tomorrowJobs.map((job) => ({
          primary: job.code, secondary: `${job.customer} · ${job.departure.split(", ")[1] || job.departure}`,
          meta: job.driverAssigned && job.vehicleAssigned ? `${job.driver} · ${job.vehicle}` : "Needs assigning",
          tone: job.driverAssigned && job.vehicleAssigned ? (job.complianceIssues?.length ? "danger" : "success") : "warning",
          to: jobLink(job)
        }))
      },
      {
        key: "trucks", title: "Free legal trucks", to: "/admin/vehicles", empty: "No truck is free and road-legal right now.",
        rows: vehicles.map((v) => ({ primary: v.registration_number, secondary: [v.truck_type || "Truck", v.current_location || "location not shared"].join(" · "), meta: "Free", tone: "success", to: `/admin/vehicles/${v.id}` }))
      },
      {
        key: "drivers", title: "Ready drivers", to: "/admin/drivers", empty: "No driver is ready, legal and free.",
        rows: readyDrivers.map((d) => ({ primary: d.full_name, secondary: d.employee_code || "", meta: "Ready", tone: "success", to: `/admin/drivers/${d.id}` }))
      },
      {
        key: "messages", title: "Driver messages", to: "/admin/drivers", empty: "No unread messages.",
        rows: messages.map((m) => ({ primary: m.full_name, secondary: String(m.last_body || "").slice(0, 90), meta: `${m.unread} unread`, tone: "warning", to: `/admin/drivers/${m.id}` }))
      }
    ]
  };
}

async function transportManagerHome({ today }) {
  const snap = await complianceSnapshot(today);
  const attention = [];
  const vehicleById = new Map(snap.vehicles.map((row) => [Number(row.id), row]));
  for (const [id, item] of snap.vehicleBlocks) {
    const vor = item.hard.includes("Off road (VOR)");
    if (vor && item.all.length === 1) continue; // VOR on its own is the workshop's queue, not a legal risk.
    attention.push({
      tone: item.hard.length ? "danger" : "warning",
      title: `${item.registration} · ${vehicleById.get(id)?.status === "available" ? "marked available" : vehicleById.get(id)?.status || "truck"}`,
      detail: item.all.filter((reason) => reason !== "Off road (VOR)").join(" · "),
      action: { label: "Open truck", to: `/admin/vehicles/${id}` }
    });
  }
  for (const [, item] of snap.trailerBlocks) {
    if (item.hard.includes("Off road (VOR)") && item.all.length === 1) continue;
    attention.push({ tone: item.hard.length ? "danger" : "warning", title: `Trailer ${item.registration}`, detail: item.all.filter((r) => r !== "Off road (VOR)").join(" · "), action: { label: "Open fleet", to: "/admin/vehicles" } });
  }
  for (const [id, item] of snap.driverBlocks) {
    attention.push({ tone: item.hard.length ? "danger" : "warning", title: item.name || `Driver ${id}`, detail: item.all.join(" · "), action: { label: "Open driver", to: `/admin/drivers/${id}` } });
  }
  attention.sort((a, b) => (a.tone === b.tone ? 0 : a.tone === "danger" ? -1 : 1));

  const [overrides] = await db.query(
    `SELECT actor_name, entity_id, reason, created_at FROM activity_logs
     WHERE action_key = 'compliance_override' AND created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)
     ORDER BY created_at DESC LIMIT 20`
  ).catch(() => [[]]);
  const [defects] = await db.query(
    `SELECT d.id, d.defect_type, d.severity, d.reported_at, d.reported_by, COALESCE(v.registration_number, t.trailer_code) AS reg
     FROM defect_reports d LEFT JOIN vehicles v ON v.id = d.vehicle_id LEFT JOIN trailers t ON t.id = d.trailer_id
     WHERE d.status <> 'resolved' AND d.reported_at >= DATE_SUB(NOW(), INTERVAL 7 DAY)
     ORDER BY FIELD(d.severity,'critical','high','medium','low'), d.reported_at DESC LIMIT 20`
  );
  const illegalAssets = [...snap.vehicleBlocks.values(), ...snap.trailerBlocks.values()].filter((item) => item.all.some((r) => r !== "Off road (VOR)")).length;
  const overdueInspections = [...snap.vehicleBlocks.values(), ...snap.trailerBlocks.values()].filter((item) => item.inspectionDue).length;
  const hardDrivers = [...snap.driverBlocks.values()].filter((item) => item.hard.length).length;

  return {
    attention,
    kpis: [
      { label: "Not road-legal", value: illegalAssets, hint: "Trucks & trailers failing a legal check", tone: illegalAssets ? "danger" : "success", to: "/admin/maintenance" },
      { label: "Drivers not cleared", value: snap.driverBlocks.size, hint: `${hardDrivers} blocked`, tone: snap.driverBlocks.size ? "danger" : "success", to: "/admin/drivers" },
      { label: "Expiring in 30 days", value: snap.expiring.length, tone: snap.expiring.length ? "warning" : "success" },
      { label: "Safety inspections overdue", value: overdueInspections, tone: overdueInspections ? "danger" : "success", to: "/admin/maintenance" },
      { label: "Overrides (30 days)", value: overrides.length, hint: "Dispatched despite a soft block", tone: overrides.length ? "warning" : "neutral", to: "/admin/activity" }
    ],
    panels: [
      {
        key: "expiring", title: "Expiring in the next 30 days", empty: "Nothing expires in the next 30 days.",
        rows: snap.expiring.map((item) => ({ primary: `${item.what} · ${item.who}`, secondary: fmtDay(item.date), meta: inDays(today, item.date), tone: daysBetween(today, item.date) <= 7 ? "danger" : "warning", to: item.to }))
      },
      {
        key: "defects", title: "Defects reported this week", to: "/admin/maintenance", empty: "No open defects reported in the last 7 days.",
        rows: defects.map((d) => ({ primary: `${d.reg || "Asset"} · ${d.defect_type}`, secondary: `${d.reported_by || "Reported"} · ${fmtDay(dateOf(d.reported_at))}`, meta: d.severity, tone: ["critical", "high"].includes(d.severity) ? "danger" : "warning", to: "/admin/maintenance" }))
      },
      {
        key: "overrides", title: "Compliance overrides (30 days)", to: "/admin/activity", empty: "No overrides. Every job went out fully compliant.",
        rows: overrides.map((o) => ({ primary: o.reason || "No reason", secondary: `${o.actor_name || "Admin"} · ${fmtDay(dateOf(o.created_at))}`, meta: o.entity_id ? `Job #${o.entity_id}` : "", tone: "warning", to: o.entity_id ? `/admin/jobs/${o.entity_id}` : "/admin/activity" }))
      }
    ]
  };
}

async function workshopHome({ today }) {
  const weekEnd = addDays(today, 7);
  const [vor] = await db.query("SELECT id, registration_number, status FROM vehicles WHERE status IN ('maintenance','stopped') ORDER BY registration_number");
  const [due] = await db.query(
    `SELECT j.id, j.job_number, j.service_type, j.due_date, j.status, j.garage_name, j.assigned_mechanic,
            COALESCE(v.registration_number, t.trailer_code) AS reg
     FROM maintenance_jobs j LEFT JOIN vehicles v ON v.id = j.vehicle_id LEFT JOIN trailers t ON t.id = j.trailer_id
     WHERE j.status NOT IN ('completed','cancelled') AND j.due_date <= ? ORDER BY j.due_date LIMIT 50`,
    [weekEnd]
  );
  const [defects] = await db.query(
    `SELECT d.id, d.defect_type, d.description, d.severity, d.workflow_status, d.reported_at,
            COALESCE(v.registration_number, t.trailer_code) AS reg
     FROM defect_reports d LEFT JOIN vehicles v ON v.id = d.vehicle_id LEFT JOIN trailers t ON t.id = d.trailer_id
     WHERE d.status <> 'resolved' ORDER BY FIELD(d.severity,'critical','high','medium','low'), d.reported_at LIMIT 50`
  );
  const [lowStock] = await db.query(
    "SELECT id, part_name, stock_qty, reorder_level, supplier FROM maintenance_inventory WHERE stock_qty <= reorder_level ORDER BY stock_qty LIMIT 30"
  ).catch(() => [[]]);
  const [bills] = await db.query(
    "SELECT COUNT(*) AS n FROM maintenance_jobs WHERE bill_status = 'pending' AND bill_amount_gbp IS NOT NULL"
  ).catch(() => [[{ n: 0 }]]);

  const attention = [];
  for (const d of defects.filter((row) => ["critical", "high"].includes(row.severity) && ["reported", "reviewed"].includes(row.workflow_status))) {
    attention.push({ tone: "danger", title: `${d.reg || "Asset"} · ${d.defect_type}`, detail: `${d.severity[0].toUpperCase()}${d.severity.slice(1)} defect, no repair booked · ${String(d.description || "").slice(0, 80)}`, action: { label: "Book repair", to: "/admin/maintenance" } });
  }
  for (const j of due.filter((row) => dateOf(row.due_date) < today)) {
    attention.push({ tone: "danger", title: `${j.reg || "Asset"} · ${j.service_type}`, detail: `Overdue since ${fmtDay(dateOf(j.due_date))}${j.garage_name ? ` · ${j.garage_name}` : ""}`, action: { label: "Open", to: "/admin/maintenance" } });
  }

  return {
    attention,
    kpis: [
      { label: "Off road (VOR)", value: vor.length, tone: vor.length ? "danger" : "success", to: "/admin/maintenance" },
      { label: "Open defects", value: defects.length, hint: `${defects.filter((d) => ["critical", "high"].includes(d.severity)).length} high / critical`, tone: defects.length ? "warning" : "success", to: "/admin/maintenance" },
      { label: "Due in 7 days", value: due.length, hint: `${due.filter((j) => dateOf(j.due_date) < today).length} overdue`, tone: due.some((j) => dateOf(j.due_date) < today) ? "danger" : "neutral", to: "/admin/maintenance" },
      { label: "Parts to reorder", value: lowStock.length, tone: lowStock.length ? "warning" : "success", to: "/admin/maintenance" },
      { label: "Garage bills to approve", value: Number(bills[0]?.n || 0), tone: Number(bills[0]?.n) ? "warning" : "neutral", to: "/admin/maintenance" }
    ],
    panels: [
      {
        key: "week", title: "Workshop plan · next 7 days", to: "/admin/maintenance", empty: "Nothing booked for the next 7 days.",
        rows: due.map((j) => ({ primary: `${j.reg || "Asset"} · ${j.service_type}`, secondary: [j.garage_name, j.assigned_mechanic].filter(Boolean).join(" · ") || j.job_number, meta: `${fmtDay(dateOf(j.due_date))} · ${inDays(today, dateOf(j.due_date))}`, tone: dateOf(j.due_date) < today ? "danger" : "neutral", to: "/admin/maintenance" }))
      },
      {
        key: "vor", title: "Off road now", to: "/admin/maintenance", empty: "Every truck is on the road.",
        rows: vor.map((v) => ({ primary: v.registration_number, secondary: v.status === "stopped" ? "Stopped" : "In maintenance", meta: "VOR", tone: "danger", to: `/admin/vehicles/${v.id}` }))
      },
      {
        key: "defects", title: "Open defects", to: "/admin/maintenance", empty: "No open defects.",
        rows: defects.map((d) => ({ primary: `${d.reg || "Asset"} · ${d.defect_type}`, secondary: String(d.description || "").slice(0, 80), meta: `${d.severity} · ${d.workflow_status}`, tone: ["critical", "high"].includes(d.severity) ? "danger" : "warning", to: "/admin/maintenance" }))
      },
      {
        key: "stock", title: "Parts to reorder", to: "/admin/maintenance", empty: "Stock levels are fine.",
        rows: lowStock.map((p) => ({ primary: p.part_name, secondary: p.supplier || "No supplier", meta: `${p.stock_qty} left (reorder at ${p.reorder_level})`, tone: Number(p.stock_qty) <= 0 ? "danger" : "warning", to: "/admin/maintenance" }))
      }
    ]
  };
}

async function financeHome({ today }) {
  const jobs = await loadJobs();
  const inv = await invoiceSnapshot(today);
  const payouts = await payoutsDue(today);
  const delivered = jobs.filter((job) => job.status === "completed");
  const readyToInvoice = delivered.filter((job) => ["uploaded", "verified"].includes(job.podStatus) && !inv.invoicedTripIds.has(Number(job.id)));
  const podMissing = delivered.filter((job) => !["uploaded", "verified"].includes(job.podStatus) && !inv.invoicedTripIds.has(Number(job.id)));
  const sum = (list, pick) => money(list.reduce((total, item) => total + Number(pick(item) || 0), 0));
  const bucket = (row) => {
    const late = daysBetween(row.due, today);
    return late > 90 ? "90+ days" : late > 60 ? "61–90 days" : late > 30 ? "31–60 days" : "1–30 days";
  };

  const attention = [];
  for (const row of [...inv.overdue].sort((a, b) => a.due.localeCompare(b.due)).slice(0, 15)) {
    attention.push({ tone: daysBetween(row.due, today) > 30 ? "danger" : "warning", title: `${row.invoice_no} · ${row.client_name}`, detail: `${gbp(row.balance)} overdue · due ${fmtDay(row.due)} (${daysBetween(row.due, today)} days late)`, action: { label: "Chase", to: `/admin/billing/${row.id}` } });
  }
  if (readyToInvoice.length) {
    attention.push({ tone: "warning", title: `${readyToInvoice.length} delivered job${readyToInvoice.length === 1 ? "" : "s"} not invoiced`, detail: `${gbp(sum(readyToInvoice, (job) => job.freightValue))} waiting to be billed (POD received)`, action: { label: "Create invoice", to: `/admin/billing/new?trip=${readyToInvoice[0].id}` } });
  }
  for (const p of payouts.filter((row) => row.payout_status === "hold")) {
    attention.push({ tone: "warning", title: `${p.payout_reference} · ${p.vendor_name}`, detail: `Payout on hold · ${gbp(money(p.amount_gbp))}`, action: { label: "Review", to: "/admin/finance" } });
  }

  return {
    attention,
    kpis: [
      { label: "Ready to invoice", value: sum(readyToInvoice, (job) => job.freightValue), format: "money", hint: `${plural(readyToInvoice.length, "job")} with POD`, tone: readyToInvoice.length ? "warning" : "success", to: "/admin/billing" },
      { label: "Owed to us", value: sum(inv.open, (row) => row.balance), format: "money", hint: plural(inv.open.length, "open invoice"), to: "/admin/billing" },
      { label: "Overdue", value: sum(inv.overdue, (row) => row.balance), format: "money", hint: plural(inv.overdue.length, "invoice"), tone: inv.overdue.length ? "danger" : "success", to: "/admin/billing" },
      { label: "Received this month", value: inv.paidThisMonth, format: "money", tone: "success", to: "/admin/billing" },
      { label: "Payouts due (14 days)", value: sum(payouts, (row) => row.amount_gbp), format: "money", hint: plural(payouts.length, "payment"), to: "/admin/finance" }
    ],
    panels: [
      {
        key: "ready", title: "Ready to invoice", to: "/admin/billing", empty: "Every delivered job with a POD is invoiced.",
        rows: readyToInvoice.map((job) => ({ primary: job.code, secondary: `${job.customer} · delivered ${job.actualArrival !== "—" ? job.actualArrival : job.eta}`, meta: job.freight, tone: "warning", to: `/admin/billing/new?trip=${job.id}` }))
      },
      {
        key: "aging", title: "Overdue by age", to: "/admin/billing", empty: "No overdue invoices.",
        rows: ["1–30 days", "31–60 days", "61–90 days", "90+ days"].map((label) => {
          const list = inv.overdue.filter((row) => bucket(row) === label);
          return { primary: label, secondary: `${list.length} invoice${list.length === 1 ? "" : "s"}`, meta: `${gbp(sum(list, (row) => row.balance))}`, tone: list.length ? (label === "1–30 days" ? "warning" : "danger") : "neutral", to: "/admin/billing" };
        }).filter((row) => !row.secondary.startsWith("0 "))
      },
      {
        key: "pod", title: "Delivered, POD missing (cannot invoice)", to: "/admin/jobs", empty: "No delivered job is missing its POD.",
        rows: podMissing.map((job) => ({ primary: job.code, secondary: `${job.customer} · ${job.driver}`, meta: job.freight, tone: "warning", to: jobLink(job) }))
      },
      {
        key: "payouts", title: "Payouts due in 14 days", to: "/admin/finance", empty: "No payouts due.",
        rows: payouts.map((p) => ({ primary: `${p.payout_reference} · ${p.vendor_name}`, secondary: `Due ${fmtDay(dateOf(p.due_date))} · ${p.payout_status}`, meta: `${gbp(money(p.amount_gbp))}`, tone: dateOf(p.due_date) < today ? "danger" : "neutral", to: "/admin/finance" }))
      }
    ]
  };
}

async function customerServiceHome({ today }) {
  const jobs = await loadJobs();
  const todayJobs = jobs.filter((job) => dateOf(job.departureRaw) === today && job.status !== "cancelled");
  const late = jobs.filter((job) => isOpen(job) && (job.etaRisk || job.missed));
  const failed = jobs.filter((job) => job.status === "failed" && dateOf(job.departureRaw) >= addDays(today, -7));
  const podPending = jobs.filter((job) => job.status === "completed" && !["uploaded", "verified"].includes(job.podStatus));

  const attention = [
    ...late.map((job) => ({ tone: "danger", title: jobTitle(job), detail: `${job.missed ? "Collection missed" : "Running late"} · tell ${job.customerContact && job.customerContact !== "—" ? job.customerContact : "the customer"}${job.customerPhone && job.customerPhone !== "—" ? ` (${job.customerPhone})` : ""} before they call`, action: { label: "Open job", to: jobLink(job) } })),
    ...failed.map((job) => ({ tone: "danger", title: jobTitle(job), detail: `Delivery failed · ${job.cancellationReason || "reason not recorded"}`, action: { label: "Open job", to: jobLink(job) } }))
  ];
  const byCustomer = new Map();
  for (const job of todayJobs) {
    const entry = byCustomer.get(job.customer) || { name: job.customer, total: 0, late: 0, done: 0 };
    entry.total += 1;
    if (job.etaRisk || job.missed) entry.late += 1;
    if (job.status === "completed") entry.done += 1;
    byCustomer.set(job.customer, entry);
  }
  const statusText = (job) => (job.status === "active" ? "On the road" : job.status === "loading" ? "Loading" : job.status === "completed" ? "Delivered" : job.status === "planned" ? "Booked" : job.status);

  return {
    search: { placeholder: "Find a load: job number, customer reference, PO or place", to: "/admin/jobs?q=" },
    attention,
    kpis: [
      { label: "Loads today", value: todayJobs.length, to: "/admin/jobs" },
      { label: "Delivered today", value: todayJobs.filter((job) => job.status === "completed").length, tone: "success", to: "/admin/jobs" },
      { label: "Running late", value: late.length, tone: late.length ? "danger" : "success", to: "/admin/jobs" },
      { label: "POD to chase", value: podPending.length, tone: podPending.length ? "warning" : "success", to: "/admin/jobs" }
    ],
    panels: [
      {
        key: "today", title: `Today's loads · ${fmtDay(today)}`, to: "/admin/jobs", empty: "No loads today.",
        rows: todayJobs.map((job) => ({ primary: `${job.code} · ${job.customer}`, secondary: `${job.pickupAddress} → ${job.dropAddress}`, meta: job.etaRisk || job.missed ? "Late" : statusText(job), tone: job.etaRisk || job.missed ? "danger" : job.status === "completed" ? "success" : "neutral", to: jobLink(job) }))
      },
      {
        key: "customers", title: "Customers today", to: "/admin/customers", empty: "No customer loads today.",
        rows: [...byCustomer.values()].sort((a, b) => b.late - a.late).map((c) => ({ primary: c.name, secondary: `${c.total} load${c.total === 1 ? "" : "s"} · ${c.done} delivered`, meta: c.late ? `${c.late} late` : "On time", tone: c.late ? "danger" : "success", to: "/admin/customers" }))
      },
      {
        key: "pod", title: "POD to chase", to: "/admin/jobs", empty: "Every delivered load has a POD.",
        rows: podPending.map((job) => ({ primary: `${job.code} · ${job.customer}`, secondary: job.driver, meta: "POD pending", tone: "warning", to: jobLink(job) }))
      }
    ]
  };
}

async function ownerHome({ today }) {
  const jobs = await loadJobs();
  const week = profitWindow(jobs, addDays(today, -6), today);
  const lastWeek = profitWindow(jobs, addDays(today, -13), addDays(today, -7));
  const month = profitWindow(jobs, addDays(today, -29), today);
  const inv = await invoiceSnapshot(today);
  const fleet = await fleetCounts(db);
  const snap = await complianceSnapshot(today);
  const illegal = [...snap.vehicleBlocks.values()].filter((item) => item.all.some((r) => r !== "Off road (VOR)")).length;
  const sum = (list, pick) => money(list.reduce((total, item) => total + Number(pick(item) || 0), 0));
  const usable = fleet.total - fleet.offRoad;

  const byCustomer = new Map();
  for (const job of month.priced) {
    const entry = byCustomer.get(job.customer) || { name: job.customer, revenue: 0, cost: 0, jobs: 0 };
    entry.revenue += Number(job.freightValue);
    entry.cost += Number(job.economics.totalCost);
    entry.jobs += 1;
    byCustomer.set(job.customer, entry);
  }
  const customers = [...byCustomer.values()].map((c) => ({ ...c, profit: money(c.revenue - c.cost), margin: c.revenue ? Math.round(((c.revenue - c.cost) / c.revenue) * 100) : 0 })).sort((a, b) => a.margin - b.margin);
  const lossJobs = month.priced.filter((job) => Number(job.freightValue) - Number(job.economics.totalCost) < 0);

  const attention = [];
  if (illegal) attention.push({ tone: "danger", title: `${illegal} truck${illegal === 1 ? "" : "s"} not road-legal`, detail: "MOT, insurance, road tax, inspection or a serious defect. Your Transport Manager's red list.", action: { label: "See list", to: "/admin/maintenance" } });
  if (inv.overdue.length) attention.push({ tone: "danger", title: `${gbp(sum(inv.overdue, (row) => row.balance))} overdue from customers`, detail: `${inv.overdue.length} invoice${inv.overdue.length === 1 ? "" : "s"} past due date`, action: { label: "Open billing", to: "/admin/billing" } });
  for (const c of customers.filter((row) => row.profit < 0)) {
    attention.push({ tone: "warning", title: `${c.name} lost money in the last 30 days`, detail: `${c.jobs} job${c.jobs === 1 ? "" : "s"} · revenue ${gbp(money(c.revenue))} · cost ${gbp(money(c.cost))}`, action: { label: "Open customer", to: "/admin/customers" } });
  }

  // 8 rolling weeks of completed-job profit (same P&L as the Jobs page), oldest first; the last is this week.
  const weeks = Array.from({ length: 8 }, (_, index) => {
    const back = 7 - index;
    const to = addDays(today, -7 * back);
    const from = addDays(to, -6);
    const window = profitWindow(jobs, from, to);
    return { label: back === 0 ? "This week" : `w/c ${fmtDay(from)}`, from, to, revenue: window.revenue, cost: window.cost, value: window.profit, jobs: window.priced.length, current: back === 0 };
  });
  const anyHistory = weeks.some((item) => item.jobs > 0);
  const overdueTotal = sum(inv.overdue, (row) => row.balance);
  const openTotal = sum(inv.open, (row) => row.balance);
  const profitDelta = lastWeek.priced.length
    ? { text: `${week.profit >= lastWeek.profit ? "+" : "−"}${gbp(Math.abs(week.profit - lastWeek.profit))} vs last week`, direction: week.profit >= lastWeek.profit ? "up" : "down", good: week.profit >= lastWeek.profit }
    : null;

  return {
    attention,
    hero: {
      label: "Profit · last 7 days",
      value: week.profit,
      format: "money",
      delta: profitDelta,
      facts: [
        { label: "Revenue", value: week.revenue, format: "money" },
        { label: "Cost", value: week.cost, format: "money" },
        { label: "Margin", value: week.revenue ? Math.round((week.profit / week.revenue) * 100) : null, format: "percent" },
        { label: "Jobs", value: week.priced.length }
      ],
      seriesTitle: "Profit per week · last 8 weeks",
      series: weeks,
      empty: anyHistory ? null : {
        title: "No delivered jobs in the last 8 weeks",
        body: "Profit, revenue and margin appear here as soon as jobs with a freight price are completed.",
        action: { label: "Book a job", to: "/admin/jobs/new" }
      },
      to: "/admin/jobs"
    },
    kpis: [
      {
        label: "Owed by customers", value: openTotal, format: "money", icon: "cash",
        hint: overdueTotal ? `${gbp(overdueTotal)} overdue` : openTotal ? "Nothing overdue" : "No open invoices",
        tone: overdueTotal ? "danger" : "neutral", to: "/admin/billing",
        segments: openTotal ? [
          { label: "Overdue", value: overdueTotal, tone: "danger" },
          { label: "Not yet due", value: money(openTotal - overdueTotal), tone: "neutral" }
        ] : null
      },
      {
        label: "Profit · 30 days", value: month.profit, format: "money", icon: "trend",
        hint: month.priced.length ? `${month.priced.length} completed jobs${month.unpriced ? ` · ${month.unpriced} without price` : ""}` : "No completed jobs yet",
        tone: month.profit < 0 ? "danger" : month.priced.length ? "success" : "neutral", muted: !month.priced.length
      },
      {
        label: "Fleet in use", value: usable ? Math.round((fleet.onJob / usable) * 100) : 0, format: "percent", icon: "truck",
        hint: `${fleet.onJob} of ${usable} usable trucks on a job today`, to: "/admin/vehicles",
        meter: usable ? { value: fleet.onJob, max: usable } : null
      },
      {
        label: "Legal risks", value: illegal + snap.driverBlocks.size, icon: "shield",
        hint: `${illegal} truck${illegal === 1 ? "" : "s"} · ${snap.driverBlocks.size} driver${snap.driverBlocks.size === 1 ? "" : "s"}`,
        tone: illegal + snap.driverBlocks.size ? "danger" : "success", to: "/admin/maintenance"
      }
    ],
    panels: [
      {
        key: "fleet", kind: "segments", title: "Fleet right now", to: "/admin/vehicles", empty: "No trucks added yet.",
        emptyAction: { label: "Add a truck", to: "/admin/vehicles/new" },
        total: fleet.total,
        // Order and colours validated for colour-blind separation (dataviz palette check).
        segments: [
          { key: "notLegal", label: "Not road-legal", value: fleet.notLegal, color: "#C62828" },
          { key: "onRoad", label: "On the road", value: fleet.onRoad, color: "#0F6CBD" },
          { key: "booked", label: "Booked today", value: fleet.booked, color: "#69B1F5" },
          { key: "free", label: "Free and legal", value: fleet.free, color: "#1A7F37" },
          { key: "vor", label: "Off road (VOR)", value: fleet.offRoad, color: "#D08A00" }
        ],
        rows: []
      },
      {
        key: "customers", kind: "bars", title: "Margin by customer · 30 days", subtitle: "Worst first", to: "/admin/customers",
        empty: "No completed, priced jobs in the last 30 days.", emptyAction: { label: "Open jobs", to: "/admin/jobs" },
        rows: customers.map((c) => ({
          primary: c.name,
          secondary: `${c.jobs} job${c.jobs === 1 ? "" : "s"} · revenue ${gbp(money(c.revenue))}`,
          meta: `${c.margin}%`, detail: `${c.profit < 0 ? "−" : ""}${gbp(Math.abs(c.profit))}`,
          ratio: Math.max(-1, Math.min(1, c.margin / 100)),
          tone: c.profit < 0 ? "danger" : c.margin < 15 ? "warning" : "success", to: "/admin/customers"
        }))
      },
      {
        key: "loss", title: "Loss-making jobs · 30 days", to: "/admin/jobs", tone: "danger",
        empty: "No loss-making jobs. Every completed job covered its cost.", emptyTone: "success",
        rows: lossJobs.map((job) => ({ primary: `${job.code} · ${job.customer}`, secondary: `Charged ${job.freight} · cost ${gbp(money(job.economics.totalCost))}`, meta: `−${gbp(Math.abs(money(Number(job.freightValue) - Number(job.economics.totalCost))))}`, tone: "danger", to: jobLink(job) }))
      }
    ]
  };
}

const BUILDERS = {
  owner: ownerHome,
  transport_manager: transportManagerHome,
  planner: plannerHome,
  workshop: workshopHome,
  finance: financeHome,
  customer_service: customerServiceHome
};

// Employees saved before roles existed: pick the dashboard that fits the pages they were given.
function roleFromModules(modules = []) {
  const has = (key) => modules.includes(key);
  if (has("billing") || has("finance")) return "finance";
  if (has("maintenance") && !has("jobs")) return "workshop";
  if (has("trips")) return "planner";
  if (has("jobs")) return "customer_service";
  if (has("maintenance") || has("drivers") || has("vehicles")) return "transport_manager";
  return null;
}

async function buildHome(roleKey) {
  const builder = BUILDERS[roleKey];
  if (!builder) return null;
  const today = ukDateKey();
  const body = await builder({ today });
  // Most urgent first, and never an endless wall: the full list is one click away.
  const attention = body.attention.sort((a, b) => (a.tone === b.tone ? 0 : a.tone === "danger" ? -1 : 1));
  return {
    role: roleKey,
    roleLabel: WORKSPACE_ROLES[roleKey].label,
    roleSummary: WORKSPACE_ROLES[roleKey].summary,
    today,
    generatedAt: new Date().toISOString(),
    ...body,
    attentionTotal: attention.length,
    attention: attention.slice(0, 12),
    panels: body.panels.map((panel) => ({ ...panel, total: panel.total ?? panel.rows.length, rows: panel.rows.slice(0, 8) }))
  };
}

module.exports = { buildHome, roleFromModules };
