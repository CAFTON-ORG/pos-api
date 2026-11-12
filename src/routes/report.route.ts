import express from "express";
import validSession from "../middleware/valid-session.middleware";
import requirePermission from "../middleware/require-permission.middleware";
import ReportCtrl from "../controllers/report.controller";

// Mounted at /reports. Every report needs REPORTS_VIEW, plus the module's own
// view permission; money in a report needs COST_VIEW (checked per report).
const router = express.Router();
router.use(validSession, requirePermission("REPORTS_VIEW"));

const inventory = requirePermission("INVENTORY_VIEW");
router.get("/inventory/valuation", inventory, ReportCtrl.inventoryValuation);
router.get("/inventory/stock-status", inventory, ReportCtrl.inventoryStockStatus);
router.get("/inventory/movers", inventory, ReportCtrl.inventoryMovers);
router.get("/inventory/movements", inventory, ReportCtrl.inventoryMovements);
router.get("/inventory/adjustments", inventory, ReportCtrl.inventoryAdjustments);

// Balances also need SUPPLIER_PAYMENTS, and invoiced / paid figures only appear with it (checked per report).
const purchasing = requirePermission("PURCHASING_VIEW");
router.get("/purchasing/summary", purchasing, ReportCtrl.purchasingSummary);
router.get("/purchasing/by-supplier", purchasing, ReportCtrl.purchasingBySupplier);
router.get("/purchasing/by-product", purchasing, ReportCtrl.purchasingByProduct);
router.get("/purchasing/balances", purchasing, ReportCtrl.purchasingBalances);
router.get("/purchasing/returns", purchasing, ReportCtrl.purchasingReturns);
router.get("/purchasing/trend", purchasing, ReportCtrl.purchasingTrend);

export default router;
