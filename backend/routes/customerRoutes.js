const express = require("express");
const router = express.Router();
const { numericParams } = require("../middleware/numericParams");
numericParams(router, ["id"]);
const c = require("../controllers/customerController");
const { serialise } = require("../middleware/serialise");
const { requireModuleAccess } = require("../middleware/accessControl");

router.use(requireModuleAccess("customers"));
const names = serialise("customer-names");   // two saves at the same moment cannot make the same company twice

router.get("/", c.listCustomers);
router.get("/:id", c.getCustomerById);
router.post("/", names, c.createCustomer);
router.put("/:id", names, c.updateCustomer);
router.patch("/:id/inline", names, c.updateCustomerInline);
router.patch("/:id/status", c.updateCustomerStatus);
router.delete("/:id", c.deleteCustomer);
router.delete("/:id/permanent", c.removeCustomer);

module.exports = router;
