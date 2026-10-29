import express from "express";
import validSession from "../middleware/valid-session.middleware";
import requireRole from "../middleware/require-role.middleware";
import SettingsCtrl from "../controllers/settings.controller";

// Any signed-in user reads the settings (the register prints the store's
// details and gates UI on the switches); only admins change the store details.
const router = express.Router();
router.use(validSession);

router.get("/", SettingsCtrl.get);
router.patch("/store", requireRole("ADMIN"), SettingsCtrl.updateStore);

export default router;
