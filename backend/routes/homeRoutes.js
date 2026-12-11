// GET /api/home — "My dashboard" for the signed-in office user (utils/homeDashboard.js).
// Employees always get their own role. Admins get the owner view, or preview any role with ?view=<role>.
const express = require("express");
const { requireOfficeUser } = require("../middleware/accessControl");
const { buildHome, roleFromModules } = require("../utils/homeDashboard");
const { isWorkspaceRole, workspaceRoleList } = require("../utils/workspaceRoles");

const router = express.Router();

router.get("/", requireOfficeUser, async (req, res) => {
  try {
    const user = req.sessionUser;
    const isAdmin = user.role === "admin";
    const role = isAdmin
      ? (isWorkspaceRole(req.query.view) ? req.query.view : "owner")
      : (isWorkspaceRole(user.workspaceRole) ? user.workspaceRole : roleFromModules(user.accessModules));
    if (!role) return res.status(404).json({ message: "No dashboard is set up for your pages yet. Ask your admin to give you a job role." });
    const home = await buildHome(role);
    res.json({ ...home, name: user.name, canSwitchRole: isAdmin, roles: isAdmin ? workspaceRoleList() : undefined });
  } catch (error) {
    console.error("[Home] dashboard error:", error);
    res.status(500).json({ message: "Dashboard could not be loaded.", error: error.message });
  }
});

module.exports = router;
