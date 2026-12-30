// What needs somebody in the office now: one row per problem, read from the records themselves, so a row goes by itself once
// its record is right. Used by the Alerts page, the bell, the red banner and Overview.
// office_alerts only keeps what the records cannot say: since when, who is on it, and what was closed.
const crypto = require("crypto");
const db = require("../db/connection");
const { assetBlockers, driverBlockers } = require("./dispatchCompliance");
const { daysLate, debtorList, dayOf } = require("./debtors");
const { ensureDropOutcomeSchema } = require("./dropOutcomes");
const { ensureInvoiceTables, BILLED_JOBS_SQL, MONEY_SQL } = require("./invoiceRules");
const { dateTimeKey, fmtUkDateTime, ukNowDateTimeKey } = require("./jobDateTimes");
const { ensureJobGoodsSchema, goodsState } = require("./jobGoods");
const { ensureHistorySchema, latePoint, lateReasons } = require("./jobHistory");
const { buildJobPoints } = require("./jobPunctuality");
const { GPS_FRESH_MINS, JOB_OF_TRUCK_SQL } = require("./liveTracking");
const { departmentLabel } = require("./officeLogin");
const { canSeeMoney } = require("./workspaceRoles");

const RED_LATE_MINS = 60;       // 15 to 59 minutes late is amber
const DROP_DAYS = 30, CLOSED_DAYS = 7, KEEP_DAYS = 90;
const OFF_ROAD = "Off road (VOR)";
const TRUCK_PAGES = ["maintenance", "vehicles"], JOB_PAGES = ["jobs", "trips"];
const many = (n, one, plural = `${one}s`) => `${n} ${n === 1 ? one : plural}`;
const short = (list, max = 3) => `${list.slice(0, max).join(", ")}${list.length > max ? ` and ${list.length - max} more` : ""}`;
const span = mins => (mins < 60 ? `${mins} min` : `${Math.floor(mins / 60)} h${mins % 60 ? ` ${mins % 60} min` : ""}`);
const hash = value => crypto.createHash("sha1").update(String(value)).digest("hex").slice(0, 12);
const jobLinks = id => [{ label: "Open job", to: `/admin/jobs/${id}`, page: "jobs" }, { label: "Open job", to: `/admin/trips/${id}`, page: "trips" }];

let ready = null;
function ensureOfficeAlerts() {
  ready ||= (async () => {
    await db.query(`CREATE TABLE IF NOT EXISTS office_alerts (
      id INT AUTO_INCREMENT PRIMARY KEY, alert_key VARCHAR(80) NOT NULL UNIQUE, version CHAR(12) NOT NULL, type VARCHAR(20) NOT NULL, tone VARCHAR(10) NOT NULL,
      title VARCHAR(200) NOT NULL, body VARCHAR(600) NOT NULL, pages VARCHAR(120) NOT NULL, first_seen DATETIME NOT NULL,
      handled_by INT DEFAULT NULL, handled_name VARCHAR(120) DEFAULT NULL, handled_at DATETIME DEFAULT NULL,
      closed_at DATETIME DEFAULT NULL, closed_name VARCHAR(120) DEFAULT NULL, done_version CHAR(12) DEFAULT NULL,
      trip_id INT DEFAULT NULL, vehicle_id INT DEFAULT NULL, trailer_id INT DEFAULT NULL, driver_id INT DEFAULT NULL,
      INDEX idx_office_alerts_closed (closed_at)) ENGINE=InnoDB`);
    await Promise.all([ensureInvoiceTables(), ensureJobGoodsSchema(), ensureHistorySchema(), ensureDropOutcomeSchema()]);
    // Alerts the driver app used to save, one per event, that nobody could clear except by hand. Their records say it now.
    await db.query(
      `UPDATE control_room_alerts SET alert_status='resolved', resolved_at=NOW(), updated_at=NOW(), resolution_note=COALESCE(resolution_note, 'Closed: now shown from the record itself')
       WHERE alert_status <> 'resolved' AND (title LIKE 'Driver ETA updated%' OR title LIKE 'Running late:%' OR title LIKE 'Driver message%' OR title='Driver expense submitted'
         OR title='Failed delivery reported' OR title LIKE '% not delivered' OR title LIKE '% not collected' OR title LIKE '% skipped'
         OR (vehicle_id IS NOT NULL AND title IN ('Driver defect report', 'Pre-trip walkaround issue reported')))`);
  })().catch(error => { ready = null; throw error; });
  return ready;
}

// Trucks and trailers: one row each, with everything that is wrong and the jobs they are planned on.
async function assetRows(openJobs) {
  const [[trucks], [trailers], [defects]] = await Promise.all([
    db.query("SELECT id, registration_number AS name FROM vehicles"),
    db.query("SELECT id, COALESCE(registration_number, trailer_code) AS name FROM trailers"),
    db.query(`SELECT id, vehicle_id, trailer_id, defect_type, description, severity, reported_by, reported_at FROM defect_reports
              WHERE status <> 'resolved' ORDER BY FIELD(severity,'critical','high','medium','low'), id`)
  ]);
  const rows = [];
  for (const [type, list] of [["vehicle", trucks], ["trailer", trailers]]) {
    const problems = await assetBlockers(db, type, list.map(row => row.id));
    for (const asset of list) {
      const found = problems.get(Number(asset.id))?.all || [], faults = defects.filter(row => Number(row[`${type}_id`]) === Number(asset.id));
      const jobs = openJobs.filter(job => Number(job[`${type}_id`]) === Number(asset.id));
      const offRoad = found.includes(OFF_ROAD), reasons = found.filter(text => text !== OFF_ROAD && !/open high\/critical defect/.test(text));
      // Taken off the road on purpose and nothing else open: nobody has to do anything.
      if (!reasons.length && !faults.length && !(offRoad && jobs.length)) continue;
      const stop = found.length > 0, serious = faults.filter(row => ["critical", "high"].includes(row.severity));
      const fault = row => `${row.defect_type}${row.description && row.description !== row.defect_type ? `: ${String(row.description).slice(0, 90)}` : ""} (${row.severity} defect${row.reported_by ? `, ${row.reported_by}` : ""})`;
      const what = [...(offRoad ? ["Off the road"] : []), ...reasons, ...(faults.length ? [short(faults.map(fault), 2)] : [])].join(". ");
      const maintenance = !reasons.length && faults.length ? `defect=${faults[0].id}` : `${type}=${asset.id}`;
      const inUse = jobs.length > 0 && stop;
      rows.push({
        key: `${type}-${asset.id}`, version: [...found, ...faults.map(row => row.id), ...(stop ? jobs.map(job => job.id) : [])].join("|"), type: "Trucks",
        tone: inUse || (stop && !offRoad) ? "danger" : "warning",
        title: `${stop ? "Do not send out" : "Defect"}: ${type === "trailer" ? "trailer " : ""}${asset.name}`,
        body: `${what}.${inUse ? ` It is on job ${short(jobs.map(job => job.trip_code))}: choose another ${type === "trailer" ? "trailer" : "truck"}.` : ""}`,
        since: !reasons.length && faults.length ? (serious[0] || faults[0]).reported_at : null,
        pages: inUse ? [...TRUCK_PAGES, ...JOB_PAGES] : TRUCK_PAGES,
        links: [
          ...(inUse ? jobLinks(jobs[0].id).slice(0, 1) : []),
          { label: type === "trailer" ? "Open trailer" : "Open truck", to: `/admin/maintenance?${maintenance}`, page: "maintenance" },
          { label: type === "trailer" ? "Open trailer" : "Open truck", to: type === "trailer" ? "/admin/vehicles" : `/admin/vehicles/${asset.id}`, page: "vehicles" }
        ],
        [`${type}_id`]: asset.id
      });
    }
  }
  return rows;
}

// Jobs: failed, a drop that did not happen, running late, collection missed, driver archived.
async function jobRows(openJobs) {
  const rows = [], now = ukNowDateTimeKey(), today = now.slice(0, 10);
  const [failed] = await db.query(
    `SELECT t.id, t.trip_code, t.client_name, t.failed_delivery_reason, t.created_at, d.full_name,
            (SELECT MAX(e.created_at) FROM driver_job_status_events e WHERE e.trip_id=t.id AND e.status='failed_delivery') AS failed_at
     FROM trips t LEFT JOIN drivers d ON d.id=t.driver_id
     WHERE t.driver_job_status='failed_delivery' AND t.deleted_at IS NULL AND t.dispatch_status NOT IN ('cancelled','completed') ORDER BY t.id DESC`);
  for (const job of failed) {
    rows.push({
      key: `failed-${job.id}`, version: job.failed_at || "", type: "Jobs", tone: "danger", title: `Not delivered: ${job.trip_code}`,
      body: `${[job.client_name, job.failed_delivery_reason || "No reason given", job.full_name && `Driver ${job.full_name}`].filter(Boolean).join(". ")}. Book it again or cancel it.`,
      since: job.failed_at || job.created_at, pages: JOB_PAGES, links: jobLinks(job.id), trip_id: job.id
    });
  }

  const [drops] = await db.query(
    `SELECT o.trip_id, o.drop_key, o.notes, o.recorded_at, t.trip_code, t.client_name FROM job_drop_outcomes o JOIN trips t ON t.id=o.trip_id
     WHERE o.outcome='failed' AND o.recorded_at >= NOW() - INTERVAL ${DROP_DAYS} DAY AND t.deleted_at IS NULL AND t.dispatch_status <> 'cancelled'
       AND NOT (COALESCE(t.driver_job_status, '')='failed_delivery' AND t.dispatch_status <> 'completed')`);
  const due = openJobs.filter(job => job.dispatch_status !== "planned" || (job.planned_departure && dateTimeKey(job.planned_departure).slice(0, 10) === today && dateTimeKey(job.planned_departure) < now));
  const missed = openJobs.filter(job => ["planned", "loading"].includes(job.dispatch_status) && !job.actual_departure && job.planned_departure && dateTimeKey(job.planned_departure).slice(0, 10) < today);
  const missedIds = new Set(missed.map(job => job.id)), running = due.filter(job => !missedIds.has(job.id));
  const ids = [...new Set([...running.map(job => job.id), ...drops.map(drop => drop.trip_id)])];
  if (ids.length) {
    const [[trips], [stops], [goods], reasons] = await Promise.all([
      db.query("SELECT t.*, d.full_name AS driver_name FROM trips t LEFT JOIN drivers d ON d.id=t.driver_id WHERE t.id IN (?)", [ids]),
      db.query("SELECT * FROM job_stops WHERE trip_id IN (?) ORDER BY stop_order, id", [ids]),
      db.query("SELECT * FROM job_goods WHERE trip_id IN (?) ORDER BY line_no, id", [ids]),
      lateReasons(db, ids)
    ]);
    const points = new Map(trips.map(trip => [trip.id, buildJobPoints(trip, stops.filter(stop => stop.trip_id === trip.id))]));
    const byId = new Map(trips.map(trip => [trip.id, trip]));
    for (const { id } of running) {
      const trip = byId.get(id), late = trip && latePoint({ trip, points: points.get(id) });
      if (!late) continue;
      const said = (reasons.get(Number(id)) || []).at(-1), old = late.mins >= 1440;
      rows.push({
        key: `late-${id}`, version: old ? "old" : late.mins >= RED_LATE_MINS ? "red" : "amber", type: "Jobs", tone: !old && late.mins >= RED_LATE_MINS ? "danger" : "warning",
        title: old ? `Job still open: ${trip.trip_code}` : `Running late: ${trip.trip_code}`,
        body: old ? `${late.label} was due over ${many(Math.floor(late.mins / 1440), "day")} ago. Finish the job, or change its times.`
          : `${late.label} is ${span(late.mins)} late. ${trip.driver_name ? `Driver ${trip.driver_name}` : "No driver on it yet"}. ${said ? `Reason: ${said.reason}` : "No reason given yet"}.`,
        since: null, pages: [...JOB_PAGES, "tracking"], links: [...jobLinks(id), ...(trip.vehicle_id ? [{ label: "See on map", to: `/admin/tracking/vehicles/${trip.vehicle_id}`, page: "tracking" }] : [])], trip_id: id
      });
    }
    for (const drop of drops) {
      const trip = byId.get(drop.trip_id), list = points.get(drop.trip_id), point = list?.find(item => item.key === drop.drop_key);
      if (!point) continue;
      const here = goods.filter(line => line.trip_id === drop.trip_id && [line.load_point, line.unload_point].includes(drop.drop_key));
      const waiting = here.filter(line => ["refused", "not_collected"].includes(goodsState(line, list, trip.dispatch_status)) && !line.resolution);
      if (here.length && !waiting.length) continue;
      const loading = here.length > 0 && here.every(line => line.load_point === drop.drop_key);
      rows.push({
        key: `drop-${drop.trip_id}-${drop.drop_key}`, version: drop.recorded_at, type: "Jobs", tone: "danger", title: `${point.label} ${loading ? "not collected" : point.kind === "drop" ? "not delivered" : "skipped"}: ${drop.trip_code}`,
        body: `${[drop.client_name, drop.notes, waiting.length && `Goods: ${short(waiting.map(line => line.description))}`].filter(Boolean).join(". ")}. Decide what happens next.`,
        since: drop.recorded_at, pages: JOB_PAGES, links: jobLinks(drop.trip_id), trip_id: drop.trip_id, canClose: !waiting.some(line => goodsState(line, list, trip.dispatch_status) === "refused")
      });
    }
  }
  if (missed.length) {
    rows.push({
      key: "missed-jobs", group: true, version: missed.map(job => job.id).join("-"), type: "Jobs", tone: "warning", title: `${many(missed.length, "job")} missed the collection day`,
      body: `${short(missed.map(job => job.trip_code), 5)}. Choose a new date, or cancel.`, since: null, pages: JOB_PAGES,
      links: [{ label: "Open jobs", to: "/admin/jobs?tab=overdue", page: "jobs" }, { label: "Open jobs", to: "/admin/trips", page: "trips" }]
    });
  }
  const archived = await driverBlockers(db, openJobs.map(job => job.driver_id));
  for (const job of openJobs.filter(row => archived.has(Number(row.driver_id)))) {
    rows.push({
      key: `job-driver-${job.id}`, version: job.driver_id, type: "Jobs", tone: "danger", title: `Choose another driver: ${job.trip_code}`,
      body: `${archived.get(Number(job.driver_id)).name} is archived and cannot do this job.`, since: null, pages: JOB_PAGES, links: jobLinks(job.id), trip_id: job.id
    });
  }
  return rows;
}

async function driverRows() {
  const [messages] = await db.query(
    `SELECT m.driver_id, d.full_name, COUNT(*) AS n, MAX(m.id) AS last_id, MIN(m.sent_at) AS since, (SELECT x.body FROM driver_messages x WHERE x.id=MAX(m.id)) AS body
     FROM driver_messages m JOIN drivers d ON d.id=m.driver_id WHERE m.sender_role='driver' AND m.is_read=0 GROUP BY m.driver_id, d.full_name`);
  const rows = messages.map(row => ({
    key: `chat-${row.driver_id}`, version: row.last_id, type: "Drivers", tone: "warning", title: `Message from ${row.full_name}`, chat: true,
    body: `${Number(row.n) > 1 ? `${row.n} unread. Last: ` : ""}${String(row.body || "").slice(0, 200)}`, since: row.since, pages: ["drivers"],
    links: [{ label: "Open chat", to: `/admin/drivers?chat=${row.driver_id}`, page: "drivers" }], driver_id: row.driver_id
  }));
  // Events with no record of their own (a job moved by the driver, a defect without a truck): closed with "Done".
  const [events] = await db.query(
    `SELECT a.id, a.title, a.description, a.severity, a.trip_id, a.vehicle_id, a.driver_id, a.created_at, t.trip_code FROM control_room_alerts a LEFT JOIN trips t ON t.id=a.trip_id
     WHERE a.alert_status <> 'resolved' AND (t.id IS NULL OR (t.deleted_at IS NULL AND t.dispatch_status NOT IN ('completed','cancelled')))`);
  for (const row of events) {
    rows.push({
      key: `event-${row.id}`, version: "1", type: row.trip_id ? "Jobs" : "Drivers", tone: ["critical", "high"].includes(row.severity) ? "danger" : "warning",
      title: `${row.title}${row.trip_code ? `: ${row.trip_code}` : ""}`, body: String(row.description || "").replaceAll("—", ","), since: row.created_at, canClose: true, eventId: row.id,
      pages: row.trip_id ? JOB_PAGES : ["drivers", ...TRUCK_PAGES],
      links: row.trip_id ? jobLinks(row.trip_id) : row.driver_id ? [{ label: "Open driver", to: `/admin/drivers/${row.driver_id}`, page: "drivers" }] : [], trip_id: row.trip_id, vehicle_id: row.vehicle_id, driver_id: row.driver_id
    });
  }
  return rows;
}

async function moneyRows() {
  const [invoices] = await db.query(
    `SELECT i.id, i.invoice_no, i.client_name, i.due_date, i.payment_status, GREATEST(i.amount_gbp - COALESCE(p.settled, 0), 0) AS balance_gbp
     FROM invoices i LEFT JOIN ${MONEY_SQL} p ON p.invoice_id=i.id
     WHERE i.deleted_at IS NULL AND i.due_date < CURDATE() AND i.payment_status NOT IN ('draft','paid','hold') AND i.amount_gbp - COALESCE(p.settled, 0) > 0.009`);
  const rows = [];
  if (invoices.length) {
    // debtorList gives one row per customer, also after a rename; each invoice is looked up the same way.
    for (const customer of await debtorList(invoices, { withInvoices: true })) {
      const one = customer.list.length === 1 ? customer.list[0] : null;
      rows.push({
        key: `owes-${hash(customer.key)}`, version: customer.list.map(row => row.id).sort().join("-"), type: "Money", tone: "warning", title: `Payment overdue: ${customer.client}`,
        body: `${customer.late} from ${one ? one.invoice_no : many(customer.list.length, "invoice")}, ${one ? "" : "the oldest "}${many(customer.daysLate, "day")} late.${customer.phone ? ` Ring ${customer.phone}.` : ""}`,
        since: customer.list.map(row => row.due_date).sort((a, b) => daysLate(dayOf(b)) - daysLate(dayOf(a)))[0], money: true, pages: ["billing", "finance"],
        links: [one ? { label: "Open invoice", to: `/admin/billing/${one.id}`, page: "billing" } : { label: "Open Finance", to: "/admin/finance", page: "finance" }, { label: one ? "Open Finance" : "Open Billing", to: one ? "/admin/finance" : "/admin/billing", page: one ? "finance" : "billing" }]
      });
    }
  }
  const [jobs] = await db.query(
    `SELECT t.id, t.trip_code FROM trips t WHERE t.deleted_at IS NULL AND t.dispatch_status='completed'
       AND NOT EXISTS (SELECT 1 FROM ${BILLED_JOBS_SQL} b WHERE b.trip_id=t.id) ORDER BY t.id DESC`);
  if (jobs.length) {
    // One reminder a day, not one for every job that finishes.
    rows.push({
      key: "uninvoiced", group: true, version: ukNowDateTimeKey().slice(0, 10), type: "Money", tone: "warning", title: `${many(jobs.length, "finished job")} to invoice`, body: `${short(jobs.map(job => job.trip_code), 5)}.`, since: null, pages: ["billing"],
      links: [{ label: "Open Billing", to: "/admin/billing", page: "billing" }]
    });
  }
  return rows;
}

async function otherRows() {
  const [silent] = await db.query(
    `SELECT v.id, v.registration_number, v.last_ping_at, t.id AS trip_id, t.trip_code FROM vehicles v JOIN trips t ON t.id=${JOB_OF_TRUCK_SQL}
     WHERE t.dispatch_status='active' AND (v.last_ping_at IS NULL OR v.last_ping_at < NOW() - INTERVAL ${GPS_FRESH_MINS} MINUTE)`);
  const [people] = await db.query("SELECT id, name, department, job_title, created_at FROM users WHERE role='employee' AND approval_status='pending' ORDER BY id");
  return [
    ...silent.map(row => ({
      key: `gps-${row.id}`, version: row.trip_id, type: "GPS", tone: "warning", title: `No GPS: ${row.registration_number}`,
      body: `On ${row.trip_code}. ${row.last_ping_at ? `Last position ${fmtUkDateTime(row.last_ping_at)}` : "No position yet"}. Ask the driver to open the app.`, since: row.last_ping_at, pages: ["tracking"],
      links: [{ label: "See on map", to: `/admin/tracking/vehicles/${row.id}`, page: "tracking" }], vehicle_id: row.id, trip_id: row.trip_id
    })),
    ...people.map(row => ({
      key: `employee-${row.id}`, version: "1", type: "Team", tone: "warning", title: `${row.name} wants a login`, body: `${row.job_title || "Employee"}, ${departmentLabel(row.department) || "no department given"}. Approve or reject.`,
      since: row.created_at, adminOnly: true, pages: [], links: [{ label: "Open Employees", to: "/admin/employees", page: "" }]
    }))
  ];
}

async function currentRows() {
  const [openJobs] = await db.query(
    "SELECT id, trip_code, vehicle_id, trailer_id, driver_id, planned_departure, dispatch_status, actual_departure FROM trips WHERE deleted_at IS NULL AND dispatch_status IN ('planned','loading','active') ORDER BY planned_departure, id");
  const lists = await Promise.all([assetRows(openJobs), jobRows(openJobs), driverRows(), moneyRows(), otherRows()]);
  return lists.flat().map(row => ({ ...row, version: hash(row.version), title: row.title.slice(0, 200), body: row.body.replace(/\.{2,}/g, ".").replace(/([?!])\./g, "$1").slice(0, 600) }));
}

// One reader at a time writes office_alerts; another server process in between only means trying again.
let queue = Promise.resolve();
function officeAlerts() {
  const run = async (tries = 4) => {
    try { return await syncAlerts(); } catch (error) {
      if (tries > 1 && ["ER_LOCK_DEADLOCK", "ER_LOCK_WAIT_TIMEOUT"].includes(error.code)) return run(tries - 1);
      throw error;
    }
  };
  const mine = queue.then(() => run());
  queue = mine.catch(() => null);
  return mine;
}

// Brings office_alerts in line with the records and adds since / handled by to each row.
async function syncAlerts() {
  await ensureOfficeAlerts();
  const rows = await currentRows(), keys = rows.map(row => row.key);
  const read = async () => (await db.query(`SELECT * FROM office_alerts WHERE closed_at IS NULL${keys.length ? " OR alert_key IN (?)" : ""}`, [keys]))[0];
  let saved = new Map((await read()).map(row => [row.alert_key, row]));
  const fresh = rows.filter(row => {
    const old = saved.get(row.key);
    return !old || (old.closed_at && old.done_version !== row.version);
  });
  const pages = row => (row.adminOnly ? "admin" : [...row.pages, ...(row.money ? ["money"] : [])].join(","));
  if (fresh.length) {
    await db.query(
      `INSERT INTO office_alerts (alert_key, version, type, tone, title, body, pages, first_seen, trip_id, vehicle_id, trailer_id, driver_id) VALUES ?
       ON DUPLICATE KEY UPDATE version=VALUES(version), type=VALUES(type), tone=VALUES(tone), title=VALUES(title), body=VALUES(body), pages=VALUES(pages),
         first_seen=IF(closed_at IS NULL, first_seen, VALUES(first_seen)), handled_by=IF(closed_at IS NULL, handled_by, NULL), handled_name=IF(closed_at IS NULL, handled_name, NULL),
         handled_at=IF(closed_at IS NULL, handled_at, NULL), closed_name=NULL, done_version=NULL, closed_at=NULL`,
      [fresh.map(row => [row.key, row.version, row.type, row.tone, row.title, row.body, pages(row), row.since || `${ukNowDateTimeKey().replace("T", " ")}:00`, row.trip_id || null, row.vehicle_id || null, row.trailer_id || null, row.driver_id || null])]);
  }
  const here = new Set(keys), gone = [...saved.values()].filter(row => !row.closed_at && !here.has(row.alert_key)).map(row => row.id);
  if (gone.length) {
    await db.query("UPDATE office_alerts SET closed_at=NOW() WHERE id IN (?) AND closed_at IS NULL", [gone]);
    await db.query("DELETE FROM office_alerts WHERE closed_at < NOW() - INTERVAL ? DAY AND done_version IS NULL", [KEEP_DAYS]);
  }
  for (const row of rows) {
    const old = saved.get(row.key);
    if (old && !old.closed_at && (old.title !== row.title || old.body !== row.body || old.tone !== row.tone || old.version !== row.version || old.pages !== pages(row))) {
      // A list of several jobs that got longer is a new task: whoever took the old one did not take this.
      const again = row.group && old.version !== row.version;
      await db.query(`UPDATE office_alerts SET version=?, tone=?, title=?, body=?, pages=?${again ? ", handled_by=NULL, handled_name=NULL, handled_at=NULL" : ""} WHERE id=?`, [row.version, row.tone, row.title, row.body, pages(row), old.id]);
      if (again) Object.assign(old, { handled_by: null, handled_name: null, handled_at: null });
    }
  }
  if (fresh.length) saved = new Map((await read()).map(row => [row.alert_key, row]));
  const rank = { danger: 0, warning: 1 };
  return rows.filter(row => !saved.get(row.key)?.closed_at).map(row => {
    const state = saved.get(row.key) || {};
    return { ...row, since: row.since || state.first_seen || null, handledBy: state.handled_name || "", handledById: state.handled_by || null, handledAt: state.handled_at || null };
  }).sort((a, b) => rank[a.tone] - rank[b.tone] || new Date(b.since || 0) - new Date(a.since || 0));
}

// What customers owe is no profit figure: somebody without a job role who has the Billing or Finance page sees it there anyway.
const seesDebts = user => canSeeMoney(user) || !user.workspaceRole;
const pagesOf = user => (user?.role === "admin" ? null : new Set(user?.accessModules || []));
function mayOpen(user, row) {
  const pages = pagesOf(user);
  if (!pages) return true;
  return !row.adminOnly && row.pages.some(page => pages.has(page)) && (!row.money || seesDebts(user));
}
// Only the problems this person can do something about, with links to pages they have.
async function alertsFor(user) {
  const pages = pagesOf(user);
  return (await officeAlerts()).filter(row => mayOpen(user, row)).map(row => {
    const seen = new Set();
    const links = row.links.filter(link => (!pages || !link.page || pages.has(link.page)) && !seen.has(link.label) && seen.add(link.label)).slice(0, 2);
    return { ...row, links };
  });
}

async function closedFor(user) {
  const [rows] = await db.query("SELECT * FROM office_alerts WHERE closed_at >= NOW() - INTERVAL ? DAY ORDER BY closed_at DESC, id DESC", [CLOSED_DAYS]);
  return rows.filter(row => {
    const list = row.pages.split(",");
    return mayOpen(user, { pages: list, adminOnly: list[0] === "admin", money: list.includes("money") });
  });
}

async function setHandled(user, key, on) {
  const row = (await alertsFor(user)).find(item => item.key === key);
  if (!row) return null;
  await db.query(`UPDATE office_alerts SET handled_by=?, handled_name=?, handled_at=${on ? "NOW()" : "NULL"} WHERE alert_key=? AND closed_at IS NULL`, [on ? user.id : null, on ? user.name : null, key]);
  return row;
}

// Alerts this person took but can no longer deal with (access off, page removed, deleted) are open to all again.
async function freeAlerts(user) {
  await ensureOfficeAlerts();
  const [rows] = await db.query("SELECT id, pages FROM office_alerts WHERE handled_by=? AND closed_at IS NULL", [user.id]);
  const lost = rows.filter(row => {
    const list = row.pages.split(",");
    return user.approvalStatus !== "active" || !mayOpen(user, { pages: list, adminOnly: list[0] === "admin", money: list.includes("money") });
  });
  if (lost.length) await db.query("UPDATE office_alerts SET handled_by=NULL, handled_name=NULL, handled_at=NULL WHERE id IN (?)", [lost.map(row => row.id)]);
}

async function closeAlert(user, key) {
  const row = (await alertsFor(user)).find(item => item.key === key);
  if (!row) return null;
  if (!row.canClose) return { ...row, refused: true };
  await db.query("UPDATE office_alerts SET closed_at=NOW(), closed_name=?, done_version=version WHERE alert_key=?", [user.name, key]);
  if (row.eventId) await db.query("UPDATE control_room_alerts SET alert_status='resolved', resolved_at=NOW(), updated_at=NOW(), owner_name=?, resolution_note=COALESCE(resolution_note, 'Done') WHERE id=?", [user.name, row.eventId]);
  return row;
}

module.exports = { CLOSED_DAYS, alertsFor, closeAlert, closedFor, ensureOfficeAlerts, freeAlerts, officeAlerts, setHandled };
