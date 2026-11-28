import prisma from "../utils/prisma";
import TenantContext from "../utils/tenant-context";
import { Prisma } from "../generated/prisma/client";

/**
 * Sales figures, added up in SQL: the dashboard's analytics and the Sales
 * Reports both read them from here. Every query takes a window — whole local
 * days back from today (the dashboard), or an exact `from`/`to` (reports;
 * `to` exclusive) — and optionally a cashier, locations and a category.
 * Voided sales never count; refunds come off the sale they belong to, on the
 * day of that sale. Money is centavos.
 *
 * Item figures (totals, products, categories, discounts, profit) only count
 * the items in the category when there is one; whole-sale figures (payments)
 * count the sales that had at least one item in it.
 */

export type ReportWindow = {
  timezone: string;
  /** Days back from today where the window starts (0 = today). */
  fromDaysAgo?: number;
  /** Days back from today where it ends, exclusive (-1 = through the end of today). */
  toDaysAgo?: number;
  /** An exact window instead: from (inclusive) and to (exclusive). */
  from?: Date;
  to?: Date;
  cashierId?: string;
  /** Only sales rung up at this location. */
  locationId?: string;
  /** Only sales rung up at these locations (null or left out: anywhere). */
  locationIds?: string[] | null;
  /** Only items in this category. */
  categoryId?: string;
};

export type PeriodUnit = "day" | "week" | "month";

const num = (value: bigint | number | Prisma.Decimal | null) => Number(value ?? 0);

/** When the sale happened, on the store's clock. */
const localTime = (tz: string) => Prisma.sql`(("s"."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE ${tz})`;

/** The item (aliased "i") is in the window's category. */
const itemInCategory = (w: ReportWindow) =>
  w.categoryId
    ? Prisma.sql`AND EXISTS (SELECT 1 FROM "ProductVariant" "cv" JOIN "Product" "cp" ON "cp"."id" = "cv"."productId"
                             WHERE "cv"."id" = "i"."variantId" AND "cp"."categoryId" = ${w.categoryId})`
    : Prisma.empty;

/** Sales that count, inside the window, whatever their items. Expects the sale aliased as "s". */
function saleWhere(w: ReportWindow) {
  const today = Prisma.sql`date_trunc('day', now() AT TIME ZONE ${w.timezone})`;
  const when =
    w.from && w.to
      ? Prisma.sql`AND "s"."createdAt" >= ${w.from} AND "s"."createdAt" < ${w.to}`
      : Prisma.sql`AND ${localTime(w.timezone)} >= ${today} - make_interval(days => ${w.fromDaysAgo ?? 0}::int)
                   AND ${localTime(w.timezone)} < ${today} - make_interval(days => ${w.toDaysAgo ?? -1}::int)`;
  const locations = w.locationIds
    ? w.locationIds.length
      ? Prisma.sql`AND "s"."locationId" IN (${Prisma.join(w.locationIds)})`
      : Prisma.sql`AND FALSE`
    : Prisma.empty;
  return Prisma.sql`
    "s"."businessId" = ${TenantContext.businessId()}
    AND "s"."status" <> 'VOIDED'
    ${when}
    ${w.cashierId ? Prisma.sql`AND "s"."cashierId" = ${w.cashierId}` : Prisma.empty}
    ${w.locationId ? Prisma.sql`AND "s"."locationId" = ${w.locationId}` : Prisma.empty}
    ${locations}`;
}

/** Whole sales that count: with a category, those with at least one item in it. */
function where(w: ReportWindow) {
  return w.categoryId
    ? Prisma.sql`${saleWhere(w)} AND EXISTS (SELECT 1 FROM "SaleItem" "i" WHERE "i"."saleId" = "s"."id" ${itemInCategory(w)})`
    : saleWhere(w);
}

/** Items that count (aliased "i", their sale "s"): of sales that count, and in the category. */
function itemWhere(w: ReportWindow) {
  return Prisma.sql`${saleWhere(w)} ${itemInCategory(w)}`;
}

const ITEMS = Prisma.sql`FROM "SaleItem" "i" JOIN "Sale" "s" ON "s"."id" = "i"."saleId"`;
/** Items sold, net of refunds: pieces one by one; something sold by weight or length once per line. */
const NET_UNITS = Prisma.sql`CASE WHEN "i"."unitPrecision" = 0 THEN "i"."quantity" - "i"."refundedQuantity"
                                  WHEN "i"."quantity" > "i"."refundedQuantity" THEN 1 ELSE 0 END`;
/** What was paid for the item and kept (after refunds). */
const NET_SALES = Prisma.sql`("i"."lineTotal" - "i"."refundedAmount")`;
/** What the items kept cost, at the cost recorded when they were sold. */
const NET_COST = Prisma.sql`ROUND("i"."unitCost" * ("i"."quantity" - "i"."refundedQuantity"))`;
/** The line before any discount: quantity × unit price (with modifiers), as checkout rounded it. */
const LINE_GROSS = Prisma.sql`ROUND("i"."quantity" * "i"."unitPrice")`;

/** The local date a period starts on ("2026-11-02"): the day, Monday of the week, or the 1st of the month. */
const periodStart = (tz: string, unit: PeriodUnit) =>
  Prisma.sql`to_char(date_trunc(${unit}, ${localTime(tz)}), 'YYYY-MM-DD')`;

export default class AnalyticsRepo {
  static async totals(w: ReportWindow) {
    const [row] = await prisma.$queryRaw<{ revenue: bigint; transactions: bigint }[]>`
      SELECT COALESCE(SUM(${NET_SALES}), 0) AS "revenue", COUNT(DISTINCT "s"."id") AS "transactions"
      ${ITEMS} WHERE ${itemWhere(w)}`;
    return { revenue: num(row.revenue), transactions: num(row.transactions) };
  }

  /**
   * Items sold: pieces are counted one by one; something sold by weight or
   * length counts once per line. Gross profit uses the cost recorded on each
   * item at the time of sale, over the items whose cost was known.
   */
  static async items(w: ReportWindow) {
    const [row] = await prisma.$queryRaw<{ items: Prisma.Decimal; profit: Prisma.Decimal; uncosted: bigint }[]>`
      SELECT
        COALESCE(SUM(${NET_UNITS}), 0) AS "items",
        COALESCE(SUM(CASE WHEN "i"."unitCost" IS NULL THEN 0 ELSE ${NET_SALES} - ${NET_COST} END), 0) AS "profit",
        COUNT(*) FILTER (WHERE "i"."unitCost" IS NULL AND "i"."quantity" > "i"."refundedQuantity") AS "uncosted"
      ${ITEMS} WHERE ${itemWhere(w)}`;
    return { itemsSold: num(row.items), grossProfit: num(row.profit), itemsWithoutCost: num(row.uncosted) };
  }

  /**
   * Everything the Sales Reports summary needs, from the items: before
   * discounts, each kind of discount, what was paid, what was refunded.
   * Σ lineTotal is the sales' total, so these reconcile with the Sales page.
   */
  static async salesTotals(w: ReportWindow) {
    const [row] = await prisma.$queryRaw<
      {
        transactions: bigint;
        gross: Prisma.Decimal | null;
        lineDiscounts: bigint | null;
        specialDiscounts: bigint | null;
        orderDiscounts: bigint | null;
        sales: bigint | null;
        refunded: bigint | null;
        units: Prisma.Decimal | null;
      }[]
    >`
      SELECT COUNT(DISTINCT "s"."id") AS "transactions", SUM(${LINE_GROSS}) AS "gross",
             SUM("i"."lineDiscount") AS "lineDiscounts", SUM("i"."specialDiscount") AS "specialDiscounts",
             SUM("i"."orderDiscount") AS "orderDiscounts", SUM("i"."lineTotal") AS "sales",
             SUM("i"."refundedAmount") AS "refunded", SUM(${NET_UNITS}) AS "units"
      ${ITEMS} WHERE ${itemWhere(w)}`;
    return {
      transactions: num(row.transactions),
      gross: num(row.gross),
      lineDiscounts: num(row.lineDiscounts),
      specialDiscounts: num(row.specialDiscounts),
      orderDiscounts: num(row.orderDiscounts),
      sales: num(row.sales),
      refunded: num(row.refunded),
      units: num(row.units),
    };
  }

  /** Net sales and count per local day, only for days that had sales. */
  static async daily(w: ReportWindow) {
    return (await this.periods(w, "day")).map((r) => ({
      date: r.period,
      revenue: r.net,
      transactions: r.transactions,
    }));
  }

  /**
   * Per local day, week (from Monday) or month: sales, refunds and what was
   * kept, and what the kept items cost (over those sold with a cost, with the
   * net sales of those). Only periods that had sales.
   */
  static async periods(w: ReportWindow, unit: PeriodUnit) {
    const rows = await prisma.$queryRaw<
      {
        period: string;
        transactions: bigint;
        sales: bigint;
        refunded: bigint;
        units: Prisma.Decimal;
        costedNet: bigint | null;
        cost: Prisma.Decimal | null;
      }[]
    >`
      SELECT ${periodStart(w.timezone, unit)} AS "period", COUNT(DISTINCT "s"."id") AS "transactions",
             SUM("i"."lineTotal") AS "sales", SUM("i"."refundedAmount") AS "refunded", SUM(${NET_UNITS}) AS "units",
             SUM(CASE WHEN "i"."unitCost" IS NOT NULL THEN ${NET_SALES} END) AS "costedNet",
             SUM(CASE WHEN "i"."unitCost" IS NOT NULL THEN ${NET_COST} END) AS "cost"
      ${ITEMS} WHERE ${itemWhere(w)}
      GROUP BY 1`;
    return rows.map((r) => ({
      period: r.period,
      transactions: num(r.transactions),
      sales: num(r.sales),
      refunded: num(r.refunded),
      net: num(r.sales) - num(r.refunded),
      units: num(r.units),
      costedNet: num(r.costedNet),
      cost: num(r.cost),
    }));
  }

  /**
   * Money in per period: what sales brought in (payments less change), and
   * what was paid back on them. Like the rest of the sales figures, a refund
   * counts in the period of the sale it belongs to.
   */
  static async cashIn(w: ReportWindow, unit: PeriodUnit) {
    const [collected, refunded] = await Promise.all([
      prisma.$queryRaw<{ period: string; amount: bigint }[]>`
        SELECT ${periodStart(w.timezone, unit)} AS "period", SUM("s"."kept") AS "amount"
        FROM (
          SELECT "s"."id", MAX("s"."createdAt") AS "createdAt", SUM("pay"."amount") - MAX("s"."change") AS "kept"
          FROM "Payment" "pay" JOIN "Sale" "s" ON "s"."id" = "pay"."saleId"
          WHERE ${where(w)}
          GROUP BY "s"."id"
        ) "s"
        GROUP BY 1`,
      prisma.$queryRaw<{ period: string; amount: bigint }[]>`
        SELECT ${periodStart(w.timezone, unit)} AS "period", SUM("ri"."amount") AS "amount"
        FROM "RefundItem" "ri"
        JOIN "SaleItem" "i" ON "i"."id" = "ri"."saleItemId"
        JOIN "Sale" "s" ON "s"."id" = "i"."saleId"
        WHERE ${itemWhere(w)}
        GROUP BY 1`,
    ]);
    return {
      collected: new Map(collected.map((r) => [r.period, num(r.amount)])),
      refunded: new Map(refunded.map((r) => [r.period, num(r.amount)])),
    };
  }

  /** Net sales per local hour of the day (0–23), summed over the window. */
  static async hourly(w: ReportWindow) {
    const rows = await prisma.$queryRaw<{ hour: number; revenue: bigint }[]>`
      SELECT EXTRACT(HOUR FROM ${localTime(w.timezone)})::int AS "hour", SUM(${NET_SALES}) AS "revenue"
      ${ITEMS} WHERE ${itemWhere(w)}
      GROUP BY 1`;
    return rows.map((r) => ({ hour: r.hour, revenue: num(r.revenue) }));
  }

  /** Net item sales by the product's category (uncategorized as null), with units sold. */
  static async byCategory(w: ReportWindow) {
    const rows = await prisma.$queryRaw<
      {
        categoryId: string | null;
        category: string | null;
        revenue: bigint;
        units: Prisma.Decimal;
        transactions: bigint;
      }[]
    >`
      SELECT "c"."id" AS "categoryId", "c"."name" AS "category", SUM(${NET_SALES}) AS "revenue",
             SUM(${NET_UNITS}) AS "units", COUNT(DISTINCT "s"."id") AS "transactions"
      ${ITEMS}
      JOIN "ProductVariant" "v" ON "v"."id" = "i"."variantId"
      JOIN "Product" "p" ON "p"."id" = "v"."productId"
      LEFT JOIN "Category" "c" ON "c"."id" = "p"."categoryId"
      WHERE ${itemWhere(w)}
      GROUP BY 1, 2
      ORDER BY 3 DESC`;
    return rows.map((r) => ({
      categoryId: r.categoryId,
      category: r.category,
      revenue: num(r.revenue),
      units: num(r.units),
      transactions: num(r.transactions),
    }));
  }

  /** Best sellers by net sales, under the name they were sold as. */
  static async topProducts(w: ReportWindow, limit: number) {
    const rows = await prisma.$queryRaw<
      { productName: string; variantName: string; category: string | null; quantity: Prisma.Decimal; revenue: bigint }[]
    >`
      SELECT "i"."productName", "i"."variantName", MAX("c"."name") AS "category",
             SUM("i"."quantity" - "i"."refundedQuantity") AS "quantity",
             SUM(${NET_SALES}) AS "revenue"
      ${ITEMS}
      JOIN "ProductVariant" "v" ON "v"."id" = "i"."variantId"
      JOIN "Product" "p" ON "p"."id" = "v"."productId"
      LEFT JOIN "Category" "c" ON "c"."id" = "p"."categoryId"
      WHERE ${itemWhere(w)}
      GROUP BY "i"."productName", "i"."variantName"
      HAVING SUM(${NET_SALES}) > 0
      ORDER BY "revenue" DESC
      LIMIT ${limit}`;
    return rows.map((r) => ({
      productName: r.productName,
      variantName: r.variantName,
      category: r.category,
      quantity: num(r.quantity),
      revenue: num(r.revenue),
    }));
  }

  /**
   * Every item sold in the window, by variant: quantity kept, net sales, what
   * it cost (over the lines with a known cost) and net sales of lines without
   * one. Named as last sold.
   */
  static async byProduct(w: ReportWindow) {
    const rows = await prisma.$queryRaw<
      {
        variantId: string;
        productName: string;
        variantName: string;
        unit: string;
        precision: number;
        category: string | null;
        quantity: Prisma.Decimal;
        revenue: bigint;
        costedRevenue: bigint | null;
        cost: Prisma.Decimal | null;
        transactions: bigint;
      }[]
    >`
      SELECT "i"."variantId", MAX("i"."productName") AS "productName", MAX("i"."variantName") AS "variantName",
             MAX("i"."unitSymbol") AS "unit", MAX("i"."unitPrecision") AS "precision", MAX("c"."name") AS "category",
             SUM("i"."quantity" - "i"."refundedQuantity") AS "quantity", SUM(${NET_SALES}) AS "revenue",
             SUM(CASE WHEN "i"."unitCost" IS NOT NULL THEN ${NET_SALES} END) AS "costedRevenue",
             SUM(CASE WHEN "i"."unitCost" IS NOT NULL THEN ${NET_COST} END) AS "cost",
             COUNT(DISTINCT "s"."id") AS "transactions"
      ${ITEMS}
      JOIN "ProductVariant" "v" ON "v"."id" = "i"."variantId"
      JOIN "Product" "p" ON "p"."id" = "v"."productId"
      LEFT JOIN "Category" "c" ON "c"."id" = "p"."categoryId"
      WHERE ${itemWhere(w)}
      GROUP BY "i"."variantId"
      ORDER BY SUM(${NET_SALES}) DESC, MAX("i"."productName")`;
    return rows.map((r) => ({
      variantId: r.variantId,
      productName: r.productName,
      variantName: r.variantName,
      unit: r.unit,
      precision: r.precision,
      category: r.category,
      quantity: r.quantity,
      revenue: num(r.revenue),
      costedRevenue: num(r.costedRevenue),
      cost: num(r.cost),
      transactions: num(r.transactions),
    }));
  }

  /** Per cashier: sales rung up, what they took, refunds against them and what was kept. */
  static async byCashier(w: ReportWindow) {
    const rows = await prisma.$queryRaw<
      {
        cashierId: string;
        cashier: string;
        transactions: bigint;
        sales: bigint;
        refunded: bigint;
        units: Prisma.Decimal;
      }[]
    >`
      SELECT "u"."id" AS "cashierId", "u"."name" AS "cashier", COUNT(DISTINCT "s"."id") AS "transactions",
             SUM("i"."lineTotal") AS "sales", SUM("i"."refundedAmount") AS "refunded", SUM(${NET_UNITS}) AS "units"
      ${ITEMS} JOIN "User" "u" ON "u"."id" = "s"."cashierId"
      WHERE ${itemWhere(w)}
      GROUP BY 1, 2
      ORDER BY SUM("i"."lineTotal" - "i"."refundedAmount") DESC, 2`;
    return rows.map((r) => ({
      cashierId: r.cashierId,
      cashier: r.cashier,
      transactions: num(r.transactions),
      sales: num(r.sales),
      refunded: num(r.refunded),
      net: num(r.sales) - num(r.refunded),
      units: num(r.units),
    }));
  }

  /**
   * What each payment method brought in: what was paid, with the change taken
   * back off cash. Transactions count the sales that used the method.
   */
  static async paymentMix(w: ReportWindow) {
    const rows = await prisma.$queryRaw<{ method: string; revenue: bigint; transactions: bigint }[]>`
      SELECT "m"."method", SUM("m"."kept") AS "revenue", COUNT(*) AS "transactions"
      FROM (
        SELECT "pay"."method",
               SUM("pay"."amount") - CASE WHEN "pay"."method" = 'CASH' THEN MAX("s"."change") ELSE 0 END AS "kept"
        FROM "Payment" "pay" JOIN "Sale" "s" ON "s"."id" = "pay"."saleId"
        WHERE ${where(w)}
        GROUP BY "s"."id", "pay"."method"
      ) "m"
      GROUP BY 1`;
    return rows.map((r) => ({ method: r.method, revenue: num(r.revenue), transactions: num(r.transactions) }));
  }

  /** Money paid back, by the method it was paid back with (for the items that count). */
  static async refundsByMethod(w: ReportWindow) {
    const rows = await prisma.$queryRaw<{ method: string; amount: bigint; refunds: bigint }[]>`
      SELECT "r"."method"::text AS "method", SUM("ri"."amount") AS "amount", COUNT(DISTINCT "r"."id") AS "refunds"
      FROM "RefundItem" "ri"
      JOIN "Refund" "r" ON "r"."id" = "ri"."refundId"
      JOIN "SaleItem" "i" ON "i"."id" = "ri"."saleItemId"
      JOIN "Sale" "s" ON "s"."id" = "i"."saleId"
      WHERE ${itemWhere(w)}
      GROUP BY 1`;
    return rows.map((r) => ({ method: r.method, amount: num(r.amount), refunds: num(r.refunds) }));
  }

  /** Refunds by why they happened, with what happened to the goods (for the items that count). */
  static async refundsByReason(w: ReportWindow) {
    const rows = await prisma.$queryRaw<
      { reasonCode: string; refunds: bigint; amount: bigint; restocked: bigint; damaged: bigint; notReturned: bigint }[]
    >`
      SELECT "r"."reasonCode"::text AS "reasonCode", COUNT(DISTINCT "r"."id") AS "refunds", SUM("ri"."amount") AS "amount",
             COUNT(*) FILTER (WHERE "ri"."disposition" = 'RESTOCK') AS "restocked",
             COUNT(*) FILTER (WHERE "ri"."disposition" = 'DAMAGED') AS "damaged",
             COUNT(*) FILTER (WHERE "ri"."disposition" = 'NOT_RETURNED') AS "notReturned"
      FROM "RefundItem" "ri"
      JOIN "Refund" "r" ON "r"."id" = "ri"."refundId"
      JOIN "SaleItem" "i" ON "i"."id" = "ri"."saleItemId"
      JOIN "Sale" "s" ON "s"."id" = "i"."saleId"
      WHERE ${itemWhere(w)}
      GROUP BY 1
      ORDER BY 3 DESC`;
    return rows.map((r) => ({
      reasonCode: r.reasonCode,
      refunds: num(r.refunds),
      amount: num(r.amount),
      lines: { restocked: num(r.restocked), damaged: num(r.damaged), notReturned: num(r.notReturned) },
    }));
  }

  /**
   * Discounts given, by kind: line, order, and Senior / PWD (with the VAT taken
   * off before it, VAT-registered stores only). Counts are sales that had one.
   */
  static async discounts(w: ReportWindow) {
    const [row] = await prisma.$queryRaw<
      {
        line: bigint | null;
        lineSales: bigint;
        order: bigint | null;
        orderSales: bigint;
        senior: bigint | null;
        seniorSales: bigint;
        pwd: bigint | null;
        pwdSales: bigint;
        lessVat: Prisma.Decimal | null;
      }[]
    >`
      SELECT SUM("i"."lineDiscount") AS "line",
             COUNT(DISTINCT "s"."id") FILTER (WHERE "i"."lineDiscount" > 0) AS "lineSales",
             SUM("i"."orderDiscount") AS "order",
             COUNT(DISTINCT "s"."id") FILTER (WHERE "i"."orderDiscount" > 0) AS "orderSales",
             SUM("i"."specialDiscount") FILTER (WHERE "s"."specialDiscountType" = 'SENIOR') AS "senior",
             COUNT(DISTINCT "s"."id") FILTER (WHERE "i"."specialDiscount" > 0 AND "s"."specialDiscountType" = 'SENIOR') AS "seniorSales",
             SUM("i"."specialDiscount") FILTER (WHERE "s"."specialDiscountType" = 'PWD') AS "pwd",
             COUNT(DISTINCT "s"."id") FILTER (WHERE "i"."specialDiscount" > 0 AND "s"."specialDiscountType" = 'PWD') AS "pwdSales",
             SUM(${LINE_GROSS} - "i"."lineDiscount" - "i"."specialDiscount" - "i"."orderDiscount" - "i"."lineTotal") AS "lessVat"
      ${ITEMS} WHERE ${itemWhere(w)}`;
    return {
      line: { amount: num(row.line), sales: num(row.lineSales) },
      order: { amount: num(row.order), sales: num(row.orderSales) },
      senior: { amount: num(row.senior), sales: num(row.seniorSales) },
      pwd: { amount: num(row.pwd), sales: num(row.pwdSales) },
      lessVat: num(row.lessVat),
    };
  }
}
