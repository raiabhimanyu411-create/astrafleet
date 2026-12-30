const express = require("express");
const { getOverview: getAdminOverview } = require("../controllers/adminController");
const { requireAdmin } = require("../middleware/accessControl");

const router = express.Router();

router.get("/admin", requireAdmin, getAdminOverview);

module.exports = router;
