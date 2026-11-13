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

// Sales need nothing more than REPORTS_VIEW (employees without it keep their own dashboard); gross profit needs COST_VIEW.
router.get("/sales/summary", ReportCtrl.salesSummary);
router.get("/sales/by-period", ReportCtrl.salesByPeriod);
router.get("/sales/by-product", ReportCtrl.salesByProduct);
router.get("/sales/by-category", ReportCtrl.salesByCategory);
router.get("/sales/by-cashier", ReportCtrl.salesByCashier);
router.get("/sales/by-payment-method", ReportCtrl.salesByPaymentMethod);
router.get("/sales/discounts-refunds", ReportCtrl.salesDiscountsRefunds);
router.get("/sales/gross-profit", requirePermission("COST_VIEW"), ReportCtrl.salesGrossProfit);

// The owner's consolidated figures: all about money, so COST_VIEW. What's owed and paid to suppliers
// also needs SUPPLIER_PAYMENTS (purchasing analysis leaves it out without; cash flow refuses).
const business = requirePermission("COST_VIEW");
router.get("/business/sales-performance", business, ReportCtrl.businessSalesPerformance);
router.get("/business/purchasing-analysis", business, ReportCtrl.businessPurchasingAnalysis);
router.get("/business/inventory-valuation", business, ReportCtrl.businessInventoryValuation);
router.get("/business/profit-and-loss", business, ReportCtrl.businessProfitAndLoss);
router.get("/business/revenue-vs-expenses", business, ReportCtrl.businessRevenueVsExpenses);
router.get("/business/cash-flow", business, ReportCtrl.businessCashFlow);

export default router;
