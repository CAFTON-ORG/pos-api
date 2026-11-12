import AnalyticsRepo, { ReportWindow } from "../repositories/analytics.repository";
import { STORE_TIMEZONE } from "../config";

export const RANGES = { "1d": 1, "7d": 7, "30d": 30, "90d": 90 } as const;
export type AnalyticsRange = keyof typeof RANGES;
export type AnalyticsScope = "store" | "mine";

/** Who is asking. Employees only ever see their own sales; profit needs COST_VIEW. */
export type AnalyticsViewer = { id: string; isAdmin: boolean; canViewCost: boolean };

const TOP_PRODUCTS = 5;
const PAYMENT_ORDER = ["cash", "gcash", "card", "other"];

/** "2026-10-30": today on the store's clock. */
function localToday(timezone: string) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: timezone }).format(new Date());
}

/** The `days` dates ending today, oldest first. Date-only math, so no time zone or DST drift. */
function datesEndingToday(days: number, timezone: string) {
  const [y, m, d] = localToday(timezone).split("-").map(Number);
  return Array.from({ length: days }, (_, i) =>
    new Date(Date.UTC(y, m - 1, d - (days - 1 - i))).toISOString().slice(0, 10),
  );
}

/**
 * The dashboard's sales report for today or the last 7, 30 or 90 days next to the
 * same-length period before. Money is centavos. Voided sales don't count and
 * refunds come off; days and hours are the store's (STORE_TIMEZONE).
 */
export default class AnalyticsService {
  static async sales(viewer: AnalyticsViewer, range: AnalyticsRange, requested: AnalyticsScope, locationId?: string) {
    const days = RANGES[range];
    // Employees get their own sales whatever they ask for; admins may look at just theirs.
    const scope: AnalyticsScope = viewer.isAdmin ? requested : "mine";
    const base = { timezone: STORE_TIMEZONE, cashierId: scope === "mine" ? viewer.id : undefined, locationId };
    const current: ReportWindow = { ...base, fromDaysAgo: days - 1, toDaysAgo: -1 };
    const previous: ReportWindow = { ...base, fromDaysAgo: 2 * days - 1, toDaysAgo: days - 1 };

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
            return { hour, revenue: Math.round((hourly.find((h) => h.hour === hour)?.revenue ?? 0) / days) };
          });

    return {
      range,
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
      daily: datesEndingToday(days, STORE_TIMEZONE).map(
        (date) => byDate.get(date) ?? { date, revenue: 0, transactions: 0 },
      ),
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
}
