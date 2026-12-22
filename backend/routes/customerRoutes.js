const express = require("express");
const router = express.Router();
const { numericParams } = require("../middleware/numericParams");
numericParams(router, ["id"]);
const c = require("../controllers/customerController");
const { requireModuleAccess } = require("../middleware/accessControl");

router.use(requireModuleAccess("customers"));

router.get("/", c.listCustomers);
router.get("/:id", c.getCustomerById);
router.post("/", c.createCustomer);
router.put("/:id", c.updateCustomer);
router.patch("/:id/inline", c.updateCustomerInline);
router.patch("/:id/status", c.updateCustomerStatus);
router.delete("/:id", c.deleteCustomer);
router.delete("/:id/permanent", c.removeCustomer);

module.exports = router;
