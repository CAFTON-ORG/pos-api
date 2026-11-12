import prisma from "../utils/prisma";
import { Prisma } from "../generated/prisma/client";

/**
 * Sales reports, added up in SQL. Every query takes a window of whole local
 * days (in the store's time zone) and, for an employee, their cashier id.
 * Voided sales never count; refunds come off the sale they belong to, on the
 * day of that sale. Money is centavos.
 */

export type ReportWindow = {
  timezone: string;
  /** Days back from today where the window starts (0 = today). */
  fromDaysAgo: number;
  /** Days back from today where it ends, exclusive (-1 = through the end of today). */
  toDaysAgo: number;
  cashierId?: string;
  /** Only sales rung up at this location. */
  locationId?: string;
};

const num = (value: bigint | number | Prisma.Decimal | null) => Number(value ?? 0);

/** When the sale happened, on the store's clock. */
const localTime = (tz: string) => Prisma.sql`(("s"."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE ${tz})`;

/** Sales that count, inside the window. Expects the sale aliased as "s". */
function where(w: ReportWindow) {
  const today = Prisma.sql`date_trunc('day', now() AT TIME ZONE ${w.timezone})`;
  return Prisma.sql`
    "s"."status" <> 'VOIDED'
    AND ${localTime(w.timezone)} >= ${today} - make_interval(days => ${w.fromDaysAgo}::int)
    AND ${localTime(w.timezone)} < ${today} - make_interval(days => ${w.toDaysAgo}::int)
    ${w.cashierId ? Prisma.sql`AND "s"."cashierId" = ${w.cashierId}` : Prisma.empty}
    ${w.locationId ? Prisma.sql`AND "s"."locationId" = ${w.locationId}` : Prisma.empty}`;
}

/** Each sale with what was kept of it after refunds. */
function netSales(w: ReportWindow) {
  return Prisma.sql`
    SELECT "s"."id", "s"."createdAt", "s"."total" - COALESCE((SELECT SUM("r"."amount") FROM "Refund" "r" WHERE "r"."saleId" = "s"."id"), 0) AS "net"
    FROM "Sale" "s"
    WHERE ${where(w)}`;
}

export default class AnalyticsRepo {
  static async totals(w: ReportWindow) {
    const [row] = await prisma.$queryRaw<{ revenue: bigint; transactions: bigint }[]>`
      SELECT COALESCE(SUM("net"), 0) AS "revenue", COUNT(*) AS "transactions" FROM (${netSales(w)}) "n"`;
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
        COALESCE(SUM(CASE WHEN "i"."unitPrecision" = 0 THEN "i"."quantity" - "i"."refundedQuantity"
                          WHEN "i"."quantity" > "i"."refundedQuantity" THEN 1 ELSE 0 END), 0) AS "items",
        COALESCE(SUM(CASE WHEN "i"."unitCost" IS NULL THEN 0
                          ELSE ("i"."lineTotal" - "i"."refundedAmount")
                             - ROUND("i"."unitCost" * ("i"."quantity" - "i"."refundedQuantity")) END), 0) AS "profit",
        COUNT(*) FILTER (WHERE "i"."unitCost" IS NULL AND "i"."quantity" > "i"."refundedQuantity") AS "uncosted"
      FROM "SaleItem" "i" JOIN "Sale" "s" ON "s"."id" = "i"."saleId"
      WHERE ${where(w)}`;
    return { itemsSold: num(row.items), grossProfit: num(row.profit), itemsWithoutCost: num(row.uncosted) };
  }

  /** Net sales and count per local day, only for days that had sales. */
  static async daily(w: ReportWindow) {
    const rows = await prisma.$queryRaw<{ date: string; revenue: bigint; transactions: bigint }[]>`
      SELECT to_char(date_trunc('day', ${localTime(w.timezone)}), 'YYYY-MM-DD') AS "date",
             SUM("n"."net") AS "revenue", COUNT(*) AS "transactions"
      FROM (${netSales(w)}) "n" JOIN "Sale" "s" ON "s"."id" = "n"."id"
      GROUP BY 1`;
    return rows.map((r) => ({ date: r.date, revenue: num(r.revenue), transactions: num(r.transactions) }));
  }

  /** Net sales per local hour of the day (0–23), summed over the window. */
  static async hourly(w: ReportWindow) {
    const rows = await prisma.$queryRaw<{ hour: number; revenue: bigint }[]>`
      SELECT EXTRACT(HOUR FROM ${localTime(w.timezone)})::int AS "hour", SUM("n"."net") AS "revenue"
      FROM (${netSales(w)}) "n" JOIN "Sale" "s" ON "s"."id" = "n"."id"
      GROUP BY 1`;
    return rows.map((r) => ({ hour: r.hour, revenue: num(r.revenue) }));
  }

  /** Net item sales by the product's category today (uncategorized as null). */
  static async byCategory(w: ReportWindow) {
    const rows = await prisma.$queryRaw<{ category: string | null; revenue: bigint }[]>`
      SELECT "c"."name" AS "category", SUM("i"."lineTotal" - "i"."refundedAmount") AS "revenue"
      FROM "SaleItem" "i"
      JOIN "Sale" "s" ON "s"."id" = "i"."saleId"
      JOIN "ProductVariant" "v" ON "v"."id" = "i"."variantId"
      JOIN "Product" "p" ON "p"."id" = "v"."productId"
      LEFT JOIN "Category" "c" ON "c"."id" = "p"."categoryId"
      WHERE ${where(w)}
      GROUP BY 1
      ORDER BY 2 DESC`;
    return rows.map((r) => ({ category: r.category, revenue: num(r.revenue) }));
  }

  /** Best sellers by net sales, under the name they were sold as. */
  static async topProducts(w: ReportWindow, limit: number) {
    const rows = await prisma.$queryRaw<
      { productName: string; variantName: string; category: string | null; quantity: Prisma.Decimal; revenue: bigint }[]
    >`
      SELECT "i"."productName", "i"."variantName", MAX("c"."name") AS "category",
             SUM("i"."quantity" - "i"."refundedQuantity") AS "quantity",
             SUM("i"."lineTotal" - "i"."refundedAmount") AS "revenue"
      FROM "SaleItem" "i"
      JOIN "Sale" "s" ON "s"."id" = "i"."saleId"
      JOIN "ProductVariant" "v" ON "v"."id" = "i"."variantId"
      JOIN "Product" "p" ON "p"."id" = "v"."productId"
      LEFT JOIN "Category" "c" ON "c"."id" = "p"."categoryId"
      WHERE ${where(w)}
      GROUP BY "i"."productName", "i"."variantName"
      HAVING SUM("i"."lineTotal" - "i"."refundedAmount") > 0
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
}
