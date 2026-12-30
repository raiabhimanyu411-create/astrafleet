// Activity Report (admin only): who did what, when, with the old and the new value, and who signed in.
const db = require("../db/connection");
const { SESSION_TTL_MS } = require("./authController");
const { AREAS, KINDS, describeActivity } = require("../utils/activityText");
const { checkEntries, ensureActivitySchema, ensureSessionSchema } = require("../utils/auditLogger");
const { deviceOf } = require("../utils/deviceOf");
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

// A login that ran out by itself is not "active" any more.
function stateOf(row, now) {
  if (row.logout) return "ended";
  return Number(row.login) + (SESSION_TTL_MS[row.role] || SESSION_TTL_MS.admin) / 1000 <= now ? "expired" : "active";
}

// Who was signed in, from when to when.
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
      `SELECT s.id, u.name, u.email, s.role, s.ip_address, s.user_agent, s.city, UNIX_TIMESTAMP(s.login_at) AS login, UNIX_TIMESTAMP(s.logout_at) AS logout, UNIX_TIMESTAMP(s.last_activity_at) AS seen
       ${source} ORDER BY s.id DESC LIMIT ?`, [...params, limit]);
    const now = Date.now() / 1000;
    res.json({
      total: Number(total),
      sessions: rows.map(row => {
        const state = stateOf(row, now);
        const end = row.logout || row.seen || row.login;
        return {
          id: row.id, name: row.name || "Deleted user", email: row.email || "", role: row.role || "user", state, ipAddress: row.ip_address || "", device: deviceOf(row.user_agent), city: row.city || "",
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

// ── One line per person, and one person day by day (office staff only, no drivers) ────────────────────────────
const SLOT_MINUTES = 5;
const NOT_WORK = ["view", ...KINDS.signin];
const DAYS = 30;
const ROLE_LABEL = { admin: "Admin", employee: "Employee" };

exports.getPeople = async (_req, res) => {
  try {
    await ensureActivitySchema();
    await ensureSessionSchema();
    // Deleted people stay in the list with what they did. A login request that was never approved is not a person yet.
    const [people] = await db.query(
      `SELECT u.id, u.name, u.email, u.role, u.job_title, u.approval_status, 0 AS deleted FROM users u
       WHERE u.role IN ('admin','employee') AND u.approval_status <> 'pending'
       UNION ALL
       SELECT l.actor_user_id, MAX(l.actor_name), NULL, MAX(l.actor_role), NULL, NULL, 1 FROM activity_logs l LEFT JOIN users u ON u.id = l.actor_user_id
       WHERE l.actor_user_id IS NOT NULL AND u.id IS NULL AND l.actor_role IN ('admin','employee') GROUP BY l.actor_user_id`);
    const byUser = async (sql, ...params) => new Map((await db.query(sql, params))[0].map(row => [row.id, row]));
    const [logins, slots, actions] = await Promise.all([
      byUser(`SELECT user_id AS id, UNIX_TIMESTAMP(MAX(login_at)) AS login, UNIX_TIMESTAMP(MAX(CASE WHEN logout_at IS NULL THEN login_at END)) AS open FROM user_sessions GROUP BY user_id`),
      byUser(`SELECT user_id AS id, COUNT(*) AS n, MAX(slot) >= NOW() - INTERVAL 10 MINUTE AS now FROM user_active_slots WHERE slot >= CURDATE() GROUP BY user_id`),
      byUser(`SELECT actor_user_id AS id, COUNT(*) AS n FROM activity_logs WHERE created_at >= CURDATE() AND action_key NOT IN (?) GROUP BY actor_user_id`, NOT_WORK)
    ]);
    const now = Date.now() / 1000;
    const list = people.map(row => {
      const login = logins.get(row.id), slot = slots.get(row.id);
      const signedIn = Boolean(login?.open) && stateOf({ role: row.role, login: login.open }, now) === "active";
      return {
        id: row.id, name: row.name || "No name", email: row.email || "", role: ROLE_LABEL[row.role], jobTitle: row.job_title || "",
        access: Number(row.deleted) ? "deleted" : row.approval_status === "rejected" ? "off" : "on",
        online: signedIn && Boolean(Number(slot?.now)), signedIn,
        lastLogin: ukTime(login?.login), lastLoginAt: Number(login?.login) || 0,
        activeMinutes: Number(slot?.n || 0) * SLOT_MINUTES, actions: Number(actions.get(row.id)?.n || 0)
      };
    });
    list.sort((a, b) => b.online - a.online || b.lastLoginAt - a.lastLoginAt || a.name.localeCompare(b.name));
    res.json({ people: list });
  } catch (error) {
    console.error("Activity people:", error);
    res.status(500).json({ message: "The people could not be loaded" });
  }
};

exports.getPerson = async (req, res) => {
  try {
    await ensureActivitySchema();
    await ensureSessionSchema();
    const id = Number(req.params.id) || 0;
    const shown = Math.min(3660, Math.max(1, Math.floor(Number(req.query.days)) || DAYS));
    const [[user]] = await db.query("SELECT id, name, email, role, job_title, approval_status FROM users WHERE id = ?", [id]);
    const [[known]] = user ? [[null]] : await db.query("SELECT actor_name AS name, actor_role AS role FROM activity_logs WHERE actor_user_id = ? ORDER BY id DESC LIMIT 1", [id]);
    const person = user || known;
    if (!person || !ROLE_LABEL[person.role]) return res.status(404).json({ message: "Person not found." });

    const [[sessions], [slots], [actions], [wrong], [[start]]] = await Promise.all([
      db.query(`SELECT id, role, ip_address, user_agent, city, DATE_FORMAT(login_at, '%Y-%m-%d') AS day, HOUR(login_at) AS hour,
                  UNIX_TIMESTAMP(login_at) AS login, UNIX_TIMESTAMP(logout_at) AS logout, UNIX_TIMESTAMP(last_activity_at) AS seen
                FROM user_sessions WHERE user_id = ? ORDER BY id`, [id]),
      db.query("SELECT DATE_FORMAT(slot, '%Y-%m-%d') AS day, COUNT(*) AS n FROM user_active_slots WHERE user_id = ? GROUP BY day", [id]),
      db.query("SELECT DATE_FORMAT(created_at, '%Y-%m-%d') AS day, COUNT(*) AS n FROM activity_logs WHERE actor_user_id = ? AND action_key NOT IN (?) GROUP BY day", [id, NOT_WORK]),
      db.query("SELECT DATE_FORMAT(created_at, '%Y-%m-%d') AS day, COUNT(*) AS n FROM activity_logs WHERE action_key = 'login_failed' AND entity_id = ? GROUP BY day", [String(id)]),
      db.query("SELECT DATE_FORMAT(MIN(slot), '%Y-%m-%d') AS day FROM user_active_slots")
    ]);

    const days = new Map();
    const dayOf = day => { if (!days.has(day)) days.set(day, { day, logins: [], activeMinutes: null, actions: 0, wrongPasswords: 0 }); return days.get(day); };
    const now = Date.now() / 1000, devices = new Set(), cities = new Set();
    for (const row of sessions) {
      const device = deviceOf(row.user_agent), city = row.city || "", state = stateOf(row, now), notes = [];
      // "New" needs something to compare with, so the first known device and city are not marked.
      if (device && devices.size && !devices.has(device)) notes.push("New Device");
      if (city && cities.size && !cities.has(city)) notes.push("New City");
      if (row.hour >= 23 || row.hour < 5) notes.push("Night Sign-In");
      if (device) devices.add(device);
      if (city) cities.add(city);
      dayOf(row.day).logins.push({ id: row.id, in: ukTime(row.login), out: state === "ended" ? ukTime(row.logout) : null, lastSeen: ukTime(row.seen), state, device, city, ipAddress: row.ip_address || "", notes });
    }
    for (const row of actions) dayOf(row.day).actions = Number(row.n);
    for (const row of wrong) dayOf(row.day).wrongPasswords = Number(row.n);
    for (const row of slots) dayOf(row.day).activeMinutes = Number(row.n) * SLOT_MINUTES;
    // Days before active time was measured stay null ("not measured"), later days without use are 0.
    for (const item of days.values()) if (item.activeMinutes == null && start.day && item.day >= start.day) item.activeMinutes = 0;
    const all = [...days.values()].sort((a, b) => (a.day < b.day ? 1 : -1));
    res.json({
      person: { id, name: person.name || "No name", email: person.email || "", role: ROLE_LABEL[person.role], jobTitle: person.job_title || "", access: !user ? "deleted" : user.approval_status === "rejected" ? "off" : user.approval_status === "pending" ? "pending" : "on" },
      total: all.length,
      days: all.slice(0, shown)
    });
  } catch (error) {
    console.error("Activity profile:", error);
    res.status(500).json({ message: "The profile could not be loaded" });
  }
};
