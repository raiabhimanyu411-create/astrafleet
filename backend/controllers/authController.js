const bcrypt = require("bcrypt");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const pool = require("../db/connection");
const { clearOwnPasswordTries, countOwnPasswordTry, ownPasswordPause } = require("../middleware/loginLimit");
const { checkDetails, nextEmployeeCode, passwordIssue } = require("../utils/officeLogin");
const { closeUserSession, createUserSession, isUserSessionActive, leaveLiveRooms, logActivity, markActive, revokeUserSessions } = require("../utils/auditLogger");

const employeeModules = new Set(["jobs", "customers", "trips", "drivers", "vehicles", "maintenance", "finance", "billing", "tracking", "alerts"]);

async function addColumnIfMissing(table, column, definition) {
  const [rows] = await pool.query(`SHOW COLUMNS FROM ${table} LIKE ?`, [column]);
  if (rows.length === 0) {
    try {
      await pool.query(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    } catch (error) {
      if (error.code !== "ER_DUP_FIELDNAME") throw error;
    }
  }
}

// Runs once per server process. It used to run on every login, and its ALTER TABLE on `users` collided
// with a driver being saved at the same moment ("Driver create error").
let employeeAuthSchemaReady = null;
function ensureEmployeeAuthSchema() {
  if (!employeeAuthSchemaReady) {
    employeeAuthSchemaReady = applyEmployeeAuthSchema().catch((error) => {
      employeeAuthSchemaReady = null;
      throw error;
    });
  }
  return employeeAuthSchemaReady;
}

async function applyEmployeeAuthSchema() {
  // Only change the role column when 'employee' is missing: an ALTER TABLE locks the table.
  const [[roleColumn]] = await pool.query("SHOW COLUMNS FROM users LIKE 'role'");
  if (!roleColumn || !String(roleColumn.Type || "").includes("'employee'")) {
    await pool.query("ALTER TABLE users MODIFY role ENUM('admin','driver','employee') NOT NULL DEFAULT 'driver'");
  }
  await addColumnIfMissing("users", "employee_code", "VARCHAR(40) DEFAULT NULL");
  await addColumnIfMissing("users", "phone", "VARCHAR(30) DEFAULT NULL");
  await addColumnIfMissing("users", "department", "VARCHAR(80) DEFAULT NULL");
  await addColumnIfMissing("users", "job_title", "VARCHAR(120) DEFAULT NULL");
  await addColumnIfMissing("users", "access_modules", "JSON DEFAULT NULL");
  await addColumnIfMissing("users", "approval_status", "ENUM('pending','active','rejected') NOT NULL DEFAULT 'active'");
  // Job role in the office (utils/workspaceRoles.js). NULL = no role: the employee keeps their pages.
  await addColumnIfMissing("users", "workspace_role", "VARCHAR(40) DEFAULT NULL");
}

function parseAccessModules(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

const SESSION_SECRET_FILE = path.join(__dirname, "..", ".session-secret");
const SESSION_TTL_MS = {
  admin: 12 * 60 * 60 * 1000,
  employee: 12 * 60 * 60 * 1000,
  driver: 30 * 24 * 60 * 60 * 1000
};
let cachedSessionSecret = null;

// Never fall back to a hardcoded secret: anyone with the source could forge admin tokens.
// Without SESSION_SECRET, a random secret is generated once and kept in a gitignored file
// (survives `git reset --hard` deploys) so tokens stay valid across restarts.
function sessionSecret() {
  if (cachedSessionSecret) return cachedSessionSecret;
  const fromEnv = process.env.SESSION_SECRET || process.env.JWT_SECRET;
  if (fromEnv) {
    cachedSessionSecret = fromEnv;
    return cachedSessionSecret;
  }
  try {
    cachedSessionSecret = fs.readFileSync(SESSION_SECRET_FILE, "utf8").trim() || null;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (!cachedSessionSecret) {
    cachedSessionSecret = crypto.randomBytes(48).toString("base64url");
    fs.writeFileSync(SESSION_SECRET_FILE, cachedSessionSecret, { mode: 0o600 });
    console.warn(`SESSION_SECRET is not set; generated one in ${SESSION_SECRET_FILE}.`);
  }
  return cachedSessionSecret;
}

function signSessionToken(user) {
  const issuedAt = Date.now();
  const payload = {
    id: user.id,
    role: user.role,
    issuedAt,
    expiresAt: issuedAt + (SESSION_TTL_MS[user.role] || SESSION_TTL_MS.admin),
    nonce: crypto.randomBytes(8).toString("base64url")
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = crypto.createHmac("sha256", sessionSecret()).update(encoded).digest("base64url");
  return `${encoded}.${signature}`;    
}

function verifySessionToken(token) {
  if (!token || typeof token !== "string" || !token.includes(".")) return null;
  const [encoded, signature] = token.split(".");
  const expected = crypto.createHmac("sha256", sessionSecret()).update(encoded).digest("base64url");
  if (!signature || signature.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
  try {
    const payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    if (!payload?.id || !payload?.role) return null;
    // Tokens issued before expiry existed carry no expiresAt and are rejected (one-time re-login).
    if (!Number.isFinite(payload.expiresAt) || Date.now() >= payload.expiresAt) return null;
    return payload;
  } catch {
    return null;
  }
}

// Signature + expiry + a live user_sessions row (logout and password change revoke it).
async function verifyActiveSession(token) {
  const payload = verifySessionToken(token);
  if (!payload) return null;
  if (!(await isUserSessionActive(token))) return null;
  return payload;
}

// Compared when the email is unknown, so a wrong email takes as long to refuse as a wrong password.
const UNKNOWN_USER_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString("hex"), 10);

async function login(req, res) {
  const { password } = req.body;
  const email = String(req.body.email || "").trim().toLowerCase();
  if (!email || !password) {
    return res.status(400).json({ error: "Email and password are required." });
  }

  try {
    await ensureEmployeeAuthSchema();

    const [rows] = await pool.execute(
      `SELECT id, name, email, password, role, approval_status, access_modules, workspace_role
       FROM users WHERE email = ?`,
      [email]
    );

    if (rows.length === 0) {
      await bcrypt.compare(String(password), UNKNOWN_USER_HASH);
      // What was typed is not kept: people sometimes type their password into the email box.
      await logActivity(req, { actor: { id: null, name: "Not signed in", role: "visitor" }, module: "session", action: "login_failed", entityType: "user", entityLabel: "an unknown email" });
      return res.status(401).json({ error: "Invalid email or password." });
    }

    const user = rows[0];
    const match = await bcrypt.compare(String(password), user.password);
    if (!match) {
      await logActivity(req, {
        actor: { id: null, name: "Not signed in", role: "visitor" },
        module: "session", action: "login_failed", entityType: "user", entityId: user.id, entityLabel: user.name
      });
      return res.status(401).json({ error: "Invalid email or password." });
    }

    if (user.role === "employee" && user.approval_status !== "active") {
      return res.status(403).json({
        error: user.approval_status === "rejected"
          ? "Your employee access has been turned off. Contact your admin."
          : "Your employee account is waiting for admin approval."
      });
    }

    if (user.role === "driver") {
      // SELECT * so this still works before the archived_at column has been added.
      const [[driver]] = await pool.execute(`SELECT * FROM drivers WHERE user_id = ? LIMIT 1`, [user.id]);
      if (driver?.archived_at) {
        return res.status(403).json({ error: "This driver account has been archived. Contact your transport office." });
      }
    }

    const sessionToken = signSessionToken(user);

    await createUserSession(req, user, sessionToken);
    if (user.role !== "driver") markActive(user.id).catch(error => console.error("Active time:", error.message));   // must not stop a login
    await logActivity(req, {
      actor: { id: user.id, name: user.name, role: user.role },
      module: user.role === "employee" ? "employee_portal" : user.role,
      action: "login",
      entityType: "user",
      entityId: user.id,
      entityLabel: user.name,
      details: { email: user.email, role: user.role }
    });

    res.json({
      role: user.role,
      name: user.name,
      id: user.id,
      sessionToken,
      approvalStatus: user.approval_status,
      accessModules: parseAccessModules(user.access_modules),
      workspaceRole: user.workspace_role || null
    });
  } catch (err) {
    console.error("Login error:", err);
    res.status(500).json({ error: "Server error. Please try again." });
  }
}

async function logout(req, res) {
  try {
    // Only a real, open login is logged as a logout; the id and role headers alone prove nothing.
    const payload = await verifyActiveSession(req.headers["x-session-token"] || req.body?.sessionToken);
    await closeUserSession(req);
    if (payload) {
      await leaveLiveRooms(payload.id);
      req.headers["x-session-user-id"] = String(payload.id);
      req.headers["x-session-role"] = payload.role;
      await logActivity(req, {
        module: "session",
        action: "logout",
        entityType: "user",
        entityId: payload.id,
        entityLabel: (await pool.execute("SELECT name FROM users WHERE id = ?", [payload.id]))[0][0]?.name || null,
        details: { role: payload.role }
      });
    }
    res.json({ message: "Logged out." });
  } catch (err) {
    res.status(500).json({ message: "Logout error", error: err.message });
  }
}

// Lets the client refresh role/pages without a re-login after admin changes access.
async function getMySession(req, res) {
  try {
    const payload = await verifyActiveSession(req.headers["x-session-token"]);
    if (!payload) return res.status(401).json({ code: "SESSION_EXPIRED", message: "Login session has expired." });

    const [[user]] = await pool.execute(
      `SELECT * FROM users WHERE id = ?`,
      [payload.id]
    );
    if (!user) return res.status(401).json({ code: "SESSION_EXPIRED", message: "Login session has expired." });

    res.json({
      id: user.id,
      name: user.name,
      role: user.role,
      approvalStatus: user.approval_status,
      accessModules: parseAccessModules(user.access_modules),
      workspaceRole: user.workspace_role || null
    });
  } catch (err) {
    res.status(500).json({ message: "Session check error", error: err.message });
  }
}

// Office staff only: the open page says that somebody is really using it (see markActive).
async function stillActive(req, res) {
  try {
    const payload = await verifyActiveSession(req.headers["x-session-token"]);
    if (!payload) return res.status(401).json({ code: "SESSION_EXPIRED", message: "Login session has expired." });
    if (payload.role !== "driver") await markActive(payload.id);
    res.status(204).end();
  } catch (err) {
    console.error("Active time:", err);
    res.status(500).json({ message: "Active time could not be saved" });
  }
}

async function getMyProfile(req, res) {
  try {
    const payload = await verifyActiveSession(req.headers["x-session-token"]);
    const userId = Number(req.headers["x-session-user-id"] || 0);
    if (!payload || payload.role !== "admin" || payload.id !== userId) {
      return res.status(401).json({ code: "SESSION_EXPIRED", message: "Admin session is required." });
    }

    const [[user]] = await pool.execute(
      `SELECT id, name, email, role, created_at FROM users WHERE id = ? AND role='admin'`,
      [userId]
    );
    if (!user) return res.status(404).json({ message: "Admin profile not found." });

    res.json({
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      createdAt: user.created_at
    });
  } catch (err) {
    res.status(500).json({ message: "Profile fetch error", error: err.message });
  }
}

async function updateMyProfile(req, res) {
  try {
    const payload = await verifyActiveSession(req.headers["x-session-token"]);
    const userId = Number(req.headers["x-session-user-id"] || 0);
    if (!payload || payload.role !== "admin" || payload.id !== userId) {
      return res.status(401).json({ code: "SESSION_EXPIRED", message: "Admin session is required." });
    }

    const name = String(req.body.name || "").trim();
    const email = String(req.body.email || "").trim().toLowerCase();
    const currentPassword = String(req.body.currentPassword || "");
    const newPassword = String(req.body.newPassword || "");

    if (!name || !email || !currentPassword) {
      return res.status(400).json({ message: "Name, email, and current password are required." });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ message: "Enter a valid email address." });
    }
    if (name.includes("@")) {
      return res.status(400).json({ field: "name", message: "Enter your name, not your email address. It is used to greet you and on records you sign." });
    }
    if (name.length > 100) return res.status(400).json({ field: "name", message: "The name can be 100 characters at most." });
    if (email.length > 150) return res.status(400).json({ field: "email", message: "The email can be 150 characters at most." });
    const weak = newPassword && passwordIssue(newPassword);
    if (weak) return res.status(400).json({ field: "newPassword", message: weak });

    const [[user]] = await pool.execute(
      `SELECT id, name, email, password FROM users WHERE id = ? AND role='admin'`,
      [userId]
    );
    if (!user) return res.status(404).json({ message: "Admin profile not found." });

    // Same pause as the other password pages: a few wrong tries, then a short wait.
    const paused = ownPasswordPause(userId);
    if (paused) return res.status(429).json({ field: "currentPassword", message: paused });
    countOwnPasswordTry(userId);
    const passwordOk = await bcrypt.compare(currentPassword, user.password);
    if (!passwordOk) return res.status(400).json({ field: "currentPassword", message: "Current password is incorrect." });
    clearOwnPasswordTries(userId);
    if (newPassword && newPassword === currentPassword) {
      return res.status(400).json({ field: "newPassword", message: "Choose a password you are not using now." });
    }

    const [[emailOwner]] = await pool.execute(
      `SELECT id FROM users WHERE email = ? AND id <> ? LIMIT 1`,
      [email, userId]
    );
    if (emailOwner) return res.status(409).json({ message: "This email is already used by another account." });

    const nextHash = newPassword ? await bcrypt.hash(newPassword, 10) : user.password;
    await pool.execute(
      `UPDATE users SET name=?, email=?, password=? WHERE id=? AND role='admin'`,
      [name, email, nextHash, userId]
    );
    if (newPassword) {
      // Sign out every other device that still holds a token from the old password.
      await revokeUserSessions(userId, { exceptToken: req.headers["x-session-token"] });
    }

    await logActivity(req, {
      actor: { id: userId, name, role: "admin" },
      module: "profile",
      action: "update",
      entityType: "admin_profile",
      entityId: userId,
      entityLabel: name,
      details: {
        changedName: user.name !== name,
        changedEmail: user.email !== email,
        changedPassword: Boolean(newPassword)
      }
    });

    res.json({
      message: "Profile updated.",
      profile: { id: userId, name, email, role: "admin" }
    });
  } catch (err) {
    res.status(500).json({ message: "Profile update error", error: err.message });
  }
}

// Any office user changes their own password. Every other device is signed out.
async function changeMyPassword(req, res) {
  try {
    const token = req.headers["x-session-token"];
    const payload = await verifyActiveSession(token);
    const [[user]] = payload ? await pool.execute("SELECT id, name, role, password, approval_status FROM users WHERE id = ?", [payload.id]) : [[]];
    if (!user || user.role === "driver" || user.approval_status !== "active") {
      return res.status(401).json({ code: "SESSION_EXPIRED", message: "Login session has expired." });
    }
    const currentPassword = String(req.body.currentPassword || "");
    const newPassword = String(req.body.newPassword || "");
    if (!currentPassword) return res.status(400).json({ field: "currentPassword", message: "Enter your current password." });
    const weak = passwordIssue(newPassword);
    if (weak) return res.status(400).json({ field: "newPassword", message: weak });

    const paused = ownPasswordPause(user.id);
    if (paused) return res.status(429).json({ message: paused });
    countOwnPasswordTry(user.id);
    if (!(await bcrypt.compare(currentPassword, user.password))) {
      return res.status(400).json({ field: "currentPassword", message: "Current password is incorrect." });
    }
    clearOwnPasswordTries(user.id);
    if (newPassword === currentPassword) return res.status(400).json({ field: "newPassword", message: "Choose a password you are not using now." });

    await pool.execute("UPDATE users SET password = ? WHERE id = ?", [await bcrypt.hash(newPassword, 10), user.id]);
    await revokeUserSessions(user.id, { exceptToken: token });
    await logActivity(req, {
      actor: { id: user.id, name: user.name, role: user.role },
      module: "profile", action: "password_change", entityType: "user", entityId: user.id, entityLabel: user.name
    });
    res.json({ message: "Password changed. Your other devices have been signed out." });
  } catch (err) {
    console.error("Password change error:", err);
    res.status(500).json({ message: "Password change error" });
  }
}

const REQUEST_SENT = "Request sent. An admin must approve it before you can sign in. If you already have an account with this email, sign in or ask your admin to reset the password.";

async function registerEmployee(req, res) {
  // jobTitle and department are asked here; an admin adding somebody may leave them out.
  const { details, issue } = checkDetails(req.body, { required: ["department", "jobTitle"] });
  if (issue) return res.status(400).json({ field: issue.field, error: issue.message });
  const password = String(req.body.password || "");
  const weak = passwordIssue(password);
  if (weak) return res.status(400).json({ field: "password", error: weak });
  const { name, email, phone, department, jobTitle } = details;

  try {
    await ensureEmployeeAuthSchema();

    // Same answer whether or not the email is known: this page is open to anyone, so it must not tell
    // a stranger who has an account here.
    const answer = { message: REQUEST_SENT };
    const [existing] = await pool.execute("SELECT id FROM users WHERE email = ?", [email]);
    const hash = await bcrypt.hash(password, 10);
    if (existing.length > 0) return res.status(201).json(answer);

    const employeeCode = await nextEmployeeCode();
    const [added] = await pool.execute(
      `INSERT INTO users
        (name, email, password, role, employee_code, phone, department, job_title, access_modules, approval_status)
       VALUES (?, ?, ?, 'employee', ?, ?, ?, ?, JSON_ARRAY(), 'pending')`,
      [name, email, hash, employeeCode, phone, department, jobTitle]
    );
    await logActivity(req, {
      actor: { id: null, name, role: "visitor" },
      module: "employees", action: "access_request", entityType: "employee", entityId: added.insertId, entityLabel: name
    });

    res.status(201).json(answer);
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") return res.status(201).json({ message: REQUEST_SENT });
    console.error("Employee registration error:", err);
    res.status(500).json({ error: "Server error. Please try again." });
  }
}

module.exports = {
  stillActive, SESSION_TTL_MS, verifyActiveSession, login, logout, getMySession, getMyProfile, updateMyProfile, changeMyPassword, registerEmployee, ensureEmployeeAuthSchema, employeeModules, parseAccessModules, signSessionToken, verifySessionToken };
