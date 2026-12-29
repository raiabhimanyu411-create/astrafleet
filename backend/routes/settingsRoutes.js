const express = require("express");
const router = express.Router();
const ctrl = require("../controllers/settingsController");
const cleanup = require("../controllers/dataCleanupController");
const { numericParams } = require("../middleware/numericParams");
const { serialise } = require("../middleware/serialise");
const { requireAdmin, requireAnyModule, requireModuleAccess } = require("../middleware/accessControl");

// Admin Settings page: every setting with its label, help text, default and limits.
router.get("/schema", requireAdmin, ctrl.getSettingsSchema);
// Invoice / vehicle / maintenance screens: their defaults only, no costing figures.
router.get("/defaults", requireAnyModule(["billing", "vehicles", "maintenance"]), ctrl.getFormDefaults);
// The job form reads the costing rates to price a job; only an admin may change settings.
router.get("/", requireModuleAccess("jobs"), ctrl.getSettings);
router.put("/", requireAdmin, ctrl.updateSettings);

// Clean database: admins only. Runs one at a time with everything that books trucks and drivers.
numericParams(router, ["id"]);
router.get("/cleanup/items", requireAdmin, cleanup.listItems);
router.post("/cleanup/preview", requireAdmin, cleanup.preview);
router.post("/cleanup", requireAdmin, serialise("bookings"), cleanup.run);
router.get("/cleanup/history", requireAdmin, cleanup.history);
router.post("/cleanup/:id/undo", requireAdmin, serialise("bookings"), cleanup.undo);

module.exports = router;
