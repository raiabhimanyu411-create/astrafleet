const express = require("express");
const router = express.Router();
const { numericParams } = require("../middleware/numericParams");
numericParams(router, ["id", "stopId", "goodsId"]);
const j = require("../controllers/jobController");
const goods = require("../controllers/jobGoodsController");
const { requireModuleAccess } = require("../middleware/accessControl");
const { serialise } = require("../middleware/serialise");
// Writes that book a driver / truck / trailer run one at a time, so two saves cannot double-book.
const booking = serialise("bookings");

router.use(requireModuleAccess("jobs"));

router.get("/form-data",  j.getFormData);
router.post("/estimate-route", j.estimateRouteFromAddresses);
router.get("/",           j.listJobs);
router.get("/last-of-client", j.lastJobOfClient);
router.get("/:id",        j.getJobById);
router.get("/:id/route-map", j.getRouteMap);
router.get("/:id/drops/:dropKey/pod", j.getJobDropPod);
router.post("/",          booking, j.createJob);
router.put("/:id",        booking, j.updateJob);
router.patch("/:id/assignment", booking, j.updateJobAssignment);
router.patch("/:id/replace-vehicle", booking, j.replaceJobVehicle);
router.patch("/:id/status", booking, j.updateJobStatus);
router.get("/:id/notes",         j.getJobNotes);
router.post("/:id/notes",        j.addJobNote);
router.post("/:id/goods",        booking, goods.addGoods);
router.post("/:id/goods/:goodsId/decision", booking, goods.decideGoods);
router.post("/:id/stops",        booking, j.addJobStop);
router.delete("/:id/stops/:stopId", booking, j.deleteJobStop);
router.delete("/:id",            j.cancelJob);
router.get("/:id/delete-preview", j.getJobDeletePreview);
router.post("/:id/delete",       j.deleteJob);

module.exports = router;
