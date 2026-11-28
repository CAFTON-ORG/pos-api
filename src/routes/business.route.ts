import express from "express";
import BusinessCtrl from "../controllers/business.controller";
import validSession, { validAccountSession } from "../middleware/valid-session.middleware";
import requireRole from "../middleware/require-role.middleware";

// Businesses (pos-api#58). Listing, creating and switching work before the
// person has any business; the rest act on the session's current business.
const router = express.Router();

router.get("/", validAccountSession, BusinessCtrl.listMine);
router.post("/", validAccountSession, BusinessCtrl.create);
router.post("/:id/switch", validAccountSession, BusinessCtrl.switchTo);

router.patch("/current", validSession, requireRole("ADMIN"), BusinessCtrl.update);
// Owner only: checked in the service, which knows OWNER from ADMIN.
router.post("/current/transfer-ownership", validSession, BusinessCtrl.transferOwnership);
router.post("/current/leave", validSession, BusinessCtrl.leave);
router.delete("/current", validSession, BusinessCtrl.remove);

export default router;
