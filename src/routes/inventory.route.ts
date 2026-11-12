import express from "express";
import validSession from "../middleware/valid-session.middleware";
import requirePermission from "../middleware/require-permission.middleware";
import InventoryCtrl from "../controllers/inventory.controller";

// Admins pass every permission check. Employees need the grant for each action.
const router = express.Router();
router.use(validSession);

router.get("/summary", requirePermission("INVENTORY_VIEW"), InventoryCtrl.summary);
router.get("/", requirePermission("INVENTORY_VIEW"), InventoryCtrl.list);
router.get("/variants/:id/movements", requirePermission("INVENTORY_VIEW"), InventoryCtrl.movements);
router.get("/movements", requirePermission("INVENTORY_VIEW"), InventoryCtrl.ledger);
router.get("/adjustments", requirePermission("INVENTORY_VIEW"), InventoryCtrl.adjustments);
router.post("/variants/:id/restock", requirePermission("INVENTORY_RESTOCK"), InventoryCtrl.restock);
router.post("/variants/:id/adjust", requirePermission("INVENTORY_ADJUST"), InventoryCtrl.adjust);
router.post("/receipts", requirePermission("INVENTORY_RESTOCK"), InventoryCtrl.receive);
router.post("/counts", requirePermission("INVENTORY_ADJUST"), InventoryCtrl.count);

export default router;
