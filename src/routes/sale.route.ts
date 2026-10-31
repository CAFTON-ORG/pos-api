import express from "express";
import validSession from "../middleware/valid-session.middleware";
import requireRole from "../middleware/require-role.middleware";
import SaleCtrl from "../controllers/sale.controller";

// Anyone signed in can ring up sales and see their own; admins see everyone's
// and are the only ones who can void or refund.
const router = express.Router();
router.use(validSession);

router.post("/", SaleCtrl.checkout);
router.get("/", SaleCtrl.list);
// Before /:id, so "receipt" isn't read as a sale id.
router.get("/receipt/:receiptNo", SaleCtrl.getByReceiptNo);
router.get("/:id", SaleCtrl.get);
router.post("/:id/void", requireRole("ADMIN"), SaleCtrl.void);
router.post("/:id/refunds", requireRole("ADMIN"), SaleCtrl.refund);

export default router;
