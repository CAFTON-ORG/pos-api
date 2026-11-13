import { Request, Response } from "express";
import Joi from "joi";
import InventoryReportService from "../services/inventory-report.service";
import PurchaseReportService from "../services/purchase-report.service";
import SalesReportService from "../services/sales-report.service";
import BusinessReportService from "../services/business-report.service";
import type { PeriodUnit } from "../repositories/analytics.repository";
import { STORE_TIMEZONE } from "../config";
import type { PurchaseScope } from "../repositories/purchase-report.repository";
import LocationService from "../services/location.service";
import SettingsService from "../services/settings.service";
import type { ReportScope, ReportWindow } from "../repositories/inventory-report.repository";
import PermissionUtil from "../utils/permission.util";
import ApiError from "../utils/api-error.util";
import { locationIdSchema, locationViewerOf } from "./location.controller";

const DEFAULT_DAYS = 30;
const MAX_DAYS = 366;

const paramsSchema = Joi.object({
  locationId: locationIdSchema,
  categoryId: Joi.string().max(40),
  supplierId: Joi.string().max(40),
  cashierId: Joi.string().max(40),
  groupBy: Joi.string().valid("day", "week", "month").default("day"),
  from: Joi.date().iso(),
  to: Joi.date().iso(),
  order: Joi.string().valid("fast", "slow").default("fast"),
  limit: Joi.number().integer().min(1).max(200).default(50),
});

/**
 * What a report covers, from the query string: one location (checked) or every
 * one this person works at; optionally a category; and a window (`to`
 * exclusive), at most a year. Without `from`: the last 30 days, or for slow
 * movers the store's slow-mover window (Settings).
 */
async function paramsOf(req: Request) {
  const q = req.query;
  const { value, error } = paramsSchema.validate({
    locationId: q.locationId,
    categoryId: q.categoryId,
    supplierId: q.supplierId,
    cashierId: q.cashierId,
    groupBy: q.groupBy,
    from: q.from,
    to: q.to,
    order: q.order,
    limit: q.limit,
  });
  if (error) throw new ApiError(400, error.message);

  const viewer = locationViewerOf(req);
  let locationIds: string[] | null;
  if (value.locationId) locationIds = [(await LocationService.resolve(viewer, value.locationId, "read")).id];
  else {
    const ids = await LocationService.accessibleIds(viewer);
    locationIds = ids === "all" ? null : ids;
  }

  const to: Date = value.to ?? new Date();
  const days =
    !value.from && value.order === "slow" ? (await SettingsService.preferences()).slowMoverDays : DEFAULT_DAYS;
  const from: Date = value.from ?? new Date(to.getTime() - days * 86_400_000);
  if (from >= to) throw new ApiError(400, '"from" must be before "to".');
  if (to.getTime() - from.getTime() > MAX_DAYS * 86_400_000) throw new ApiError(400, "Pick a range of a year or less.");

  const scope: ReportScope = { locationIds, categoryId: value.categoryId };
  const purchaseScope: PurchaseScope = { ...scope, supplierId: value.supplierId };
  const window: ReportWindow = { from, to };
  // The sales a report covers: rung up at these locations in the window (store time for grouping).
  const sales = {
    timezone: STORE_TIMEZONE,
    from,
    to,
    locationIds,
    categoryId: value.categoryId as string | undefined,
    cashierId: value.cashierId as string | undefined,
  };
  const { role, permissions } = req.user!;
  const canViewCost = PermissionUtil.has(role, permissions, "COST_VIEW");
  const canPay = PermissionUtil.has(role, permissions, "SUPPLIER_PAYMENTS");
  return {
    scope,
    purchaseScope,
    window,
    sales,
    groupBy: value.groupBy as PeriodUnit,
    order: value.order as "fast" | "slow",
    limit: value.limit as number,
    viewer: { canViewCost, canPay },
  };
}

/** A report handler: work out what it covers, run it, answer with `{ rows, totals, from, to }`. */
const report =
  (run: (p: Awaited<ReturnType<typeof paramsOf>>) => Promise<object>) => async (req: Request, res: Response) => {
    try {
      const p = await paramsOf(req);
      return res.json({ message: { ...(await run(p)), from: p.window.from, to: p.window.to } });
    } catch (error) {
      return ApiError.send(res, error);
    }
  };

export default class ReportCtrl {
  static inventoryValuation = report((p) => InventoryReportService.valuation(p.viewer, p.scope));
  static inventoryStockStatus = report((p) => InventoryReportService.stockStatus(p.scope, p.window));
  static inventoryMovers = report((p) => InventoryReportService.movers(p.scope, p.window, p.order, p.limit));
  static inventoryMovements = report((p) => InventoryReportService.movements(p.viewer, p.scope, p.window));
  static inventoryAdjustments = report((p) => InventoryReportService.adjustments(p.viewer, p.scope, p.window));

  static purchasingSummary = report((p) => PurchaseReportService.summary(p.viewer, p.purchaseScope, p.window));
  static purchasingBySupplier = report((p) => PurchaseReportService.bySupplier(p.viewer, p.purchaseScope, p.window));
  static purchasingByProduct = report((p) => PurchaseReportService.byProduct(p.viewer, p.purchaseScope, p.window));
  static purchasingBalances = report((p) => PurchaseReportService.balances(p.viewer, p.purchaseScope));
  static purchasingReturns = report((p) => PurchaseReportService.returns(p.viewer, p.purchaseScope, p.window));
  static purchasingTrend = report((p) => PurchaseReportService.trend(p.viewer, p.purchaseScope, p.window));

  static salesSummary = report((p) => SalesReportService.summary(p.sales));
  static salesByPeriod = report((p) => SalesReportService.byPeriod(p.sales, p.groupBy));
  static salesByProduct = report((p) => SalesReportService.byProduct(p.sales));
  static salesByCategory = report((p) => SalesReportService.byCategory(p.sales));
  static salesByCashier = report((p) => SalesReportService.byCashier(p.sales));
  static salesByPaymentMethod = report((p) => SalesReportService.byPaymentMethod(p.sales));
  static salesDiscountsRefunds = report((p) => SalesReportService.discountsRefunds(p.sales));
  static salesGrossProfit = report((p) => SalesReportService.grossProfit(p.viewer, p.sales));

  static businessSalesPerformance = report((p) => BusinessReportService.salesPerformance(p));
  static businessPurchasingAnalysis = report((p) => BusinessReportService.purchasingAnalysis(p));
  static businessInventoryValuation = report((p) => BusinessReportService.inventoryValuation(p));
  static businessProfitAndLoss = report((p) => BusinessReportService.profitAndLoss(p));
  static businessRevenueVsExpenses = report((p) => BusinessReportService.revenueVsExpenses(p));
  static businessCashFlow = report((p) => BusinessReportService.cashFlow(p));
}
