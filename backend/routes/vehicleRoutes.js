const express = require("express");
const router  = express.Router();
const { numericParams } = require("../middleware/numericParams");
numericParams(router, ["id", "docId", "recId", "defId"]);
const v       = require("../controllers/vehicleController");
const { requireModuleAccess } = require("../middleware/accessControl");

router.use(v.ensureVehicleSchema);
router.use(requireModuleAccess("vehicles"));

router.get("/",    v.listVehicles);
router.post("/dvla-lookup", v.lookUpDvla);
router.post("/trolleys", v.createTrolley);
router.patch("/trolleys/:id", v.updateTrolleyInline);
router.delete("/trolleys/:id", v.deleteTrolley);
router.get("/:id", v.getVehicleById);
router.post("/",   v.createVehicle);
router.put("/:id", v.updateVehicle);
router.patch("/:id/inline", v.updateVehicleInline);
router.patch("/:id/status", v.updateVehicleStatus);
router.delete("/:id", v.deleteVehicle);

router.post("/:id/documents",              v.addDocument);
router.put("/:id/documents/:docId",        v.updateDocument);
router.delete("/:id/documents/:docId",     v.deleteDocument);

router.post("/:id/maintenance",            v.addMaintenance);
router.delete("/:id/maintenance/:recId",   v.deleteMaintenance);

router.post("/:id/inspections",            v.addInspection);

router.post("/:id/defects",                v.addDefect);
router.patch("/:id/defects/:defId",        v.updateDefectStatus);

module.exports = router;
