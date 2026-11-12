import express from "express";
import validSession from "../middleware/valid-session.middleware";
import requireRole from "../middleware/require-role.middleware";
import LocationCtrl from "../controllers/location.controller";

// Mounted at /locations. Everyone signed in can list the locations they work
// at (the location switcher needs them); only admins change them.
const router = express.Router();
router.use(validSession);

router.get("/", LocationCtrl.list);
router.get("/:id", LocationCtrl.get);
router.post("/", requireRole("ADMIN"), LocationCtrl.create);
router.patch("/:id", requireRole("ADMIN"), LocationCtrl.update);
router.post("/:id/archive", requireRole("ADMIN"), LocationCtrl.archive);
router.post("/:id/restore", requireRole("ADMIN"), LocationCtrl.restore);
router.post("/:id/default", requireRole("ADMIN"), LocationCtrl.makeDefault);

export default router;
