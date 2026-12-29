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
const { trackJob } = require("../utils/jobHistory");
const track = trackJob();   // saves what changed, by whom and why, in the job's history

router.use(requireModuleAccess("jobs"));

router.get("/form-data",  j.getFormData);
router.post("/estimate-route", j.estimateRouteFromAddresses);
router.get("/",           j.listJobs);
router.get("/last-of-client", j.lastJobOfClient);
router.get("/:id",        j.getJobById);
router.get("/:id/history", j.getJobHistory);
router.get("/:id/route-map", j.getRouteMap);
router.get("/:id/drops/:dropKey/pod", j.getJobDropPod);
router.post("/",          booking, trackJob(body => body?.job?.id || body?.id), j.createJob);
router.put("/:id",        booking, track, j.updateJob);
router.patch("/:id/assignment", booking, track, j.updateJobAssignment);
router.patch("/:id/replace-vehicle", booking, track, j.replaceJobVehicle);
router.patch("/:id/status", booking, track, j.updateJobStatus);
router.get("/:id/notes",         j.getJobNotes);
router.post("/:id/notes",        j.addJobNote);
router.post("/:id/goods",        booking, track, goods.addGoods);
router.post("/:id/goods/:goodsId/decision", booking, track, goods.decideGoods);
router.post("/:id/stops",        booking, track, j.addJobStop);
router.delete("/:id/stops/:stopId", booking, track, j.deleteJobStop);
router.delete("/:id",            track, j.cancelJob);
router.get("/:id/delete-preview", j.getJobDeletePreview);
router.post("/:id/delete",       track, j.deleteJob);

module.exports = router;
