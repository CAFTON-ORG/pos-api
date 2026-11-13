import AnalyticsRepo, { ReportWindow } from "../repositories/analytics.repository";
import PurchaseReportRepo from "../repositories/purchase-report.repository";
import InventoryRepo from "../repositories/inventory.repository";
import { STORE_TIMEZONE } from "../config";
import { bucketStarts, resolveWindow, type PeriodQuery, type ResolvedWindow } from "../utils/report-window.util";
import LocationService from "./location.service";
import InventoryService from "./inventory.service";
import SaleService from "./sale.service";
import PurchaseOrderService from "./purchase-order.service";

export { LEGACY_RANGES as RANGES } from "../utils/report-window.util";
export type AnalyticsScope = "store" | "mine";

/** Who is asking. Employees only ever see their own sales; profit needs COST_VIEW. */
export type AnalyticsViewer = { id: string; isAdmin: boolean; canViewCost: boolean };

/** The overview also shows stock (INVENTORY_VIEW) and purchasing (PURCHASING_VIEW). */
export type OverviewViewer = AnalyticsViewer & { canViewInventory: boolean; canViewPurchasing: boolean };

const TOP_PRODUCTS = 5;
const RECENT = 5;
const REORDER_SHOWN = 5;
const PAYMENT_ORDER = ["cash", "gcash", "card", "other"];

/** The window as the response describes it: local days, inclusive. */
const describe = (w: ResolvedWindow) => ({
  preset: w.preset,
  from: w.firstDay,
  to: w.lastDay,
  days: w.days,
  previousFrom: w.previous.firstDay,
  previousTo: w.previous.lastDay,
  groupBy: w.groupBy,
});

/** Sales filters for a window: the viewer's own sales unless an admin asks for the store. */
function salesWindow(
  viewer: AnalyticsViewer,
  requested: AnalyticsScope,
  window: { from: Date; to: Date },
  locationId?: string,
) {
  const scope: AnalyticsScope = viewer.isAdmin ? requested : "mine";
  const w: ReportWindow = {
    timezone: STORE_TIMEZONE,
    cashierId: scope === "mine" ? viewer.id : undefined,
    locationId,
    from: window.from,
    to: window.to,
  };
  return { scope, w };
}

/**
 * The dashboard's figures. Money is centavos. Voided sales don't count and
 * refunds come off; days and hours are the store's (STORE_TIMEZONE). Every
 * figure is for the requested window next to the same number of days just
 * before it (see report-window.util). A figure the viewer may not see is left
 * out of the response, never sent as zero.
 */
export default class AnalyticsService {
  /** The sales breakdown: totals, daily trend, hours, categories, payment mix and best sellers. */
  static async sales(viewer: AnalyticsViewer, period: PeriodQuery, requested: AnalyticsScope, locationId?: string) {
    const window = resolveWindow(period, STORE_TIMEZONE);
    const { scope, w: current } = salesWindow(viewer, requested, window, locationId);
    const previous: ReportWindow = { ...current, from: window.previous.from, to: window.previous.to };

    const [now, before, items, itemsBefore, daily, hourly, byCategory, topProducts, paymentMix] = await Promise.all([
      AnalyticsRepo.totals(current),
      AnalyticsRepo.totals(previous),
      AnalyticsRepo.items(current),
      AnalyticsRepo.items(previous),
      AnalyticsRepo.daily(current),
      AnalyticsRepo.hourly(current),
      AnalyticsRepo.byCategory(current),
      AnalyticsRepo.topProducts(current, TOP_PRODUCTS),
      AnalyticsRepo.paymentMix(current),
    ]);

    const average = (revenue: number, transactions: number) => (transactions ? revenue / transactions : 0);
    const byDate = new Map(daily.map((d) => [d.date, d]));

    // Average per day in each hour, from the first to the last hour with any sales.
    const hours = hourly.map((h) => h.hour);
    const hourlyAverage =
      hours.length === 0
        ? []
        : Array.from({ length: Math.max(...hours) - Math.min(...hours) + 1 }, (_, i) => {
            const hour = Math.min(...hours) + i;
            return { hour, revenue: Math.round((hourly.find((h) => h.hour === hour)?.revenue ?? 0) / window.days) };
          });

    return {
      range: period.range && !period.preset && !period.from && !period.to ? period.range : null,
      window: describe(window),
      scope,
      summary: {
        revenue: { value: now.revenue, previous: before.revenue },
        transactions: { value: now.transactions, previous: before.transactions },
        averageSale: {
          value: average(now.revenue, now.transactions),
          previous: average(before.revenue, before.transactions),
        },
        itemsSold: { value: items.itemsSold, previous: itemsBefore.itemsSold },
        ...(viewer.canViewCost && {
          grossProfit: { value: items.grossProfit, previous: itemsBefore.grossProfit },
          // Sold before a cost was set: left out of gross profit.
          itemsWithoutCost: items.itemsWithoutCost,
        }),
      },
      daily: bucketStarts(window, "day").map((date) => byDate.get(date) ?? { date, revenue: 0, transactions: 0 }),
      hourly: hourlyAverage,
      byCategory: byCategory.map((c) => ({ category: c.category ?? "Uncategorized", revenue: c.revenue })),
      paymentMix: paymentMix
        .map((m) => ({ method: m.method.toLowerCase(), revenue: m.revenue, transactions: m.transactions }))
        .sort((a, b) => PAYMENT_ORDER.indexOf(a.method) - PAYMENT_ORDER.indexOf(b.method)),
      topProducts: topProducts.map((p) => ({
        name: p.variantName === "Regular" ? p.productName : `${p.productName} ${p.variantName}`,
        category: p.category ?? "Uncategorized",
        quantity: p.quantity,
        revenue: p.revenue,
      })),
    };
  }

  /**
   * The owner's overview across Sales, Purchasing and Inventory, in one request:
   *
   * - Sales and gross profit (COST_VIEW): the same figures as Sales Reports
   *   for the window; employees' own sales only.
   * - Purchases (PURCHASING_VIEW and COST_VIEW, since it's what goods cost):
   *   the value of goods accepted on receipts confirmed in the window, as in
   *   Purchase Reports, at the locations the viewer works at.
   * - Stock (INVENTORY_VIEW; its value also COST_VIEW): what's on hand now at
   *   one location (the default, as on the Inventory page), whatever the window.
   * - The latest sales and purchase orders (PURCHASING_VIEW) in the window.
   *
   * `locationId` narrows all of it to one location the viewer may read.
   */
  static async overview(viewer: OverviewViewer, period: PeriodQuery, requested: AnalyticsScope, locationId?: string) {
    const window = resolveWindow(period, STORE_TIMEZONE);
    const location = locationId ? await LocationService.resolve(viewer, locationId, "read") : null;
    const { scope, w: current } = salesWindow(viewer, requested, window, location?.id);
    const previous: ReportWindow = { ...current, from: window.previous.from, to: window.previous.to };
    const unit = window.groupBy;

    const accessible = await LocationService.accessibleIds(viewer);
    const purchaseScope = { locationIds: location ? [location.id] : accessible === "all" ? null : accessible };
    const showPurchases = viewer.canViewPurchasing && viewer.canViewCost;

    const [
      now,
      before,
      items,
      itemsBefore,
      trend,
      trendBefore,
      recentSales,
      received,
      receivedBefore,
      recentOrders,
      stock,
    ] = await Promise.all([
      AnalyticsRepo.totals(current),
      AnalyticsRepo.totals(previous),
      AnalyticsRepo.items(current),
      AnalyticsRepo.items(previous),
      AnalyticsRepo.periods(current, unit),
      AnalyticsRepo.periods(previous, unit),
      SaleService.list(viewer, {
        page: 1,
        pageSize: RECENT,
        locationId: location?.id,
        from: window.from,
        to: window.to,
        cashierId: scope === "mine" ? viewer.id : undefined,
      }),
      showPurchases ? PurchaseReportRepo.receivedByPeriod(purchaseScope, window, unit) : null,
      showPurchases ? PurchaseReportRepo.receivedByPeriod(purchaseScope, window.previous, unit) : null,
      viewer.canViewPurchasing
        ? PurchaseOrderService.list(viewer, {
            page: 1,
            pageSize: RECENT,
            locationId: location?.id,
            from: window.from,
            to: window.to,
          })
        : null,
      viewer.canViewInventory ? this.stock(viewer, location?.id) : null,
    ]);

    const buckets = bucketStarts(window, unit);
    const bucketsBefore = bucketStarts(window.previous, unit);
    const salesBy = new Map(trend.map((p) => [p.period, p]));
    const salesBefore = new Map(trendBefore.map((p) => [p.period, p]));
    const total = (m: Map<string, { value: number }>) => [...m.values()].reduce((sum, p) => sum + p.value, 0);

    return {
      window: describe(window),
      scope,
      totalSales: { value: now.revenue, previous: before.revenue },
      transactions: { value: now.transactions, previous: before.transactions },
      ...(viewer.canViewCost && {
        grossProfit: {
          value: items.grossProfit,
          previous: itemsBefore.grossProfit,
          itemsWithoutCost: items.itemsWithoutCost,
        },
      }),
      ...(received &&
        receivedBefore && {
          totalPurchases: {
            value: total(received),
            previous: total(receivedBefore),
            receipts: [...received.values()].reduce((sum, p) => sum + p.count, 0),
          },
        }),
      ...(stock && {
        inventoryLocation: stock.location,
        ...(stock.value !== undefined && { inventoryValue: stock.value }),
        trackedItems: stock.trackedItems,
        lowStock: stock.lowStock,
        outOfStock: stock.outOfStock,
        reorder: stock.reorder,
      }),
      // Each period of the window next to the period at the same position in the one before.
      salesTrend: buckets.map((period, i) => {
        const p = salesBy.get(period);
        const b = bucketsBefore[i] ? salesBefore.get(bucketsBefore[i]) : undefined;
        return {
          period,
          value: p?.net ?? 0,
          transactions: p?.transactions ?? 0,
          previous: bucketsBefore[i] ? b?.net ?? 0 : null,
        };
      }),
      ...(received && {
        purchasesTrend: buckets.map((period) => ({
          period,
          value: received.get(period)?.value ?? 0,
          receipts: received.get(period)?.count ?? 0,
        })),
      }),
      recentSales: recentSales.items,
      ...(recentOrders && {
        recentPurchaseOrders: recentOrders.items.map((o) => ({
          id: o.id,
          label: o.label,
          status: o.status,
          supplier: o.supplier,
          location: o.location,
          orderDate: o.orderDate,
          expectedDate: o.expectedDate,
          percentReceived: o.percentReceived,
          ...(viewer.canViewCost && { total: o.subtotal }),
        })),
      }),
    };
  }

  /** What's on hand now at one location: counts, value (COST_VIEW) and the most urgent items to reorder. */
  private static async stock(viewer: OverviewViewer, locationId?: string) {
    const location = await LocationService.resolve(viewer, locationId, "read");
    const [summary, reorder] = await Promise.all([
      InventoryRepo.summary(location.id),
      InventoryService.list(viewer, {
        locationId: location.id,
        page: 1,
        pageSize: REORDER_SHOWN,
        filter: "reorder",
        sort: "urgency",
        dir: "asc",
      }),
    ]);
    return {
      location: { id: location.id, name: location.name },
      trackedItems: summary.trackedItems,
      lowStock: summary.lowStock,
      outOfStock: summary.outOfStock,
      value: viewer.canViewCost ? summary.stockValue : undefined,
      reorder: reorder.items,
    };
  }
}
