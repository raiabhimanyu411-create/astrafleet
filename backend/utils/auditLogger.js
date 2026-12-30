const { cityOf } = require("./cityOf");
const db = require("../db/connection");
const crypto = require("crypto");
const { emitAdminAuditEvent } = require("../realtime");
const { dateTimeKey, ukNowDateTimeKey } = require("./jobDateTimes");

let schemaReady = false;
let sessionSchemaReady = false;

const reasonCategories = new Set([
  "duplicate",
  "client_request",
  "incorrect_amount",
  "wrong_assignment",
  "compliance_issue",
  "data_correction",
  "other"
]);

async function addColumnIfMissing(table, column, definition) {
  const [rows] = await db.query(`SHOW COLUMNS FROM ${table} LIKE ?`, [column]);
  if (rows.length === 0) {
    try {
      await db.query(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    } catch (error) {
      if (error.code !== "ER_DUP_FIELDNAME") throw error;
    }
  }
}

async function ensureActivitySchema() {
  if (schemaReady) return;
  await db.query(
    `CREATE TABLE IF NOT EXISTS activity_logs (
      id INT AUTO_INCREMENT PRIMARY KEY,
      actor_user_id INT DEFAULT NULL,
      actor_name VARCHAR(120) DEFAULT NULL,
      actor_role VARCHAR(40) DEFAULT NULL,
      module_key VARCHAR(60) NOT NULL,
      action_key VARCHAR(60) NOT NULL,
      entity_type VARCHAR(80) DEFAULT NULL,
      entity_id VARCHAR(80) DEFAULT NULL,
      entity_label VARCHAR(180) DEFAULT NULL,
      reason TEXT DEFAULT NULL,
      reason_category VARCHAR(60) DEFAULT NULL,
      details JSON DEFAULT NULL,
      previous_hash CHAR(64) DEFAULT NULL,
      entry_hash CHAR(64) DEFAULT NULL,
      ip_address VARCHAR(80) DEFAULT NULL,
      user_agent VARCHAR(255) DEFAULT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_activity_created_at (created_at),
      INDEX idx_activity_actor (actor_user_id),
      INDEX idx_activity_module (module_key, action_key)
    ) ENGINE=InnoDB`
  );
  await addColumnIfMissing("activity_logs", "reason", "TEXT DEFAULT NULL");
  await addColumnIfMissing("activity_logs", "reason_category", "VARCHAR(60) DEFAULT NULL");
  await addColumnIfMissing("activity_logs", "details", "JSON DEFAULT NULL");
  await addColumnIfMissing("activity_logs", "previous_hash", "CHAR(64) DEFAULT NULL");
  await addColumnIfMissing("activity_logs", "entry_hash", "CHAR(64) DEFAULT NULL");
  await addColumnIfMissing("activity_logs", "hash_version", "TINYINT DEFAULT NULL");
  const [index] = await db.query("SHOW INDEX FROM activity_logs WHERE Key_name='idx_activity_hash'");
  if (!index.length) {
    await db.query("ALTER TABLE activity_logs ADD INDEX idx_activity_hash (entry_hash)").catch(error => { if (error.code !== "ER_DUP_KEYNAME") throw error; });
  }
  schemaReady = true;
}

async function ensureSessionSchema() {
  if (sessionSchemaReady) return;
  await db.query(
    `CREATE TABLE IF NOT EXISTS user_sessions (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      session_token_hash CHAR(64) NOT NULL,
      role VARCHAR(40) DEFAULT NULL,
      login_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      logout_at DATETIME DEFAULT NULL,
      last_activity_at DATETIME DEFAULT NULL,
      ip_address VARCHAR(80) DEFAULT NULL,
      user_agent VARCHAR(255) DEFAULT NULL,
      INDEX idx_sessions_user (user_id),
      INDEX idx_sessions_token (session_token_hash)
    ) ENGINE=InnoDB`
  );
  await addColumnIfMissing("user_sessions", "city", "VARCHAR(120) DEFAULT NULL");
  // The five-minute pieces of a day in which somebody really used the TMS (mouse, keyboard or touch).
  await db.query(
    `CREATE TABLE IF NOT EXISTS user_active_slots (
      user_id INT NOT NULL,
      slot DATETIME NOT NULL,
      PRIMARY KEY (user_id, slot),
      INDEX idx_active_slot (slot)
    ) ENGINE=InnoDB`
  );
  sessionSchemaReady = true;
}

// Called by the open page at most once per five minutes, and only after real use: an unattended tab adds nothing.
async function markActive(userId) {
  await ensureSessionSchema();
  await db.query("INSERT IGNORE INTO user_active_slots (user_id, slot) VALUES (?, DATE_FORMAT(NOW() - INTERVAL MINUTE(NOW()) % 5 MINUTE, '%Y-%m-%d %H:%i:00'))", [userId]);
}

function readActorFromHeaders(req) {
  const id = Number(req.headers["x-session-user-id"] || 0) || null;
  const role = req.headers["x-session-role"] || null;
  return { id, role };
}

async function getActor(req) {
  const actor = readActorFromHeaders(req);
  if (!actor.id) return { id: null, name: "System", role: actor.role || "system" };

  try {
    const [[user]] = await db.query("SELECT id, name, role FROM users WHERE id = ?", [actor.id]);
    if (user) return { id: user.id, name: user.name, role: user.role };
  } catch {
    // Logging must not break the user action.
  }

  return { id: actor.id, name: "Unknown user", role: actor.role || "unknown" };
}

function publicActivityPayload(row) {
  return {
    id: row.id,
    actorName: row.actor_name || "System",
    actorRole: row.actor_role || "system",
    module: row.module_key,
    action: row.action_key,
    entityType: row.entity_type,
    entityId: row.entity_id,
    entityLabel: row.entity_label,
    reason: row.reason,
    createdAt: row.created_at
  };
}

function normalizeComparable(value) {
  if (value instanceof Date) return value.toISOString();
  if (value == null) return "";
  if (typeof value === "number") return Number(value);
  return String(value);
}

function buildChangeSet(before = {}, after = {}, keys = []) {
  return keys.reduce((acc, key) => {
    const from = normalizeComparable(before[key]);
    const to = normalizeComparable(after[key]);
    if (from !== to) acc[key] = { before: before[key] ?? null, after: after[key] ?? null };
    return acc;
  }, {});
}

function requestMeta(req) {
  return {
    // req.ip honours "trust proxy" (server.js): the client address nginx passes on, which a client
    // cannot fake. "::ffff:" is the IPv4-in-IPv6 prefix Node adds.
    ip: String(req.ip || req.socket?.remoteAddress || "").replace(/^::ffff:/, "") || null,
    userAgent: String(req.headers["user-agent"] || "").slice(0, 255) || null
  };
}

function cleanReason(value) {
  return String(value || "").trim();
}

function requireDeleteReason(req) {
  const reason = cleanReason(req.body?.reason || req.query?.reason);
  const category = String(req.body?.reasonCategory || req.query?.reasonCategory || "").trim();
  if (!reasonCategories.has(category)) {
    return { ok: false, message: "Select a valid deletion reason category." };
  }
  if (reason.length < 5) {
    return { ok: false, message: "Deletion reason is required and must be at least 5 characters." };
  }
  return { ok: true, reason, reasonCategory: category };
}

function tokenHash(token) {
  return crypto.createHash("sha256").update(String(token || "")).digest("hex");
}

// Throws on failure: a token without a session row would be rejected on every request.
async function createUserSession(req, user, sessionToken) {
  await ensureSessionSchema();
  const meta = requestMeta(req);
  await db.query(
    `INSERT INTO user_sessions (user_id, session_token_hash, role, login_at, last_activity_at, ip_address, user_agent, city)
     VALUES (?, ?, ?, NOW(), NOW(), ?, ?, ?)`,
    [user.id, tokenHash(sessionToken), user.role, meta.ip, meta.userAgent, user.role === "driver" ? null : cityOf(meta.ip)]
  );
}

async function isUserSessionActive(token) {
  if (!token) return false;
  await ensureSessionSchema();
  const [[session]] = await db.query(
    `SELECT id FROM user_sessions WHERE session_token_hash=? AND logout_at IS NULL LIMIT 1`,
    [tokenHash(token)]
  );
  return Boolean(session);
}

// An open page keeps its live connection; without this it would go on receiving chat and job events.
async function leaveLiveRooms(userId) {
  try {
    await require("./socketAccess").recheckRooms(userId);   // required here: socketAccess loads this file
  } catch (error) {
    console.error("[Realtime] Room check failed:", error.message);
  }
}

async function revokeUserSessions(userId, { exceptToken = null } = {}) {
  await ensureSessionSchema();
  await db.query(
    `UPDATE user_sessions SET logout_at=NOW()
     WHERE user_id=? AND logout_at IS NULL AND session_token_hash <> ?`,
    [userId, exceptToken ? tokenHash(exceptToken) : ""]
  );
  await leaveLiveRooms(userId);
}

async function touchUserSession(req) {
  const token = req.headers["x-session-token"];
  if (!token) return;
  try {
    await ensureSessionSchema();
    await db.query(
      `UPDATE user_sessions SET last_activity_at=NOW()
       WHERE session_token_hash=? AND logout_at IS NULL`,
      [tokenHash(token)]
    );
  } catch {
    // Best-effort session activity only.
  }
}

async function closeUserSession(req) {
  const token = req.headers["x-session-token"] || req.body?.sessionToken;
  if (!token) return;
  await ensureSessionSchema();
  await db.query(
    `UPDATE user_sessions SET logout_at=NOW(), last_activity_at=NOW()
     WHERE session_token_hash=? AND logout_at IS NULL`,
    [tokenHash(token)]
  );
}

// ── The record check ──────────────────────────────────────────────────────────
// Every entry carries a fingerprint of what was saved, made together with the fingerprint of the entry before it.
// The report works it out again from the row itself: a row edited in the database no longer matches, and when an
// entry is taken out, the next one points to something that is not there.
// Entries saved before 30 Dec 2026 (hash_version NULL) had a fingerprint that cannot be worked out again.
const HASH_VERSION = 2;
const sorted = value => {
  if (Array.isArray(value)) return value.map(sorted);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])]));
  return value ?? null;
};
const HASHED = ["actor_user_id", "actor_name", "actor_role", "module_key", "action_key", "entity_type", "entity_id", "entity_label", "reason", "reason_category", "ip_address", "user_agent"];
function fingerprint(row) {
  const details = typeof row.details === "string" ? JSON.parse(row.details) : row.details;
  const payload = [row.previous_hash || null, ...HASHED.map(key => (row[key] == null ? null : String(row[key]))), sorted(details ?? null), dateTimeKey(row.created_at)];
  return crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

// id → "ok", "changed", "gap" (the entry before it is gone) or "old" (cannot be checked).
async function checkEntries(rows) {
  const previous = [...new Set(rows.filter(row => row.hash_version).map(row => row.previous_hash).filter(Boolean))];
  const known = new Set();
  for (let i = 0; i < previous.length; i += 1000) {
    const [found] = await db.query("SELECT entry_hash FROM activity_logs WHERE entry_hash IN (?)", [previous.slice(i, i + 1000)]);
    for (const row of found) known.add(row.entry_hash);
  }
  return new Map(rows.map(row => {
    if (!row.hash_version) return [row.id, "old"];
    let same = false;
    try { same = fingerprint(row) === row.entry_hash; } catch { /* details were made unreadable */ }
    return [row.id, !same ? "changed" : row.previous_hash && !known.has(row.previous_hash) ? "gap" : "ok"];
  }));
}

const cut = (value, most) => (value == null || value === "" ? null : String(value).slice(0, most));
async function saveActivity(req, entry) {
  await ensureActivitySchema();
  const actor = entry.actor || await getActor(req);
  const meta = requestMeta(req);
  const [[last]] = await db.query("SELECT entry_hash FROM activity_logs WHERE entry_hash IS NOT NULL ORDER BY id DESC LIMIT 1");
  const row = {
    actor_user_id: actor.id ?? null, actor_name: cut(actor.name, 120), actor_role: cut(actor.role, 40), module_key: cut(entry.module, 60), action_key: cut(entry.action, 60),
    entity_type: cut(entry.entityType, 80), entity_id: cut(entry.entityId, 80), entity_label: cut(entry.entityLabel, 180),
    reason: cleanReason(entry.reason) || null, reason_category: cut(entry.reasonCategory, 60),
    details: entry.details ? JSON.stringify(entry.details) : null, previous_hash: last?.entry_hash || null, ip_address: cut(meta.ip, 80), user_agent: cut(meta.userAgent, 255),
    // UK wall-clock like every other operational time; the MySQL server clock may be in any timezone.
    created_at: ukNowDateTimeKey(), hash_version: HASH_VERSION
  };
  row.entry_hash = fingerprint(row);
  const [result] = await db.query("INSERT INTO activity_logs SET ?", [row]);
  // Page views are not news: an open report would load again at every click of everybody.
  if (row.action_key !== "view") emitAdminAuditEvent(publicActivityPayload({ ...row, id: result.insertId, created_at: new Date().toISOString() }));
}

// One after another, so each entry really follows the one before it. Never throws: the record must not stop the work.
let queue = Promise.resolve();
function logActivity(req, entry) {
  // A change of a job waits until the job's history has compared before and after (utils/jobHistory.js).
  if (req?.jobLog && ["job", "trip"].includes(entry.entityType)) {
    req.jobLog.push(entry);
    return Promise.resolve();
  }
  queue = queue.then(() => saveActivity(req, entry)).catch(error => console.error("Activity log error:", error.message));
  return queue;
}

module.exports = {
  markActive,
  checkEntries,
  leaveLiveRooms,
  buildChangeSet,
  closeUserSession,
  createUserSession,
  isUserSessionActive,
  revokeUserSessions,
  ensureActivitySchema,
  ensureSessionSchema,
  getActor,
  logActivity,
  requireDeleteReason,
  touchUserSession,
  reasonCategories
};
