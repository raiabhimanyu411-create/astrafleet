const bcrypt = require("bcrypt");
const db = require("../db/connection");
const { emitJobUpdate } = require("../realtime");
const { ukNowDateTimeKey } = require("../utils/jobDateTimes");
const { logActivity } = require("../utils/auditLogger");
const { KEEP_DAYS, TYPES, applyPlan, buildPlan, ensureCleanupSchema, purgeOldCopies, restore } = require("../utils/dataCleanup");

const LIST_LIMIT = 300;
const MAX_CHOSEN = 5000;

// A few wrong passwords in a row lock the clean-up for this admin for a while.
const wrongPasswords = new Map();
const LOCK_MS = 15 * 60000;
const MAX_WRONG = 5;

function fail(res, error, message) {
  if (error.status) return res.status(error.status).json({ message: error.message });
  console.error("[Cleanup]", error.message);
  return res.status(500).json({ message });
}

function readChoice(body) {
  const everything = body?.everything === true;
  const chosen = {};
  let count = 0;
  for (const key of Object.keys(TYPES)) {
    const ids = Array.isArray(body?.chosen?.[key]) ? body.chosen[key] : [];
    if (ids.some(id => !Number.isInteger(id) || id <= 0)) throw Object.assign(new Error("The selection is not valid. Refresh the page and choose again."), { status: 400 });
    chosen[key] = [...new Set(ids)];
    count += chosen[key].length;
  }
  if (!everything && !count) throw Object.assign(new Error("Choose at least one item to delete."), { status: 400 });
  if (count > MAX_CHOSEN) throw Object.assign(new Error(`Choose at most ${MAX_CHOSEN} items at a time.`), { status: 400 });
  return { everything, chosen, withLinkedJobs: body?.withLinkedJobs === true };
}

async function checkPassword(user, password) {
  const refuse = (status, message) => { throw Object.assign(new Error(message), { status }); };
  const record = wrongPasswords.get(user.id);
  if (record && record.until < Date.now()) wrongPasswords.delete(user.id);
  else if (record?.count >= MAX_WRONG) refuse(429, "Too many wrong passwords. Try again in 15 minutes.");
  if (!password) refuse(400, "Enter your password.");
  const [[row]] = await db.query("SELECT password FROM users WHERE id=? AND role='admin'", [user.id]);
  if (row && await bcrypt.compare(String(password), row.password)) return wrongPasswords.delete(user.id);
  wrongPasswords.set(user.id, { count: (wrongPasswords.get(user.id)?.count || 0) + 1, until: Date.now() + LOCK_MS });
  // 403, not 401: a 401 would sign the admin out.
  return refuse(403, "The password is not right. Nothing was changed.");
}

const publicPlan = plan => ({
  total: plan.total, main: plan.main, linked: plan.linked, warnings: plan.warnings, blocked: plan.blocked,
  linkedJobs: { count: plan.linkedJobs.length, examples: plan.linkedJobs.slice(0, 10) }
});

exports.listItems = async (req, res) => {
  try {
    const type = Object.hasOwn(TYPES, req.query.type) ? TYPES[req.query.type] : null;
    if (!type) return res.status(400).json({ message: "Choose what to show." });
    const search = String(req.query.search || "").trim().slice(0, 80);
    const where = search ? ` WHERE ${type.search.map(column => `${column} LIKE ?`).join(" OR ")}` : "";
    const params = search ? type.search.map(() => `%${search.replace(/[\\%_]/g, char => `\\${char}`)}%`) : [];
    const [rows] = await db.query(`${type.sql}${where} ORDER BY ${type.order} LIMIT ${LIST_LIMIT + 1}`, params);
    const counts = {};
    for (const [key, item] of Object.entries(TYPES)) counts[key] = Number((await db.query(`SELECT COUNT(*) AS n FROM ${item.table}`))[0][0].n);
    return res.json({ items: rows.slice(0, LIST_LIMIT), more: rows.length > LIST_LIMIT, counts });
  } catch (error) {
    return fail(res, error, "The list could not be loaded.");
  }
};

exports.preview = async (req, res) => {
  const conn = await db.getConnection();
  try {
    return res.json(publicPlan(await buildPlan(conn, readChoice(req.body))));
  } catch (error) {
    return fail(res, error, "The clean-up could not be checked.");
  } finally {
    conn.release();
  }
};

exports.run = async (req, res) => {
  let conn;
  try {
    const choice = readChoice(req.body);
    const word = choice.everything ? "START FRESH" : "DELETE";
    if (String(req.body?.confirm || "").trim().toUpperCase() !== word) return res.status(400).json({ message: `Type ${word} to confirm.` });
    await checkPassword(req.sessionUser, req.body?.password);
    await ensureCleanupSchema(db);

    conn = await db.getConnection();
    await conn.beginTransaction();
    const plan = await buildPlan(conn, choice);
    if (plan.blocked) throw Object.assign(new Error(`${plan.linkedJobs.length} job(s) still use what you chose. Tick "Also delete these jobs", or leave them out.`), { status: 409 });
    if (!plan.total) throw Object.assign(new Error("There is nothing left to delete."), { status: 409 });
    if (plan.total !== Number(req.body?.expected)) throw Object.assign(new Error("Something changed since you checked. Nothing was deleted. Check the list again."), { status: 409 });
    const result = await applyPlan(conn, plan, { actor: req.sessionUser, now: ukNowDateTimeKey(), everything: choice.everything });
    await conn.commit();

    await logActivity(req, {
      actor: req.sessionUser, module: "settings", action: "delete", entityType: "database", entityId: result.cleanupId, entityLabel: `Clean database: ${result.summary.text}`,
      details: { rows: plan.total, ...result.summary.names }
    });
    for (const job of result.openJobs) emitJobUpdate({ jobId: job.id, source: "admin-delete", deleted: true, previousDriverId: job.driver_id });
    if (!result.openJobs.length) emitJobUpdate({ source: "admin-delete" });
    return res.json({ message: `Deleted: ${result.summary.text}. You can undo this for ${KEEP_DAYS} days.`, id: result.cleanupId });
  } catch (error) {
    await conn?.rollback().catch(() => {});
    if (error.code === "ER_ROW_IS_REFERENCED_2") error = Object.assign(new Error("Something was added while cleaning. Nothing was deleted. Check the list again."), { status: 409 });
    return fail(res, error, "The clean-up failed. Nothing was deleted.");
  } finally {
    conn?.release();
  }
};

exports.history = async (_req, res) => {
  try {
    await purgeOldCopies(db);
    const [rows] = await db.query(
      `SELECT c.id, DATE_FORMAT(c.created_at, '%d %b %Y, %H:%i') AS date, c.created_by AS person, c.summary, c.row_count AS total,
              DATE_FORMAT(c.restored_at, '%d %b %Y, %H:%i') AS undone, DATE_FORMAT(c.created_at + INTERVAL ? DAY, '%d %b %Y') AS until,
              EXISTS (SELECT 1 FROM data_cleanup_rows r WHERE r.cleanup_id=c.id) AS copy
       FROM data_cleanups c ORDER BY c.id DESC LIMIT 20`, [KEEP_DAYS]);
    return res.json({ cleanups: rows.map(({ summary, copy, ...row }) => ({ ...row, ...JSON.parse(summary), canUndo: Boolean(copy) && !row.undone })) });
  } catch (error) {
    return fail(res, error, "Past clean-ups could not be loaded.");
  }
};

exports.undo = async (req, res) => {
  let conn;
  try {
    await ensureCleanupSchema(db);
    await checkPassword(req.sessionUser, req.body?.password);
    conn = await db.getConnection();
    await conn.beginTransaction();
    const [[cleanup]] = await conn.query("SELECT id, summary, restored_at FROM data_cleanups WHERE id=? FOR UPDATE", [req.params.id]);
    if (!cleanup) throw Object.assign(new Error("This clean-up was not found."), { status: 404 });
    if (cleanup.restored_at) throw Object.assign(new Error("This clean-up was already undone."), { status: 409 });
    const restored = await restore(conn, cleanup.id);
    if (!restored) throw Object.assign(new Error(`The safety copy is gone: it is kept for ${KEEP_DAYS} days.`), { status: 409 });
    await conn.query("UPDATE data_cleanups SET restored_at=?, restored_by=? WHERE id=?", [ukNowDateTimeKey(), req.sessionUser.name, cleanup.id]);
    await conn.commit();
    const { text } = JSON.parse(cleanup.summary);
    await logActivity(req, { actor: req.sessionUser, module: "settings", action: "restore", entityType: "database", entityId: cleanup.id, entityLabel: `Clean database undone: ${text}`, details: { rows: restored } });
    emitJobUpdate({ source: "admin-restore" });
    return res.json({ message: `Brought back: ${text}.` });
  } catch (error) {
    await conn?.rollback().catch(() => {});
    return fail(res, error, "The undo failed. Nothing was changed.");
  } finally {
    conn?.release();
  }
};
