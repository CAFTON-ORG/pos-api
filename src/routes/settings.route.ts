import express from "express";
import validSession from "../middleware/valid-session.middleware";
import requireRole from "../middleware/require-role.middleware";
import SettingsCtrl from "../controllers/settings.controller";

// Any signed-in user reads the settings (the register prints the store's
// details and prices by its setup); only admins change them.
const router = express.Router();
router.use(validSession);

router.get("/", SettingsCtrl.get);
router.patch("/store", requireRole("ADMIN"), SettingsCtrl.updateStore);
router.patch("/setup", requireRole("ADMIN"), SettingsCtrl.updateSetup);
// Purchasing & inventory defaults: their own save and stale-copy check, so a setup switch doesn't make the form stale.
router.patch("/preferences", requireRole("ADMIN"), SettingsCtrl.updatePreferences);

export default router;
