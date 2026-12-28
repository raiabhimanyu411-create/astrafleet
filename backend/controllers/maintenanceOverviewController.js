// Maintenance → Today and Next week, the DVLA check and the monthly PDF report.
const db = require("../db/connection");
const { logActivity } = require("../utils/auditLogger");
const { checkFleet, checkVehicle, dvlaState, isDvlaEnabled } = require("../utils/dvla");
const { dateFieldError, isDateKey, ukDateKey, ukDisplayDate } = require("../utils/maintenanceDates");
const { GARAGE_WORK, INSPECTION, LABELS, addDays, lastDay, loadAssets, todaySummary, weekPlan } = require("../utils/maintenanceOverview");
const { monthlyReport } = require("../utils/maintenanceMonthlyReport");
const { monthlyReportPdf } = require("../utils/maintenanceMonthlyReportPdf");
const { findClash, garageWindow } = require("../utils/scheduleConflicts");
const { ensureOpenJob } = require("./maintenanceController");

const fail = (res, message) => (error) => {
  if (error.dvla) return res.status(error.status).json({ message: error.message });
  return res.status(500).json({ message, error: error.message });
};

exports.getToday = (_req, res) => todaySummary().then((data) => res.json(data)).catch(fail(res, "Could not load today's work."));

exports.getWeek = (req, res) => {
  const start = String(req.query.start || "");
  if (start && !isDateKey(start)) return res.status(400).json({ message: "Choose a valid week." });
  return weekPlan(start).then((data) => res.json(data)).catch(fail(res, "Could not load the week."));
};

// POST /api/maintenance/week/book { asset_id: "vehicle:12", service_type, job_id (repairs), date, garage_name }
// An empty date takes the garage day away. The due date is never changed here.
exports.bookGarageDay = async (req, res) => {
  try {
    const [type, idText] = String(req.body?.asset_id || "").split(":");
    const assetId = Number(idText);
    const date = String(req.body?.date || "");
    const garage = String(req.body?.garage_name || "").trim();
    if (!["vehicle", "trailer"].includes(type) || !Number.isInteger(assetId) || assetId < 1) return res.status(400).json({ message: "Choose the truck or trailer." });
    if (garage.length > 120) return res.status(400).json({ field: "garage_name", message: "The garage name can be at most 120 characters." });
    const today = ukDateKey();
    const dateIssue = dateFieldError(date, "Garage day") || (date && date < today ? "The garage day cannot be in the past." : "")
      || (date > addDays(today, 366) ? "The garage day cannot be more than a year ahead." : "");
    if (dateIssue) return res.status(400).json({ field: "date", message: dateIssue });
    const asset = (await loadAssets()).find((item) => item.type === type && item.id === assetId);
    if (!asset) return res.status(404).json({ message: "Vehicle or trailer was not found." });

    const column = type === "trailer" ? "trailer_id" : "vehicle_id";
    const jobId = Number(req.body?.job_id) || 0;
    let job;
    if (jobId) {
      [[job]] = await db.query(
        `SELECT id, service_type, defect_id, garage_date FROM maintenance_jobs WHERE id=? AND ${column}=? AND status IN ('planned','booked','in_progress')`,
        [jobId, assetId]
      );
      if (!job) return res.status(404).json({ message: "This work is no longer open. Reload the page." });
    } else if (!GARAGE_WORK.includes(req.body?.service_type)) {
      return res.status(400).json({ message: "Choose the work from the list." });
    }
    const serviceType = job?.service_type || req.body.service_type;
    const due = asset.due[serviceType];
    if (!job?.defect_id && !due) {
      return res.status(409).json({ message: `${asset.registration} has no ${(LABELS[serviceType] || serviceType).toLowerCase()} date yet. Record it first.` });
    }
    const last = job?.defect_id ? "" : lastDay(serviceType, due);
    // Work that is already late may be booked on the first day that suits the garage.
    if (date && serviceType === INSPECTION && last >= today && date > last) {
      return res.status(400).json({ field: "date", message: `The safety inspection must be done by ${ukDisplayDate(last)}. Choose an earlier day.` });
    }
    if (date) {
      const clash = await findClash(db, type, assetId, garageWindow(date));
      if (clash) {
        return res.status(409).json({ field: "date", code: "SCHEDULE_CLASH", message: `${asset.registration} is on job ${clash.trip_code} on ${ukDisplayDate(date)}. Choose another day, or move the job.` });
      }
    }
    if (!job) job = { id: await ensureOpenJob(type, assetId, serviceType, due), garage_date: null };
    const [[done]] = await db.query(
      `SELECT id FROM maintenance_jobs WHERE asset_type=? AND ${column}=? AND service_type=? AND status='completed' ORDER BY service_date DESC, id DESC LIMIT 1`,
      [type, assetId, serviceType]
    );
    await db.query(
      `UPDATE maintenance_jobs SET garage_date=?, garage_after_job_id=?, garage_name=COALESCE(NULLIF(?, ''), garage_name) WHERE id=?`,
      [date || null, date ? done?.id || 0 : null, garage, job.id]
    );
    await logActivity(req, {
      module: "maintenance", action: date ? "garage_day_set" : "garage_day_removed", entityType: "maintenance_job", entityId: job.id,
      entityLabel: `${asset.registration} ${serviceType}`, details: { garageDate: date || null, previousGarageDate: job.garage_date || null, garage: garage || null }
    });
    const lateNote = date && last && ["MOT", "Tacho Calibration"].includes(serviceType) && date > last
      ? ` The ${LABELS[serviceType]} runs out on ${ukDisplayDate(last)}, before the garage day, so the truck cannot be used on jobs in between.` : "";
    res.json({ message: date ? `Garage day saved: ${asset.registration}, ${ukDisplayDate(date)}.${lateNote}` : `Garage day removed for ${asset.registration}.`, warning: Boolean(lateNote) });
  } catch (error) {
    fail(res, "Could not save the garage day.")(error);
  }
};

exports.getMonthlyReport = async (req, res) => {
  const month = String(req.query.month || "");
  if (!isDateKey(`${month}-01`)) return res.status(400).json({ message: "Choose a month." });
  if (month > ukDateKey().slice(0, 7)) return res.status(400).json({ message: "This month has not started yet." });
  try {
    const pdf = await monthlyReportPdf(await monthlyReport(month));
    res.set({ "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="maintenance-report-${month}.pdf"`, "Cache-Control": "no-store" });
    res.send(pdf);
  } catch (error) {
    fail(res, "Could not make the monthly report.")(error);
  }
};

exports.getDvla = (_req, res) => dvlaState().then((data) => res.json(data)).catch(fail(res, "Could not load the DVLA check."));

// POST /api/maintenance/dvla/check { vehicle_id }: one truck, or the whole fleet in the background.
exports.checkDvla = async (req, res) => {
  try {
    if (!isDvlaEnabled()) return res.status(409).json({ message: "The DVLA check is not switched on yet. The company's DVLA key has to be added on the server." });
    const id = Number(req.body?.vehicle_id) || 0;
    if (id) {
      const [[vehicle]] = await db.query("SELECT id, registration_number FROM vehicles WHERE id=?", [id]);
      if (!vehicle) return res.status(404).json({ message: "Vehicle was not found." });
      const { roadTaxChanged } = await checkVehicle(req, vehicle);
      return res.json({ message: roadTaxChanged ? "Checked. The road tax date was updated from DVLA." : "Checked. Nothing to change.", roadTaxChanged });
    }
    checkFleet(req).then((result) => { if (result.message) console.error("[DVLA] check stopped:", result.message); })
      .catch((error) => console.error("[DVLA] check failed:", error.message));
    return res.status(202).json({ message: "Checking all trucks with DVLA." });
  } catch (error) {
    return fail(res, "Could not check with DVLA.")(error);
  }
};
