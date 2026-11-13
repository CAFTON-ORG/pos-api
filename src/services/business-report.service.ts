import AnalyticsRepo, { type PeriodUnit, type ReportWindow as SalesWindow } from "../repositories/analytics.repository";
import InventoryReportRepo, { type ReportScope, type ReportWindow } from "../repositories/inventory-report.repository";
import PurchaseReportRepo, { type PurchaseScope } from "../repositories/purchase-report.repository";
import ApiError from "../utils/api-error.util";
import PurchaseReportService, { type PurchaseReportViewer } from "./purchase-report.service";
import SalesReportService, { periodStarts } from "./sales-report.service";

/** What a business report covers: the same filters the module reports take. */
export type BusinessParams = {
  scope: ReportScope;
  purchaseScope: PurchaseScope;
  window: ReportWindow;
  sales: SalesWindow & { from: Date; to: Date };
  groupBy: PeriodUnit;
  viewer: PurchaseReportViewer;
};

const DAY_MS = 86_400_000;
const PAYMENT_OUT_ORDER = ["CASH", "BANK_TRANSFER", "CHECK", "GCASH", "OTHER"];

const round2 = (n: number) => Math.round(n * 100) / 100;
/** Percentage change from `before` to `now`; null when there's nothing to compare with. */
const change = (now: number, before: number) => (before ? round2(((now - before) / Math.abs(before)) * 100) : null);
const share = (part: number, whole: number) => (whole > 0 ? round2((part / whole) * 100) : 0);
const margin = (profit: number, sales: number) => (sales > 0 ? round2((profit / sales) * 100) : null);
const sum = <T>(rows: T[], value: (row: T) => number) => rows.reduce((total, row) => total + value(row), 0);

/** The window just before this one, as long: what "versus the previous period" compares with. */
function previousWindow(w: { from: Date; to: Date }) {
  const length = w.to.getTime() - w.from.getTime();
  return { from: new Date(w.from.getTime() - length), to: w.from };
}

/**
 * Business Reports: the owner's consolidated figures across Sales, Purchasing
 * and Inventory. Each only adds up what the module reports already work out
 * (same queries, same filters), so its figures reconcile with them; the
 * detail stays in the module reports. Needs REPORTS_VIEW and COST_VIEW (the
 * route checks); what's owed and paid to suppliers also needs
 * SUPPLIER_PAYMENTS, as in Purchase Reports.
 *
 * There are no operating expenses in the app (rent, payroll): profit stops at
 * gross profit, and "expenses" are the cost of what was sold and what
 * suppliers invoiced. Money is centavos; percentages are 0–100.
 */
export default class BusinessReportService {
  /** Net sales, transactions and average sale against the period before, with the trend. */
  static async salesPerformance(p: BusinessParams) {
    const previous = previousWindow(p.sales);
    const [now, before, trend] = await Promise.all([
      SalesReportService.summary(p.sales),
      SalesReportService.summary({ ...p.sales, ...previous }),
      SalesReportService.byPeriod(p.sales, p.groupBy),
    ]);
    const c = now.totals;
    const b = before.totals;
    const metric = (key: "net" | "transactions" | "averageSale" | "unitsSold", label: string) => ({
      key,
      label,
      value: c[key],
      previous: b[key],
      change: change(c[key], b[key]),
    });
    return {
      rows: trend.rows.map((r) => ({
        period: r.period,
        transactions: r.transactions,
        net: r.net,
        averageSale: r.averageSale,
      })),
      comparison: [
        metric("net", "Net sales"),
        metric("transactions", "Transactions"),
        metric("averageSale", "Average sale"),
        metric("unitsSold", "Items sold"),
      ],
      totals: {
        groupBy: p.groupBy,
        net: c.net,
        transactions: c.transactions,
        averageSale: c.averageSale,
        unitsSold: c.unitsSold,
        previousNet: b.net,
        previousTransactions: b.transactions,
        previousAverageSale: b.averageSale,
        netChange: change(c.net, b.net),
      },
      previous,
    };
  }

  /**
   * What was bought and sent back, how much of it came from the biggest
   * suppliers, and (with SUPPLIER_PAYMENTS) what's invoiced, paid and owed.
   */
  static async purchasingAnalysis(p: BusinessParams) {
    const [summary, suppliers, balances] = await Promise.all([
      PurchaseReportService.summary(p.viewer, p.purchaseScope, p.window),
      PurchaseReportRepo.bySupplier(p.purchaseScope, p.window),
      p.viewer.canPay ? PurchaseReportService.balances(p.viewer, p.purchaseScope) : null,
    ]);
    const t = summary.totals as Record<string, number>;
    const received = sum(suppliers, (s) => s.received);

    // The five biggest by goods accepted, then everyone else together.
    const ranked = [...suppliers].sort((a, b) => b.received - a.received || b.ordered - a.ordered);
    const top = ranked.slice(0, 5);
    const rest = ranked.slice(5);
    const row = (s: (typeof suppliers)[number]) => ({
      supplierId: s.supplierId as string | null,
      supplier: s.supplier,
      orders: s.orders,
      receipts: s.receipts,
      ordered: s.ordered,
      received: s.received,
      returned: s.returned,
      share: share(s.received, received),
    });
    const rows = top.map(row);
    if (rest.length > 0) {
      rows.push({
        supplierId: null,
        supplier: `${rest.length} other supplier${rest.length === 1 ? "" : "s"}`,
        orders: sum(rest, (s) => s.orders),
        receipts: sum(rest, (s) => s.receipts),
        ordered: sum(rest, (s) => s.ordered),
        received: sum(rest, (s) => s.received),
        returned: sum(rest, (s) => s.returned),
        share: share(
          sum(rest, (s) => s.received),
          received,
        ),
      });
    }

    return {
      rows,
      totals: {
        ordered: t.ordered,
        received: t.received,
        returned: t.returned,
        netPurchases: t.received - t.returned,
        ...(p.viewer.canPay && { invoiced: t.invoiced, paid: t.paid }),
        suppliers: suppliers.length,
        topSupplierShare: ranked.length ? share(ranked[0].received, received) : 0,
        topThreeShare: share(
          sum(ranked.slice(0, 3), (s) => s.received),
          received,
        ),
      },
      // Today's, whatever the period: what's owed is as of now.
      payables: balances && {
        suppliers: balances.totals.suppliers,
        owed: balances.totals.owed,
        overdue: balances.totals.d1to30 + balances.totals.d31to60 + balances.totals.d61to90 + balances.totals.over90,
        over90: balances.totals.over90,
        unappliedCredit: balances.totals.unappliedCredit,
        net: balances.totals.net,
      },
    };
  }

  /**
   * What stock was worth at the start and end of the period (at today's
   * costs, as Stock valuation counts it), by category, and how fast it
   * turned: cost of goods sold ÷ average inventory.
   */
  static async inventoryValuation(p: BusinessParams) {
    const [items, profit] = await Promise.all([
      InventoryReportRepo.valuationBetween(p.scope, p.window),
      SalesReportService.grossProfit(p.viewer, p.sales),
    ]);
    const categories = new Map<string, { categoryId: string | null; category: string; start: number; end: number }>();
    for (const item of items) {
      const key = item.categoryId ?? "";
      const c = categories.get(key) ?? {
        categoryId: item.categoryId,
        category: item.category ?? "Uncategorized",
        start: 0,
        end: 0,
      };
      c.start += item.start;
      c.end += item.end;
      categories.set(key, c);
    }
    const rows = [...categories.values()]
      .filter((c) => c.start !== 0 || c.end !== 0)
      .map((c) => ({ ...c, change: c.end - c.start, changePct: change(c.end, c.start) }))
      .sort((a, b) => b.end - a.end || a.category.localeCompare(b.category));

    const start = sum(rows, (r) => r.start);
    const end = sum(rows, (r) => r.end);
    const cogs = profit.totals.cost;
    const averageInventory = Math.round((start + end) / 2);
    const days = Math.max(1, Math.round((p.window.to.getTime() - p.window.from.getTime()) / DAY_MS));
    const turnover = averageInventory > 0 ? round2(cogs / averageInventory) : null;
    return {
      rows,
      totals: {
        start,
        end,
        change: end - start,
        changePct: change(end, start),
        cogs,
        averageInventory,
        turnover,
        days,
        // How many days the average stock would last at the period's pace of sales.
        daysOfInventory: turnover ? Math.round(days / turnover) : null,
      },
    };
  }

  /**
   * Gross sales down to gross profit: net sales less the cost recorded on
   * each item when it was sold. Items sold without a cost are taken out
   * before the cost, so they don't count as pure profit.
   */
  static async profitAndLoss(p: BusinessParams) {
    const [summary, profit] = await Promise.all([
      SalesReportService.summary(p.sales),
      SalesReportService.grossProfit(p.viewer, p.sales),
    ]);
    const t = summary.totals;
    const g = profit.totals;
    const rows = [
      { key: "grossSales", label: "Gross sales", amount: t.grossSales, kind: "line" },
      { key: "discounts", label: "Less discounts", amount: -t.discounts, kind: "line" },
      ...(t.lessVat
        ? [{ key: "lessVat", label: "Less VAT removed (Senior/PWD)", amount: -t.lessVat, kind: "line" }]
        : []),
      { key: "refunded", label: "Less refunds", amount: -t.refunded, kind: "line" },
      { key: "net", label: "Net sales", amount: t.net, kind: "subtotal" },
      ...(g.withoutCostNet
        ? [{ key: "withoutCost", label: "Less sales of items without a cost", amount: -g.withoutCostNet, kind: "line" }]
        : []),
      { key: "cogs", label: "Cost of goods sold", amount: -g.cost, kind: "line" },
      { key: "grossProfit", label: "Gross profit", amount: g.profit, kind: "total" },
    ];
    return {
      rows,
      byCategory: profit.byCategory,
      totals: {
        grossSales: t.grossSales,
        discounts: t.discounts,
        lessVat: t.lessVat,
        refunded: t.refunded,
        net: t.net,
        withoutCostNet: g.withoutCostNet,
        withoutCostItems: g.withoutCostItems,
        cogs: g.cost,
        grossProfit: g.profit,
        margin: g.margin,
      },
    };
  }

  /**
   * Month by month: what sales brought in, what the goods sold cost, the
   * gross profit, what was bought (accepted deliveries) and, with
   * SUPPLIER_PAYMENTS, what suppliers invoiced. Purchases and invoices are
   * shown beside the cost of goods sold, not added to it: they're the same
   * goods at a different time.
   */
  static async revenueVsExpenses(p: BusinessParams) {
    const [sales, purchases, invoiced] = await Promise.all([
      AnalyticsRepo.periods(p.sales, "month"),
      PurchaseReportRepo.trend(p.purchaseScope, p.window),
      p.viewer.canPay ? PurchaseReportRepo.invoicedByPeriod(p.purchaseScope, p.window, "month") : null,
    ]);
    const found = new Map(sales.map((s) => [s.period, s]));
    const rows = periodStarts(p.sales, "month").map((start) => {
      const s = found.get(start);
      const month = start.slice(0, 7);
      const grossProfit = (s?.costedNet ?? 0) - (s?.cost ?? 0);
      return {
        month,
        revenue: s?.net ?? 0,
        cogs: s?.cost ?? 0,
        grossProfit,
        margin: margin(grossProfit, s?.costedNet ?? 0),
        purchases: purchases.received.get(month)?.value ?? 0,
        ...(invoiced && { invoiced: invoiced.get(start)?.value ?? 0 }),
      };
    });
    const costedNet = sum(sales, (s) => s.costedNet);
    const grossProfit = sum(rows, (r) => r.grossProfit);
    return {
      rows,
      totals: {
        revenue: sum(rows, (r) => r.revenue),
        cogs: sum(rows, (r) => r.cogs),
        grossProfit,
        margin: margin(grossProfit, costedNet),
        purchases: sum(rows, (r) => r.purchases),
        ...(invoiced && { invoiced: sum(rows, (r) => r.invoiced ?? 0) }),
      },
    };
  }

  /**
   * Money in (sale payments less change, less refunds paid back) against
   * money out (payments to suppliers), per period, with a running balance.
   * Whole sales, so the category filter doesn't apply; supplier payments
   * belong to no location. Needs SUPPLIER_PAYMENTS.
   */
  static async cashFlow(p: BusinessParams) {
    if (!p.viewer.canPay) throw new ApiError(403, "Cash flow needs permission for supplier payments.");
    const sales = { ...p.sales, categoryId: undefined };
    const [cash, methods, payments] = await Promise.all([
      AnalyticsRepo.cashIn(sales, p.groupBy),
      SalesReportService.byPaymentMethod(sales),
      PurchaseReportRepo.paymentsByPeriod({ locationIds: null }, p.window, p.groupBy),
    ]);

    const outByPeriod = new Map<string, number>();
    const outByMethod = new Map<string, { method: string; amount: number; payments: number }>();
    for (const pay of payments) {
      outByPeriod.set(pay.period, (outByPeriod.get(pay.period) ?? 0) + pay.amount);
      const m = outByMethod.get(pay.method) ?? { method: pay.method, amount: 0, payments: 0 };
      m.amount += pay.amount;
      m.payments += pay.count;
      outByMethod.set(pay.method, m);
    }

    let balance = 0;
    const rows = periodStarts(sales, p.groupBy).map((period) => {
      const collected = cash.collected.get(period) ?? 0;
      const refunded = cash.refunded.get(period) ?? 0;
      const cashOut = outByPeriod.get(period) ?? 0;
      const net = collected - refunded - cashOut;
      balance += net;
      return { period, collected, refunded, cashIn: collected - refunded, cashOut, net, cumulative: balance };
    });

    return {
      rows,
      byMethod: {
        in: methods.rows.map((r) => ({ method: r.method, collected: r.collected, refunded: r.refunded, net: r.net })),
        out: [...outByMethod.values()].sort(
          (a, b) => PAYMENT_OUT_ORDER.indexOf(a.method) - PAYMENT_OUT_ORDER.indexOf(b.method),
        ),
      },
      totals: {
        groupBy: p.groupBy,
        collected: sum(rows, (r) => r.collected),
        refunded: sum(rows, (r) => r.refunded),
        cashIn: sum(rows, (r) => r.cashIn),
        cashOut: sum(rows, (r) => r.cashOut),
        net: sum(rows, (r) => r.net),
      },
    };
  }
}
