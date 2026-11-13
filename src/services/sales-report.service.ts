import AnalyticsRepo, { type PeriodUnit, type ReportWindow } from "../repositories/analytics.repository";
import { REFUND_REASON_LABELS } from "./sale.service";
import QuantityUtil from "../utils/quantity.util";
import ApiError from "../utils/api-error.util";
import type { RefundReason } from "../generated/prisma/client";

/** Profit needs COST_VIEW. */
export type SalesReportViewer = { canViewCost: boolean };

const PAYMENT_ORDER = ["CASH", "GCASH", "CARD", "OTHER"];

const share = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 10000) / 100 : 0);
const margin = (profit: number, sales: number) => (sales > 0 ? Math.round((profit / sales) * 10000) / 100 : null);
const itemName = (productName: string, variantName: string) =>
  variantName === "Regular" ? productName : `${productName} ${variantName}`;

/** "2026-11-12" in the store's time zone. */
function localDate(d: Date, timezone: string) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: timezone }).format(d);
}

/**
 * The start of every period from `from`'s to the last moment before `to`, so
 * charts have no gaps: days, weeks from Monday (like Postgres' date_trunc), or
 * months. Date-only math, so no time zone or DST drift.
 */
export function periodStarts(w: { from: Date; to: Date; timezone: string }, unit: PeriodUnit) {
  const toUtc = (s: string) => {
    const [y, m, d] = s.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d));
  };
  const first = toUtc(localDate(w.from, w.timezone));
  const last = toUtc(localDate(new Date(w.to.getTime() - 1), w.timezone));
  const cursor = new Date(first);
  if (unit === "week") cursor.setUTCDate(cursor.getUTCDate() - ((cursor.getUTCDay() + 6) % 7));
  if (unit === "month") cursor.setUTCDate(1);

  const starts: string[] = [];
  for (let guard = 0; cursor <= last && guard < 400; guard++) {
    starts.push(cursor.toISOString().slice(0, 10));
    if (unit === "day") cursor.setUTCDate(cursor.getUTCDate() + 1);
    else if (unit === "week") cursor.setUTCDate(cursor.getUTCDate() + 7);
    else cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }
  return starts;
}

/**
 * Sales Reports: each answers with `rows` and `totals` (the shape the shared
 * export reads). Built on the same queries as the dashboard's analytics, over
 * an exact window. Voided sales never count; refunds come off the sale they
 * belong to. Money is centavos; percentages are 0–100 with two decimals.
 */
export default class SalesReportService {
  /** Before discounts, the discounts, what was paid, refunds and what was kept; reconciles with the Sales page. */
  static async summary(w: Required<Pick<ReportWindow, "from" | "to">> & ReportWindow) {
    const t = await AnalyticsRepo.salesTotals(w);
    const discounts = t.lineDiscounts + t.specialDiscounts + t.orderDiscounts;
    const net = t.sales - t.refunded;
    const totals = {
      transactions: t.transactions,
      grossSales: t.gross,
      discounts,
      lessVat: t.gross - discounts - t.sales,
      sales: t.sales,
      refunded: t.refunded,
      net,
      averageSale: t.transactions ? Math.round(net / t.transactions) : 0,
      unitsSold: t.units,
    };
    const rows = [
      { key: "grossSales", label: "Gross sales (before discounts)", amount: totals.grossSales },
      { key: "discounts", label: "Discounts", amount: -totals.discounts },
      ...(totals.lessVat ? [{ key: "lessVat", label: "VAT removed (Senior/PWD)", amount: -totals.lessVat }] : []),
      { key: "sales", label: "Sales", amount: totals.sales },
      { key: "refunded", label: "Refunds", amount: -totals.refunded },
      { key: "net", label: "Net sales", amount: totals.net },
    ];
    return { rows, totals };
  }

  static async byPeriod(w: Required<Pick<ReportWindow, "from" | "to">> & ReportWindow, unit: PeriodUnit) {
    const found = new Map((await AnalyticsRepo.periods(w, unit)).map((r) => [r.period, r]));
    const rows = periodStarts(w, unit).map((period) => {
      const r = found.get(period);
      const transactions = r?.transactions ?? 0;
      const net = r?.net ?? 0;
      return {
        period,
        transactions,
        sales: r?.sales ?? 0,
        refunded: r?.refunded ?? 0,
        net,
        averageSale: transactions ? Math.round(net / transactions) : 0,
        unitsSold: r?.units ?? 0,
      };
    });
    const sum = (key: "transactions" | "sales" | "refunded" | "net" | "unitsSold") =>
      rows.reduce((t, r) => t + r[key], 0);
    return {
      rows,
      totals: {
        groupBy: unit,
        transactions: sum("transactions"),
        sales: sum("sales"),
        refunded: sum("refunded"),
        net: sum("net"),
        unitsSold: sum("unitsSold"),
      },
    };
  }

  /** Every item sold: units and net sales kept, and its share of the total. */
  static async byProduct(w: ReportWindow) {
    // Something sold and fully refunded kept nothing: it's in the refunds report, not here.
    const items = (await AnalyticsRepo.byProduct(w)).filter((r) => r.revenue !== 0 || !r.quantity.isZero());
    const total = items.reduce((t, r) => t + r.revenue, 0);
    return {
      rows: items.map((r) => ({
        variantId: r.variantId,
        item: itemName(r.productName, r.variantName),
        category: r.category ?? "Uncategorized",
        unit: r.unit,
        quantity: QuantityUtil.format(r.quantity, r.precision),
        transactions: r.transactions,
        net: r.revenue,
        share: share(r.revenue, total),
      })),
      totals: { items: items.length, net: total },
    };
  }

  static async byCategory(w: ReportWindow) {
    const categories = (await AnalyticsRepo.byCategory(w)).filter((r) => r.revenue !== 0 || r.units !== 0);
    const total = categories.reduce((t, r) => t + r.revenue, 0);
    return {
      rows: categories.map((r) => ({
        categoryId: r.categoryId,
        category: r.category ?? "Uncategorized",
        unitsSold: r.units,
        transactions: r.transactions,
        net: r.revenue,
        share: share(r.revenue, total),
      })),
      totals: { categories: categories.length, unitsSold: categories.reduce((t, r) => t + r.units, 0), net: total },
    };
  }

  static async byCashier(w: ReportWindow) {
    const cashiers = await AnalyticsRepo.byCashier(w);
    const total = cashiers.reduce((t, r) => t + r.net, 0);
    return {
      rows: cashiers.map((r) => ({
        ...r,
        averageSale: r.transactions ? Math.round(r.net / r.transactions) : 0,
        share: share(r.net, total),
      })),
      totals: {
        cashiers: cashiers.length,
        transactions: cashiers.reduce((t, r) => t + r.transactions, 0),
        sales: cashiers.reduce((t, r) => t + r.sales, 0),
        refunded: cashiers.reduce((t, r) => t + r.refunded, 0),
        net: total,
      },
    };
  }

  /**
   * What each method brought in (change taken off cash) and paid back. With a
   * category, payments are those of whole sales that had something in it:
   * a payment isn't split by item.
   */
  static async byPaymentMethod(w: ReportWindow) {
    const [collected, refunds] = await Promise.all([AnalyticsRepo.paymentMix(w), AnalyticsRepo.refundsByMethod(w)]);
    const methods = [...new Set([...collected.map((c) => c.method), ...refunds.map((r) => r.method)])].sort(
      (a, b) => PAYMENT_ORDER.indexOf(a) - PAYMENT_ORDER.indexOf(b),
    );
    const totalCollected = collected.reduce((t, c) => t + c.revenue, 0);
    const rows = methods.map((method) => {
      const c = collected.find((x) => x.method === method);
      const r = refunds.find((x) => x.method === method);
      const amount = c?.revenue ?? 0;
      return {
        method,
        transactions: c?.transactions ?? 0,
        collected: amount,
        refunded: r?.amount ?? 0,
        net: amount - (r?.amount ?? 0),
        share: share(amount, totalCollected),
      };
    });
    return {
      rows,
      totals: {
        collected: totalCollected,
        refunded: rows.reduce((t, r) => t + r.refunded, 0),
        net: rows.reduce((t, r) => t + r.net, 0),
        wholeSales: !!w.categoryId,
      },
    };
  }

  /** Discounts by kind, then refunds by reason (with what happened to the goods). */
  static async discountsRefunds(w: ReportWindow) {
    const [d, reasons] = await Promise.all([AnalyticsRepo.discounts(w), AnalyticsRepo.refundsByReason(w)]);
    const discounts = [
      { kind: "LINE", label: "Line discounts", ...d.line },
      { kind: "ORDER", label: "Order discounts", ...d.order },
      { kind: "SENIOR", label: "Senior Citizen (20%)", ...d.senior },
      { kind: "PWD", label: "PWD (20%)", ...d.pwd },
    ];
    return {
      rows: discounts,
      refunds: reasons.map((r) => ({
        ...r,
        label: REFUND_REASON_LABELS[r.reasonCode as RefundReason] ?? r.reasonCode,
      })),
      totals: {
        discounts: discounts.reduce((t, r) => t + r.amount, 0),
        lessVat: d.lessVat,
        refunds: reasons.reduce((t, r) => t + r.refunds, 0),
        refunded: reasons.reduce((t, r) => t + r.amount, 0),
      },
    };
  }

  /**
   * Gross profit per item and category: net sales less what the kept items
   * cost when sold. Items sold without a cost are reported separately and
   * left out of the profit, as the dashboard does.
   */
  static async grossProfit(viewer: SalesReportViewer, w: ReportWindow) {
    if (!viewer.canViewCost) throw new ApiError(403, "Gross profit needs permission to see costs.");
    const items = await AnalyticsRepo.byProduct(w);

    const rows = items
      .filter((r) => r.costedRevenue !== 0 || r.cost !== 0)
      .map((r) => {
        const profit = r.costedRevenue - r.cost;
        return {
          variantId: r.variantId,
          item: itemName(r.productName, r.variantName),
          category: r.category ?? "Uncategorized",
          net: r.costedRevenue,
          cost: r.cost,
          profit,
          margin: margin(profit, r.costedRevenue),
        };
      })
      .sort((a, b) => b.profit - a.profit);

    const categories = new Map<string, { category: string; net: number; cost: number; profit: number }>();
    for (const r of rows) {
      const c = categories.get(r.category) ?? { category: r.category, net: 0, cost: 0, profit: 0 };
      c.net += r.net;
      c.cost += r.cost;
      c.profit += r.profit;
      categories.set(r.category, c);
    }

    const withoutCost = items
      .filter((r) => r.revenue - r.costedRevenue !== 0)
      .map((r) => ({
        variantId: r.variantId,
        item: itemName(r.productName, r.variantName),
        net: r.revenue - r.costedRevenue,
      }));

    const net = rows.reduce((t, r) => t + r.net, 0);
    const cost = rows.reduce((t, r) => t + r.cost, 0);
    return {
      rows,
      byCategory: [...categories.values()]
        .map((c) => ({ ...c, margin: margin(c.profit, c.net) }))
        .sort((a, b) => b.profit - a.profit),
      withoutCost,
      totals: {
        net,
        cost,
        profit: net - cost,
        margin: margin(net - cost, net),
        withoutCostNet: withoutCost.reduce((t, r) => t + r.net, 0),
        withoutCostItems: withoutCost.length,
      },
    };
  }
}
