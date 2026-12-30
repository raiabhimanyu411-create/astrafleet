// Activity Report (admin only): who did what, when, with the old and the new value, and who signed in.
const db = require("../db/connection");
const { SESSION_TTL_MS } = require("./authController");
const { AREAS, KINDS, describeActivity } = require("../utils/activityText");
const { checkEntries, ensureActivitySchema, ensureSessionSchema } = require("../utils/auditLogger");
const { fmtUkDateTime } = require("../utils/jobDateTimes");

const PAGE = 100, MOST = 20000;
const INSTANT = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
const ukTime = seconds => (seconds ? INSTANT.format(new Date(Number(seconds) * 1000)) : null);
const isDay = value => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value));
const likeOf = text => `%${text.replace(/[\\%_]/g, char => `\\${char}`)}%`;
const parse = value => { if (typeof value !== "string") return value ?? null; try { return JSON.parse(value); } catch { return null; } };

// Before 27 Dec 2026 "Cancel job" was saved as a delete; scripts/fixOldCancelledJobs.js marked those rows.
async function correctedDeletes() {
  const [rows] = await db.query("SELECT JSON_UNQUOTE(JSON_EXTRACT(details, '$.correctsLogId')) AS id FROM activity_logs WHERE action_key='status_update' AND JSON_EXTRACT(details, '$.correctsLogId') IS NOT NULL");
  return rows.map(row => Number(row.id)).filter(Boolean);
}

const RESTORABLE = { invoice: "invoices", payout: "vendor_payouts", trip: "trips", job: "trips" };
// Deleted records that are still deleted: only those get a Restore button.
async function stillDeleted(rows) {
  const found = new Set();
  for (const [type, table] of Object.entries(RESTORABLE)) {
    const ids = rows.filter(row => row.action_key === "delete" && row.entity_type === type && Number(row.entity_id)).map(row => Number(row.entity_id));
    if (!ids.length) continue;
    const [gone] = await db.query(`SELECT id FROM ${table} WHERE id IN (?) AND deleted_at IS NOT NULL`, [ids]);
    for (const row of gone) found.add(`${type}-${row.id}`);
  }
  return found;
}

exports.getActivityReport = async (req, res) => {
  try {
    await ensureActivitySchema();
    await ensureSessionSchema();
    const text = key => String(req.query[key] ?? "").trim();
    const [from, to, q, area, kind, eventId] = ["from", "to", "q", "area", "kind", "eventId"].map(text);
    const person = Number(req.query.person) || null;
    const limit = Math.min(MOST, Math.max(1, Math.floor(Number(req.query.limit)) || PAGE));
    if ((from && !isDay(from)) || (to && !isDay(to))) return res.status(400).json({ message: "Enter a full date." });
    if (from && to && from > to) return res.status(400).json({ message: "The From date is after the To date." });

    const where = [], params = [];
    const add = (sql, ...values) => { where.push(sql); params.push(...values); };
    const corrected = await correctedDeletes();
    const deleted = corrected.length ? `(action_key IN (?) AND id NOT IN (${corrected.join()}))` : "action_key IN (?)";
    // Opened from a notification: exactly that event, whatever its date.
    if (eventId) add("id = ?", Number(eventId) || 0);
    // Page views are many, so they are left out unless asked for.
    else if (text("views") !== "1") add("action_key <> 'view'");
    if (person) add("(actor_user_id = ? OR (action_key = 'login_failed' AND entity_id = ?))", person, String(person));
    if (AREAS[area]) add("module_key IN (?)", AREAS[area].modules);
    if (from) add("created_at >= ?", `${from} 00:00:00`);
    if (to) add("created_at <= ?", `${to} 23:59:59`);
    if (q) add("(actor_name LIKE ? OR entity_label LIKE ? OR reason LIKE ? OR LOWER(CAST(details AS CHAR)) LIKE ?)", likeOf(q), likeOf(q), likeOf(q), likeOf(q.toLowerCase()));

    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const [[counts]] = await db.query(
      `SELECT COUNT(*) AS total, COALESCE(SUM(action_key IN (?)), 0) AS signin, COALESCE(SUM(action_key IN (?)), 0) AS added, COALESCE(SUM(${deleted}), 0) AS deleted
       FROM activity_logs ${clause}`, [KINDS.signin, KINDS.added, KINDS.deleted, ...params]);
    const count = { all: Number(counts.total), signin: Number(counts.signin), added: Number(counts.added), deleted: Number(counts.deleted) };
    count.changed = count.all - count.signin - count.added - count.deleted;

    if (kind === "deleted") add(deleted, KINDS.deleted);
    else if (KINDS[kind]) add("action_key IN (?)", KINDS[kind]);
    else if (kind === "changed") add(`(action_key NOT IN (?)${corrected.length ? ` OR id IN (${corrected.join()})` : ""})`, Object.values(KINDS).flat());
    const [rows] = await db.query(`SELECT * FROM activity_logs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`, [...params, limit]);

    const [checks, gone] = await Promise.all([checkEntries(rows), stillDeleted(rows)]);
    const wasCancelled = new Set(corrected);
    const [people] = await db.query(
      `SELECT p.id, COALESCE(u.name, p.name) AS name, COALESCE(u.role, p.role) AS role, u.id IS NULL AS deleted
       FROM (SELECT actor_user_id AS id, MAX(actor_name) AS name, MAX(actor_role) AS role FROM activity_logs WHERE actor_user_id IS NOT NULL GROUP BY actor_user_id
             UNION SELECT id, name, role FROM users WHERE role <> 'driver' AND id NOT IN (SELECT actor_user_id FROM activity_logs WHERE actor_user_id IS NOT NULL)) p
       LEFT JOIN users u ON u.id = p.id ORDER BY name`);

    res.json({
      counts: count,
      total: kind && kind !== "all" ? count[kind] ?? count.all : count.all,
      areas: Object.entries(AREAS).map(([key, item]) => ({ key, label: item.label })),
      people: people.map(row => ({ id: row.id, name: row.name || "No name", role: row.role, deleted: Boolean(Number(row.deleted)) })),
      logs: rows.map(row => ({
        id: row.id,
        at: fmtUkDateTime(row.created_at),
        actorName: row.actor_name || "System",
        actorRole: row.actor_role || "system",
        action: row.action_key,
        ...describeActivity({ ...row, details: parse(row.details), ...(wasCancelled.has(row.id) ? { action_key: "status_update" } : {}) }),
        ipAddress: row.ip_address || "",
        check: checks.get(row.id),
        canRestore: gone.has(`${row.entity_type}-${row.entity_id}`) && row.action_key === "delete" && !wasCancelled.has(row.id)
      }))
    });
  } catch (error) {
    console.error("Activity report:", error);
    res.status(500).json({ message: "Activity report error" });
  }
};

// Who was signed in, from when to when. A login that ran out by itself is not "active" any more.
exports.getSessions = async (req, res) => {
  try {
    await ensureSessionSchema();
    const from = String(req.query.from || ""), to = String(req.query.to || ""), q = String(req.query.q || "").trim(), person = Number(req.query.person) || null;
    const limit = Math.min(MOST, Math.max(1, Math.floor(Number(req.query.limit)) || PAGE));
    if ((from && !isDay(from)) || (to && !isDay(to))) return res.status(400).json({ message: "Enter a full date." });
    if (from && to && from > to) return res.status(400).json({ message: "The From date is after the To date." });
    const where = ["1=1"], params = [];
    if (person) { where.push("s.user_id = ?"); params.push(person); }
    if (from) { where.push("s.login_at >= ?"); params.push(`${from} 00:00:00`); }
    if (to) { where.push("s.login_at <= ?"); params.push(`${to} 23:59:59`); }
    if (q) { where.push("(u.name LIKE ? OR u.email LIKE ?)"); params.push(likeOf(q), likeOf(q)); }
    const source = `FROM user_sessions s LEFT JOIN users u ON u.id = s.user_id WHERE ${where.join(" AND ")}`;
    const [[{ total }]] = await db.query(`SELECT COUNT(*) AS total ${source}`, params);
    const [rows] = await db.query(
      `SELECT s.id, u.name, u.email, s.role, s.ip_address, UNIX_TIMESTAMP(s.login_at) AS login, UNIX_TIMESTAMP(s.logout_at) AS logout, UNIX_TIMESTAMP(s.last_activity_at) AS seen
       ${source} ORDER BY s.id DESC LIMIT ?`, [...params, limit]);
    const now = Date.now() / 1000;
    res.json({
      total: Number(total),
      sessions: rows.map(row => {
        const runsOut = Number(row.login) + (SESSION_TTL_MS[row.role] || SESSION_TTL_MS.admin) / 1000;
        const state = row.logout ? "ended" : runsOut <= now ? "expired" : "active";
        const end = row.logout || row.seen || row.login;
        return {
          id: row.id, name: row.name || "Deleted user", email: row.email || "", role: row.role || "user", state, ipAddress: row.ip_address || "",
          loginAt: ukTime(row.login), lastActivityAt: ukTime(row.seen), logoutAt: state === "ended" ? ukTime(row.logout) : null,
          minutes: Math.max(0, Math.round((Number(end) - Number(row.login)) / 60))
        };
      })
    });
  } catch (error) {
    console.error("Sessions:", error);
    res.status(500).json({ message: "Sessions could not be loaded" });
  }
};
