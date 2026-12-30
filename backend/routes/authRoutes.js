const { Router } = require("express");
const { getMyProfile, getMySession, changeMyPassword, login, logout, registerEmployee, stillActive, updateMyProfile } = require("../controllers/authController");

const { loginLimit, registerLimit } = require("../middleware/loginLimit");

const router = Router();
router.post("/login", loginLimit, login);
router.post("/logout", logout);
router.get("/session", getMySession);
router.post("/active", stillActive);
router.get("/me", getMyProfile);
router.patch("/me", updateMyProfile);
router.post("/password", changeMyPassword);
router.post("/employees/register", registerLimit, registerEmployee);

module.exports = router;
