import express from "express";
import AuthCtrl from "../controllers/auth.controller";
import ForgotPasswordCtrl from "../controllers/forgot-password.controller";
import validSession from "../middleware/valid-session.middleware";

const router = express.Router();

router.post("/login", AuthCtrl.login);
router.post("/google", AuthCtrl.google);
router.post("/refresh", AuthCtrl.refresh);
router.post("/logout", AuthCtrl.logout);
router.post("/invite/accept", AuthCtrl.acceptInvite);

router.post("/forgot-password/send-otp", ForgotPasswordCtrl.sendOtp);
router.post("/forgot-password/verify-otp", ForgotPasswordCtrl.verifyOtp);
router.post("/forgot-password/reset", ForgotPasswordCtrl.resetPassword);

router.get("/me", validSession, AuthCtrl.me);
router.patch("/me/password", validSession, AuthCtrl.changePassword);
router.post("/logout-all", validSession, AuthCtrl.logoutAll);

export default router;
