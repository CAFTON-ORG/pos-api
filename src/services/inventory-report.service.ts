import InventoryReportRepo, { type ReportScope, type ReportWindow } from "../repositories/inventory-report.repository";
import QuantityUtil from "../utils/quantity.util";
import ApiError from "../utils/api-error.util";
import { Prisma } from "../generated/prisma/client";

/** Who is reading: anything with money in it needs COST_VIEW. */
export type ReportViewer = { canViewCost: boolean };

const DAY_MS = 86_400_000;
const label = (r: { product: string; variant: string }) => (r.variant === "Regular" ? r.product : `${r.product} ${r.variant}`);
const qty = (v: Prisma.Decimal | null, precision: number) => QuantityUtil.format(v ?? new Prisma.Decimal(0), precision);

/**
 * Inventory reports for the Inventory Reports page: each answers with `rows`
 * and `totals`, the shape the shared export reads. Consolidated figures (P&L,
 * cash flow) are Business Reports' job, not these.
 */
export default class InventoryReportService {
  /** What stock is worth, item by item. Only with COST_VIEW: it's nothing but costs. */
  static async valuation(viewer: ReportViewer, scope: ReportScope) {
    if (!viewer.canViewCost) throw new ApiError(403, "Stock valuation needs permission to see costs.");
    const rows = await InventoryReportRepo.valuation(scope);
    return {
      rows: rows.map((r) => ({
        variantId: r.variantId,
        item: label(r),
        category: r.category,
        unit: r.unit,
        onHand: qty(r.onHand, r.precision),
        cost: r.cost,
        value: r.value,
      })),
      totals: {
        items: rows.length,
        inStock: rows.filter((r) => r.onHand.gt(0)).length,
        withoutCost: rows.filter((r) => r.cost === null && r.onHand.gt(0)).length,
        value: rows.reduce((sum, r) => sum + r.value, 0),
      },
    };
  }

  /** What's out or low, and how many days what's left will last at the window's pace of sales. */
  static async stockStatus(scope: ReportScope, w: ReportWindow) {
    const days = Math.max(1, (w.to.getTime() - w.from.getTime()) / DAY_MS);
    const rows = await InventoryReportRepo.stockStatus(scope, w);
    return {
      rows: rows.map((r) => {
        const perDay = (r.unitsSold?.toNumber() ?? 0) / days;
        const out = r.onHand.lte(0);
        return {
          variantId: r.variantId,
          item: label(r),
          category: r.category,
          unit: r.unit,
          status: out ? ("OUT" as const) : ("LOW" as const),
          onHand: qty(r.onHand, r.precision),
          threshold: r.threshold === null ? null : qty(r.threshold, r.precision),
          soldPerDay: Math.round(perDay * 100) / 100,
          // At the window's pace; null when it didn't sell at all.
          daysOfCover: out ? 0 : perDay > 0 ? Math.floor(r.onHand.toNumber() / perDay) : null,
        };
      }),
      totals: {
        out: rows.filter((r) => r.onHand.lte(0)).length,
        low: rows.filter((r) => r.onHand.gt(0)).length,
      },
    };
  }

  /**
   * Fast movers (most sold first) or slow movers (least sold first, then
   * longest since a sale), with days since each last sold. `limit` rows.
   */
  static async movers(scope: ReportScope, w: ReportWindow, order: "fast" | "slow", limit: number) {
    const now = Date.now();
    const rows = (await InventoryReportRepo.movers(scope, w)).map((r) => ({
      variantId: r.variantId,
      item: label(r),
      category: r.category,
      unit: r.unit,
      onHand: qty(r.onHand, r.precision),
      unitsSold: qty(r.unitsSold, r.precision),
      sold: r.unitsSold?.toNumber() ?? 0,
      revenue: Number(r.revenue ?? 0),
      lastSoldAt: r.lastSoldAt,
      daysSinceLastSale: r.lastSoldAt ? Math.floor((now - r.lastSoldAt.getTime()) / DAY_MS) : null,
    }));
    rows.sort((a, b) =>
      order === "fast"
        ? b.sold - a.sold || b.revenue - a.revenue
        : a.sold - b.sold || (a.lastSoldAt?.getTime() ?? 0) - (b.lastSoldAt?.getTime() ?? 0),
    );
    const shown = rows.slice(0, limit).map(({ sold, ...row }) => row);
    return {
      rows: shown,
      totals: {
        items: rows.length,
        // Nothing sold in the whole window.
        notSold: rows.filter((r) => r.sold === 0).length,
        revenue: rows.reduce((sum, r) => sum + r.revenue, 0),
      },
    };
  }

  /** Every kind of movement in the window: how many, and what they were worth at cost (COST_VIEW). */
  static async movements(viewer: ReportViewer, scope: ReportScope, w: ReportWindow) {
    const rows = await InventoryReportRepo.movementTotals(scope, w);
    return {
      rows: rows.map(({ value, ...r }) => ({ ...r, ...(viewer.canViewCost && { value }) })),
      totals: { count: rows.reduce((sum, r) => sum + r.count, 0) },
    };
  }

  /** Hand corrections by reason: how many, and the stock value lost and gained (COST_VIEW). */
  static async adjustments(viewer: ReportViewer, scope: ReportScope, w: ReportWindow) {
    const rows = await InventoryReportRepo.adjustmentTotals(scope, w);
    return {
      rows: rows.map(({ lost, gained, ...r }) => ({ ...r, ...(viewer.canViewCost && { lost, gained }) })),
      totals: {
        count: rows.reduce((sum, r) => sum + r.count, 0),
        ...(viewer.canViewCost && {
          lost: rows.reduce((sum, r) => sum + r.lost, 0),
          gained: rows.reduce((sum, r) => sum + r.gained, 0),
        }),
      },
    };
  }
}
