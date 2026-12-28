const db = require("../db/connection");
const { parseAccessModules, verifyActiveSession } = require("../controllers/authController");
const { logActivity, touchUserSession } = require("../utils/auditLogger");

async function readSessionUser(req) {
  const id = Number(req.headers["x-session-user-id"] || 0);
  if (!id) return null;
  const tokenPayload = await verifyActiveSession(req.headers["x-session-token"]);
  if (!tokenPayload || Number(tokenPayload.id) !== id) return null;
  // SELECT * so a database that has not added workspace_role yet still signs people in.
  const [[user]] = await db.query(`SELECT * FROM users WHERE id = ?`, [id]);
  if (!user) return null;
  return {
    id: user.id,
    name: user.name,
    role: user.role,
    approvalStatus: user.approval_status,
    accessModules: parseAccessModules(user.access_modules),
    workspaceRole: user.workspace_role || null
  };
}

function requireAdmin(req, res, next) {
  readSessionUser(req)
    .then((user) => {
      if (user?.role === "admin") {
        req.sessionUser = user;
        touchUserSession(req);
        return next();
      }
      if (!user) return res.status(401).json({ code: "SESSION_EXPIRED", message: "Login session has expired." });
      return res.status(403).json({ message: "Admin access is required." });
    })
    .catch((error) => res.status(500).json({ message: "Access check error", error: error.message }));
}

function requireModuleAccess(moduleKey) {
  return (req, res, next) => {
    readSessionUser(req)
      .then((user) => {
        if (!user) return res.status(401).json({ code: "SESSION_EXPIRED", message: "Login session has expired." });
        if (user.role === "admin") {
          req.sessionUser = user;
          touchUserSession(req);
          if (req.method === "GET" && req.path !== "/notifications" && req.path !== "/activity") {
            logActivity(req, { actor: user, module: moduleKey, action: "view", entityType: "panel", entityLabel: req.originalUrl });
          }
          return next();
        }
        if (user.role === "employee" && user.approvalStatus === "active" && user.accessModules.includes(moduleKey)) {
          req.sessionUser = user;
          touchUserSession(req);
          if (req.method === "GET") {
            logActivity(req, { actor: user, module: moduleKey, action: "view", entityType: "panel", entityLabel: req.originalUrl });
          }
          return next();
        }
        return res.status(403).json({ message: `Access to ${moduleKey} panel is not assigned.` });
      })
      .catch((error) => res.status(500).json({ message: "Access check error", error: error.message }));
  };
}

// Admin, or an active employee assigned to at least one of these pages.
function requireAnyModule(moduleKeys) {
  return (req, res, next) => {
    readSessionUser(req)
      .then((user) => {
        if (!user) return res.status(401).json({ code: "SESSION_EXPIRED", message: "Login session has expired." });
        const allowed = user.role === "admin"
          || (user.role === "employee" && user.approvalStatus === "active" && moduleKeys.some((key) => user.accessModules.includes(key)));
        if (!allowed) return res.status(403).json({ message: "This page is not assigned to you." });
        req.sessionUser = user;
        touchUserSession(req);
        return next();
      })
      .catch((error) => res.status(500).json({ message: "Access check error", error: error.message }));
  };
}

// Driver "/me" endpoints resolve the driver from the token; this rejects expired or revoked ones first.
function requireDriverSession(req, res, next) {
  verifyActiveSession(req.headers["x-session-token"])
    .then((payload) => {
      if (payload?.role === "driver") {
        // The activity log reads these headers; take them from the login, never from what was sent.
        req.headers["x-session-user-id"] = String(payload.id);
        req.headers["x-session-role"] = "driver";
        return next();
      }
      if (process.env.ALLOW_LEGACY_DRIVER_USER_ID === "true" && !req.headers["x-session-token"]) return next();
      return res.status(401).json({ code: "SESSION_EXPIRED", message: "Login session has expired." });
    })
    .catch((error) => res.status(500).json({ message: "Access check error", error: error.message }));
}

// Admin, or any approved employee (pages they open are still checked by requireModuleAccess).
function requireOfficeUser(req, res, next) {
  readSessionUser(req)
    .then((user) => {
      if (!user) return res.status(401).json({ code: "SESSION_EXPIRED", message: "Login session has expired." });
      if (user.role !== "admin" && !(user.role === "employee" && user.approvalStatus === "active")) {
        return res.status(403).json({ message: "Office access is required." });
      }
      req.sessionUser = user;
      touchUserSession(req);
      return next();
    })
    .catch((error) => res.status(500).json({ message: "Access check error", error: error.message }));
}

module.exports = {
  requireOfficeUser,
  requireAdmin,
  requireAnyModule,
  requireDriverSession,
  requireModuleAccess
};
