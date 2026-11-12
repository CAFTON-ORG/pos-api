import express from "express";
import validSession from "../middleware/valid-session.middleware";
import requirePermission from "../middleware/require-permission.middleware";
import TransferCtrl from "../controllers/transfer.controller";

// Mounted at /transfers. Everything needs INVENTORY_TRANSFER; which transfers
// someone sees, dispatches or receives also depends on where they work (see TransferService).
const router = express.Router();
router.use(validSession, requirePermission("INVENTORY_TRANSFER"));

router.get("/", TransferCtrl.list);
router.get("/:id", TransferCtrl.get);
router.post("/", TransferCtrl.create);
router.patch("/:id", TransferCtrl.update);
router.post("/:id/dispatch", TransferCtrl.dispatch);
router.post("/:id/receive", TransferCtrl.receive);
router.post("/:id/cancel", TransferCtrl.cancel);

export default router;
