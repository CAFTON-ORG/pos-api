import express from "express";
import AuthCtrl from "../controllers/auth.controller";
import ForgotPasswordCtrl from "../controllers/forgot-password.controller";
import { validAccountSession } from "../middleware/valid-session.middleware";

const router = express.Router();

router.post("/login", AuthCtrl.login);
router.post("/google", AuthCtrl.google);
router.post("/refresh", AuthCtrl.refresh);
router.post("/logout", AuthCtrl.logout);
router.post("/invite/accept", AuthCtrl.acceptInvite);
router.post("/sign-up", AuthCtrl.startSignUp);
router.post("/sign-up/verify", AuthCtrl.finishSignUp);

router.post("/forgot-password/send-otp", ForgotPasswordCtrl.sendOtp);
router.post("/forgot-password/verify-otp", ForgotPasswordCtrl.verifyOtp);
router.post("/forgot-password/reset", ForgotPasswordCtrl.resetPassword);

// The account works with or without a business.
router.get("/me", validAccountSession, AuthCtrl.me);
router.patch("/me/password", validAccountSession, AuthCtrl.changePassword);
router.post("/logout-all", validAccountSession, AuthCtrl.logoutAll);

export default router;
