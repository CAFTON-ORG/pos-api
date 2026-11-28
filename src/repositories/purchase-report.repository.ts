import prisma from "../utils/prisma";
import { Prisma } from "../generated/prisma/client";
import { STORE_TIMEZONE } from "../config";
import TenantContext from "../utils/tenant-context";

/**
 * Purchasing reports, added up in SQL, for the current business (see
 * TenantContext). Orders count from when they were sent,
 * receipts from when they were confirmed (accepted goods only), returns from
 * when they went back, invoices by invoice date and payments by payment date;
 * `to` is exclusive. Money is centavos.
 */
export type PurchaseScope = { locationIds: string[] | null; supplierId?: string; categoryId?: string };
export type PurchaseWindow = { from: Date; to: Date };

const num = (v: bigint | number | Prisma.Decimal | null | undefined) => Number(v ?? 0);
const business = () => TenantContext.businessId();

const inLocations = (column: Prisma.Sql, ids: string[] | null) =>
  ids ? Prisma.sql`AND ${column} IN (${Prisma.join(ids)})` : Prisma.empty;
const forSupplier = (column: Prisma.Sql, id?: string) => (id ? Prisma.sql`AND ${column} = ${id}` : Prisma.empty);
const inCategory = (variantId: Prisma.Sql, id?: string) =>
  id
    ? Prisma.sql`AND EXISTS (SELECT 1 FROM "ProductVariant" "cv" JOIN "Product" "cp" ON "cp"."id" = "cv"."productId"
                             WHERE "cv"."id" = ${variantId} AND "cp"."categoryId" = ${id})`
    : Prisma.empty;
const within = (column: Prisma.Sql, w: PurchaseWindow) =>
  Prisma.sql`AND ${column} >= ${w.from} AND ${column} < ${w.to}`;

/** Order lines of orders sent in the window. */
function orderedLines(s: PurchaseScope, w: PurchaseWindow) {
  return Prisma.sql`
    FROM "PurchaseOrderItem" "i" JOIN "PurchaseOrder" "o" ON "o"."id" = "i"."purchaseOrderId"
    WHERE "o"."businessId" = ${business()} AND "o"."status" NOT IN ('DRAFT', 'CANCELLED') ${within(Prisma.sql`"o"."orderedAt"`, w)}
    ${inLocations(Prisma.sql`"o"."locationId"`, s.locationIds)} ${forSupplier(Prisma.sql`"o"."supplierId"`, s.supplierId)}
    ${inCategory(Prisma.sql`"i"."variantId"`, s.categoryId)}`;
}

/** Receipt lines of receipts confirmed in the window. */
function receivedLines(s: PurchaseScope, w: PurchaseWindow) {
  return Prisma.sql`
    FROM "GoodsReceiptItem" "i" JOIN "GoodsReceipt" "r" ON "r"."id" = "i"."goodsReceiptId"
    WHERE "r"."businessId" = ${business()} AND "r"."status" = 'CONFIRMED' ${within(Prisma.sql`"r"."confirmedAt"`, w)}
    ${inLocations(Prisma.sql`"r"."locationId"`, s.locationIds)} ${forSupplier(Prisma.sql`"r"."supplierId"`, s.supplierId)}
    ${inCategory(Prisma.sql`"i"."variantId"`, s.categoryId)}`;
}

/** Return lines of returns sent back in the window. */
function returnedLines(s: PurchaseScope, w: PurchaseWindow) {
  return Prisma.sql`
    FROM "PurchaseReturnItem" "i" JOIN "PurchaseReturn" "pr" ON "pr"."id" = "i"."returnId"
    WHERE "pr"."businessId" = ${business()} AND "pr"."status" IN ('SENT', 'SETTLED') ${within(Prisma.sql`"pr"."sentAt"`, w)}
    ${inLocations(Prisma.sql`"pr"."locationId"`, s.locationIds)} ${forSupplier(Prisma.sql`"pr"."supplierId"`, s.supplierId)}
    ${inCategory(Prisma.sql`"i"."variantId"`, s.categoryId)}`;
}

type PeriodUnit = "day" | "week" | "month";

/** The local date a period starts on ("2026-11-02"), as the sales figures have it: the day, Monday of the week, or the 1st. */
const periodOf = (column: Prisma.Sql, unit: PeriodUnit) =>
  Prisma.sql`to_char(date_trunc(${unit}, (${column} AT TIME ZONE 'UTC') AT TIME ZONE ${STORE_TIMEZONE}), 'YYYY-MM-DD')`;

const ACCEPTED_VALUE = Prisma.sql`ROUND("i"."quantityAccepted" * "i"."unitCost")`;
const RETURNED_VALUE = Prisma.sql`ROUND("i"."quantity" * "i"."unitCost")`;

export default class PurchaseReportRepo {
  /** Totals across the purchasing cycle in the window. */
  static async summary(s: PurchaseScope, w: PurchaseWindow) {
    const [[ordered], [received], [returned], [invoiced], [paid]] = await Promise.all([
      prisma.$queryRaw<{ count: bigint; value: bigint | null }[]>`
        SELECT COUNT(DISTINCT "o"."id") AS "count", SUM("i"."lineTotal") AS "value" ${orderedLines(s, w)}`,
      prisma.$queryRaw<{ count: bigint; value: Prisma.Decimal | null }[]>`
        SELECT COUNT(DISTINCT "r"."id") AS "count", SUM(${ACCEPTED_VALUE}) AS "value" ${receivedLines(s, w)}`,
      prisma.$queryRaw<{ count: bigint; value: Prisma.Decimal | null }[]>`
        SELECT COUNT(DISTINCT "pr"."id") AS "count", SUM(${RETURNED_VALUE}) AS "value" ${returnedLines(s, w)}`,
      // Invoices and payments are the supplier's, not a location's or a category's.
      prisma.$queryRaw<{ count: bigint; value: bigint | null }[]>`
        SELECT COUNT(*) AS "count", SUM("total") AS "value" FROM "SupplierInvoice"
        WHERE "businessId" = ${business()} AND "status" <> 'VOID' ${within(Prisma.sql`"invoiceDate"`, w)} ${forSupplier(Prisma.sql`"supplierId"`, s.supplierId)}`,
      prisma.$queryRaw<{ count: bigint; value: bigint | null }[]>`
        SELECT COUNT(*) AS "count", SUM("amount") AS "value" FROM "SupplierPayment"
        WHERE "businessId" = ${business()} AND "voidedAt" IS NULL ${within(Prisma.sql`"paidAt"`, w)} ${forSupplier(Prisma.sql`"supplierId"`, s.supplierId)}`,
    ]);
    const pair = (r: { count: bigint; value: unknown }) => ({ count: num(r.count), value: num(r.value as bigint) });
    return {
      ordered: pair(ordered),
      received: pair(received),
      returned: pair(returned),
      invoiced: pair(invoiced),
      paid: pair(paid),
    };
  }

  /** Each supplier's orders, accepted goods and returns in the window, biggest buyer first. */
  static async bySupplier(s: PurchaseScope, w: PurchaseWindow) {
    const rows = await prisma.$queryRaw<
      {
        supplierId: string;
        supplier: string;
        orders: bigint;
        ordered: bigint | null;
        receipts: bigint;
        received: Prisma.Decimal | null;
        returned: Prisma.Decimal | null;
      }[]
    >`
      SELECT "sp"."id" AS "supplierId", "sp"."name" AS "supplier",
             COALESCE("o"."orders", 0) AS "orders", "o"."ordered",
             COALESCE("r"."receipts", 0) AS "receipts", "r"."received", "x"."returned"
      FROM "Supplier" "sp"
      LEFT JOIN (SELECT "o"."supplierId", COUNT(DISTINCT "o"."id") AS "orders", SUM("i"."lineTotal") AS "ordered"
                 ${orderedLines(s, w)} GROUP BY "o"."supplierId") "o" ON "o"."supplierId" = "sp"."id"
      LEFT JOIN (SELECT "r"."supplierId", COUNT(DISTINCT "r"."id") AS "receipts", SUM(${ACCEPTED_VALUE}) AS "received"
                 ${receivedLines(s, w)} GROUP BY "r"."supplierId") "r" ON "r"."supplierId" = "sp"."id"
      LEFT JOIN (SELECT "pr"."supplierId", SUM(${RETURNED_VALUE}) AS "returned"
                 ${returnedLines(s, w)} GROUP BY "pr"."supplierId") "x" ON "x"."supplierId" = "sp"."id"
      WHERE ("o"."supplierId" IS NOT NULL OR "r"."supplierId" IS NOT NULL OR "x"."supplierId" IS NOT NULL)
      ORDER BY COALESCE("r"."received", 0) DESC, COALESCE("o"."ordered", 0) DESC, "sp"."name"`;
    return rows.map((r) => ({
      supplierId: r.supplierId,
      supplier: r.supplier,
      orders: num(r.orders),
      ordered: num(r.ordered),
      receipts: num(r.receipts),
      received: num(r.received),
      returned: num(r.returned),
    }));
  }

  /** Each item ordered or received in the window: quantities, value and the average unit cost paid. */
  static async byProduct(s: PurchaseScope, w: PurchaseWindow) {
    const rows = await prisma.$queryRaw<
      {
        variantId: string;
        product: string;
        variant: string;
        unit: string;
        precision: number;
        orderedQty: Prisma.Decimal | null;
        orderedValue: bigint | null;
        receivedQty: Prisma.Decimal | null;
        receivedValue: Prisma.Decimal | null;
        costedQty: Prisma.Decimal | null;
      }[]
    >`
      SELECT "v"."id" AS "variantId", "p"."name" AS "product", "v"."name" AS "variant",
             "u"."symbol" AS "unit", "u"."precision" AS "precision",
             "o"."qty" AS "orderedQty", "o"."value" AS "orderedValue",
             "r"."qty" AS "receivedQty", "r"."value" AS "receivedValue", "r"."costedQty"
      FROM "ProductVariant" "v"
      JOIN "Product" "p" ON "p"."id" = "v"."productId"
      JOIN "Unit" "u" ON "u"."id" = "v"."unitId"
      LEFT JOIN (SELECT "i"."variantId", SUM("i"."quantityOrdered") AS "qty", SUM("i"."lineTotal") AS "value"
                 ${orderedLines(s, w)} GROUP BY "i"."variantId") "o" ON "o"."variantId" = "v"."id"
      LEFT JOIN (SELECT "i"."variantId", SUM("i"."quantityAccepted") AS "qty", SUM(${ACCEPTED_VALUE}) AS "value",
                        SUM(CASE WHEN "i"."unitCost" IS NOT NULL THEN "i"."quantityAccepted" END) AS "costedQty"
                 ${receivedLines(s, w)} GROUP BY "i"."variantId") "r" ON "r"."variantId" = "v"."id"
      WHERE ("o"."variantId" IS NOT NULL OR "r"."variantId" IS NOT NULL)
      ORDER BY COALESCE("r"."value", 0) DESC, COALESCE("o"."value", 0) DESC, "p"."name", "v"."sortOrder"`;
    return rows;
  }

  /**
   * What's owed to each supplier as of `today`, by how late: not yet due, then
   * 1–30, 31–60, 61–90 and over 90 days past due. Less credits not applied to
   * an invoice.
   */
  static async balances(s: PurchaseScope, today: Date) {
    const late = Prisma.sql`(${today}::date - "inv"."dueDate"::date)`;
    const owed = Prisma.sql`("inv"."total" - "inv"."amountPaid" - "inv"."amountCredited")`;
    const rows = await prisma.$queryRaw<
      {
        supplierId: string;
        supplier: string;
        invoices: bigint;
        current: bigint;
        d30: bigint;
        d60: bigint;
        d90: bigint;
        over90: bigint;
        credit: bigint | null;
      }[]
    >`
      SELECT "sp"."id" AS "supplierId", "sp"."name" AS "supplier", COUNT(*) AS "invoices",
             SUM(CASE WHEN ${late} <= 0 THEN ${owed} ELSE 0 END) AS "current",
             SUM(CASE WHEN ${late} BETWEEN 1 AND 30 THEN ${owed} ELSE 0 END) AS "d30",
             SUM(CASE WHEN ${late} BETWEEN 31 AND 60 THEN ${owed} ELSE 0 END) AS "d60",
             SUM(CASE WHEN ${late} BETWEEN 61 AND 90 THEN ${owed} ELSE 0 END) AS "d90",
             SUM(CASE WHEN ${late} > 90 THEN ${owed} ELSE 0 END) AS "over90",
             (SELECT SUM("pr"."creditAmount") FROM "PurchaseReturn" "pr"
              WHERE "pr"."supplierId" = "sp"."id" AND "pr"."status" = 'SETTLED' AND "pr"."settlement" = 'CREDIT'
                AND "pr"."invoiceId" IS NULL) AS "credit"
      FROM "SupplierInvoice" "inv" JOIN "Supplier" "sp" ON "sp"."id" = "inv"."supplierId"
      WHERE "inv"."businessId" = ${business()} AND "inv"."status" IN ('UNPAID', 'PARTIALLY_PAID') ${forSupplier(Prisma.sql`"inv"."supplierId"`, s.supplierId)}
      GROUP BY "sp"."id", "sp"."name"
      ORDER BY SUM(${owed}) DESC, "sp"."name"`;
    return rows.map((r) => ({
      supplierId: r.supplierId,
      supplier: r.supplier,
      invoices: num(r.invoices),
      current: num(r.current),
      d1to30: num(r.d30),
      d31to60: num(r.d60),
      d61to90: num(r.d90),
      over90: num(r.over90),
      unappliedCredit: num(r.credit),
    }));
  }

  /** Goods sent back in the window, by supplier and reason. */
  static async returns(s: PurchaseScope, w: PurchaseWindow) {
    const rows = await prisma.$queryRaw<
      {
        supplierId: string;
        supplier: string;
        reason: string;
        returns: bigint;
        lines: bigint;
        fromStock: bigint;
        value: Prisma.Decimal | null;
      }[]
    >`
      SELECT "x"."supplierId", "sp"."name" AS "supplier", "x"."reason", "x"."returns", "x"."lines", "x"."fromStock", "x"."value"
      FROM (
        SELECT "pr"."supplierId", "i"."reason"::text AS "reason",
               COUNT(DISTINCT "pr"."id") AS "returns", COUNT(*) AS "lines",
               COUNT(*) FILTER (WHERE "i"."fromStock") AS "fromStock", SUM(${RETURNED_VALUE}) AS "value"
        ${returnedLines(s, w)}
        GROUP BY "pr"."supplierId", "i"."reason"
      ) "x"
      JOIN "Supplier" "sp" ON "sp"."id" = "x"."supplierId"
      ORDER BY "sp"."name", "x"."lines" DESC`;
    return rows.map((r) => ({
      supplierId: r.supplierId,
      supplier: r.supplier,
      reason: r.reason,
      returns: num(r.returns),
      lines: num(r.lines),
      fromStock: num(r.fromStock),
      value: num(r.value),
    }));
  }

  /** Supplier invoices dated in the window, per local day, week (from Monday) or month. */
  static async invoicedByPeriod(s: PurchaseScope, w: PurchaseWindow, unit: PeriodUnit) {
    const rows = await prisma.$queryRaw<{ period: string; value: bigint; count: bigint }[]>`
      SELECT ${periodOf(Prisma.sql`"invoiceDate"`, unit)} AS "period", SUM("total") AS "value", COUNT(*) AS "count"
      FROM "SupplierInvoice"
      WHERE "businessId" = ${business()} AND "status" <> 'VOID' ${within(Prisma.sql`"invoiceDate"`, w)} ${forSupplier(Prisma.sql`"supplierId"`, s.supplierId)}
      GROUP BY 1`;
    return new Map(rows.map((r) => [r.period, { value: num(r.value), count: num(r.count) }]));
  }

  /** Payments to suppliers made in the window (not voided), per period and method. */
  static async paymentsByPeriod(s: PurchaseScope, w: PurchaseWindow, unit: PeriodUnit) {
    const rows = await prisma.$queryRaw<{ period: string; method: string; amount: bigint; count: bigint }[]>`
      SELECT ${periodOf(Prisma.sql`"paidAt"`, unit)} AS "period", "method"::text AS "method",
             SUM("amount") AS "amount", COUNT(*) AS "count"
      FROM "SupplierPayment"
      WHERE "businessId" = ${business()} AND "voidedAt" IS NULL ${within(Prisma.sql`"paidAt"`, w)} ${forSupplier(Prisma.sql`"supplierId"`, s.supplierId)}
      GROUP BY 1, 2`;
    return rows.map((r) => ({ period: r.period, method: r.method, amount: num(r.amount), count: num(r.count) }));
  }

  /** Accepted goods value and receipts per local day or week (from Monday) in the window: the dashboard's purchasing trend. */
  static async receivedByPeriod(s: PurchaseScope, w: PurchaseWindow, unit: PeriodUnit) {
    const rows = await prisma.$queryRaw<{ period: string; value: Prisma.Decimal | null; count: bigint }[]>`
      SELECT ${periodOf(Prisma.sql`"r"."confirmedAt"`, unit)} AS "period", SUM(${ACCEPTED_VALUE}) AS "value",
             COUNT(DISTINCT "r"."id") AS "count"
      ${receivedLines(s, w)} GROUP BY 1`;
    return new Map(rows.map((r) => [r.period, { value: num(r.value), count: num(r.count) }]));
  }

  /** Ordered and accepted value per calendar month (store time) in the window. */
  static async trend(s: PurchaseScope, w: PurchaseWindow) {
    const month = (column: Prisma.Sql) =>
      Prisma.sql`to_char(date_trunc('month', (${column} AT TIME ZONE 'UTC') AT TIME ZONE ${STORE_TIMEZONE}), 'YYYY-MM')`;
    const [ordered, received] = await Promise.all([
      prisma.$queryRaw<{ month: string; value: bigint | null; count: bigint }[]>`
        SELECT ${month(Prisma.sql`"o"."orderedAt"`)} AS "month", SUM("i"."lineTotal") AS "value", COUNT(DISTINCT "o"."id") AS "count"
        ${orderedLines(s, w)} GROUP BY 1`,
      prisma.$queryRaw<{ month: string; value: Prisma.Decimal | null; count: bigint }[]>`
        SELECT ${month(Prisma.sql`"r"."confirmedAt"`)} AS "month", SUM(${ACCEPTED_VALUE}) AS "value", COUNT(DISTINCT "r"."id") AS "count"
        ${receivedLines(s, w)} GROUP BY 1`,
    ]);
    return {
      ordered: new Map(ordered.map((r) => [r.month, { value: num(r.value), count: num(r.count) }])),
      received: new Map(received.map((r) => [r.month, { value: num(r.value), count: num(r.count) }])),
    };
  }
}
