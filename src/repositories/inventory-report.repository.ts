import prisma from "../utils/prisma";
import { Prisma } from "../generated/prisma/client";
import TenantContext from "../utils/tenant-context";

/**
 * Inventory reports, added up in SQL, for the current business (see
 * TenantContext). Every query is limited to `locationIds`
 * (null: every location) and, where it says so, a time window (`to` exclusive).
 * Money is centavos; stock below zero is never worth anything.
 */
export type ReportScope = { locationIds: string[] | null; categoryId?: string };
export type ReportWindow = { from: Date; to: Date };

const num = (v: bigint | number | Prisma.Decimal | null) => Number(v ?? 0);
const business = () => TenantContext.businessId();

const inLocations = (column: Prisma.Sql, ids: string[] | null) =>
  ids ? Prisma.sql`AND ${column} IN (${Prisma.join(ids)})` : Prisma.empty;

/** Items with what's on hand across the scope's locations. Pair with trackedWhere; joins go between. */
function trackedFrom(scope: ReportScope) {
  return Prisma.sql`
    FROM "ProductVariant" "v"
    JOIN "Product" "p" ON "p"."id" = "v"."productId"
    JOIN "Unit" "u" ON "u"."id" = "v"."unitId"
    LEFT JOIN "Category" "c" ON "c"."id" = "p"."categoryId"
    LEFT JOIN (
      SELECT "sl"."variantId", SUM("sl"."quantity") AS "onHand"
      FROM "StockLevel" "sl"
      WHERE "sl"."businessId" = ${business()} ${inLocations(Prisma.sql`"sl"."locationId"`, scope.locationIds)}
      GROUP BY "sl"."variantId"
    ) "lvl" ON "lvl"."variantId" = "v"."id"`;
}

/** Active, tracked items of active products (in the category, when one is asked for). */
function trackedWhere(scope: ReportScope) {
  return Prisma.sql`
    WHERE "v"."businessId" = ${business()} AND "v"."trackStock" = true AND "v"."status" = 'ACTIVE' AND "p"."status" = 'ACTIVE'
    ${scope.categoryId ? Prisma.sql`AND "p"."categoryId" = ${scope.categoryId}` : Prisma.empty}`;
}

const ON_HAND = Prisma.sql`COALESCE("lvl"."onHand", 0)`;
const ITEM = Prisma.sql`"v"."id" AS "variantId", "p"."name" AS "product", "v"."name" AS "variant", "c"."name" AS "category",
  "u"."symbol" AS "unit", "u"."precision" AS "precision"`;

type ItemRow = { variantId: string; product: string; variant: string; category: string | null; unit: string; precision: number };

/** Units sold (less what came back) per variant in the window, from sales that weren't voided. */
function sold(scope: ReportScope, w: ReportWindow) {
  return Prisma.sql`
    SELECT "i"."variantId",
           SUM("i"."quantity" - "i"."refundedQuantity") AS "units",
           SUM("i"."lineTotal" - "i"."refundedAmount") AS "revenue",
           MAX("s"."createdAt") AS "lastSoldAt"
    FROM "SaleItem" "i"
    JOIN "Sale" "s" ON "s"."id" = "i"."saleId"
    WHERE "s"."businessId" = ${business()} AND "s"."status" <> 'VOIDED' AND "s"."createdAt" >= ${w.from} AND "s"."createdAt" < ${w.to}
    ${inLocations(Prisma.sql`"s"."locationId"`, scope.locationIds)}
    GROUP BY "i"."variantId"`;
}

export default class InventoryReportRepo {
  /** What's on hand of each item and what it's worth, most valuable first. */
  static async valuation(scope: ReportScope) {
    const rows = await prisma.$queryRaw<(ItemRow & { onHand: Prisma.Decimal; cost: number | null; value: Prisma.Decimal })[]>`
      SELECT ${ITEM}, ${ON_HAND} AS "onHand", "v"."cost",
             CASE WHEN "v"."cost" IS NULL OR ${ON_HAND} <= 0 THEN 0 ELSE ROUND(${ON_HAND} * "v"."cost") END AS "value"
      ${trackedFrom(scope)} ${trackedWhere(scope)}
      ORDER BY "value" DESC, "p"."name", "v"."sortOrder"`;
    return rows.map((r) => ({ ...r, value: num(r.value) }));
  }

  /**
   * What each item was worth at the window's start and end: what was on hand
   * then (on hand now, less every movement since) at today's cost, counted the
   * way valuation() counts it. With `to` now or later, the end is valuation().
   */
  static async valuationBetween(scope: ReportScope, w: ReportWindow) {
    const at = (since: Prisma.Sql) => Prisma.sql`(${ON_HAND} - COALESCE(${since}, 0))`;
    const worth = (qty: Prisma.Sql) =>
      Prisma.sql`CASE WHEN "v"."cost" IS NULL OR ${qty} <= 0 THEN 0 ELSE ROUND(${qty} * "v"."cost") END`;
    const rows = await prisma.$queryRaw<
      {
        variantId: string;
        categoryId: string | null;
        category: string | null;
        start: Prisma.Decimal;
        end: Prisma.Decimal;
      }[]
    >`
      SELECT "v"."id" AS "variantId", "c"."id" AS "categoryId", "c"."name" AS "category",
             ${worth(at(Prisma.sql`"mv"."sinceFrom"`))} AS "start", ${worth(at(Prisma.sql`"mv"."sinceTo"`))} AS "end"
      ${trackedFrom(scope)}
      LEFT JOIN (
        SELECT "m"."variantId", SUM("m"."quantity") AS "sinceFrom",
               SUM(CASE WHEN "m"."createdAt" >= ${w.to} THEN "m"."quantity" END) AS "sinceTo"
        FROM "StockMovement" "m"
        WHERE "m"."businessId" = ${business()} AND "m"."createdAt" >= ${w.from} ${inLocations(Prisma.sql`"m"."locationId"`, scope.locationIds)}
        GROUP BY "m"."variantId"
      ) "mv" ON "mv"."variantId" = "v"."id"
      ${trackedWhere(scope)}`;
    return rows.map((r) => ({ ...r, start: num(r.start), end: num(r.end) }));
  }

  /** Items at or below their low-stock line, or out, with how fast they sold over the window. */
  static async stockStatus(scope: ReportScope, w: ReportWindow) {
    return prisma.$queryRaw<(ItemRow & { onHand: Prisma.Decimal; threshold: Prisma.Decimal | null; unitsSold: Prisma.Decimal | null })[]>`
      SELECT ${ITEM}, ${ON_HAND} AS "onHand", "v"."lowStockThreshold" AS "threshold", "sold"."units" AS "unitsSold"
      ${trackedFrom(scope)}
      LEFT JOIN (${sold(scope, w)}) "sold" ON "sold"."variantId" = "v"."id"
      ${trackedWhere(scope)}
      AND (${ON_HAND} <= 0 OR ("v"."lowStockThreshold" IS NOT NULL AND ${ON_HAND} <= "v"."lowStockThreshold"))
      ORDER BY CASE WHEN ${ON_HAND} <= 0 THEN 0 ELSE 1 END, "p"."name", "v"."sortOrder"`;
  }

  /** Every tracked item with what it sold in the window (zero for none): fast and slow movers. */
  static async movers(scope: ReportScope, w: ReportWindow) {
    return prisma.$queryRaw<
      (ItemRow & { onHand: Prisma.Decimal; unitsSold: Prisma.Decimal | null; revenue: bigint | null; lastSoldAt: Date | null })[]
    >`
      SELECT ${ITEM}, ${ON_HAND} AS "onHand", "sold"."units" AS "unitsSold", "sold"."revenue", "last"."lastSoldAt"
      ${trackedFrom(scope)}
      LEFT JOIN (${sold(scope, w)}) "sold" ON "sold"."variantId" = "v"."id"
      LEFT JOIN (
        SELECT "i"."variantId", MAX("s"."createdAt") AS "lastSoldAt"
        FROM "SaleItem" "i" JOIN "Sale" "s" ON "s"."id" = "i"."saleId"
        WHERE "s"."businessId" = ${business()} AND "s"."status" <> 'VOIDED' ${inLocations(Prisma.sql`"s"."locationId"`, scope.locationIds)}
        GROUP BY "i"."variantId"
      ) "last" ON "last"."variantId" = "v"."id"
      ${trackedWhere(scope)}`;
  }

  /** Movements in the window, added up by type: how many, and (at cost) what they were worth. */
  static async movementTotals(scope: ReportScope, w: ReportWindow) {
    const rows = await prisma.$queryRaw<{ type: string; count: bigint; value: Prisma.Decimal | null }[]>`
      SELECT "m"."type", COUNT(*) AS "count",
             SUM(ROUND("m"."quantity" * COALESCE("m"."unitCost", "v"."cost"))) AS "value"
      FROM "StockMovement" "m"
      JOIN "ProductVariant" "v" ON "v"."id" = "m"."variantId"
      JOIN "Product" "p" ON "p"."id" = "v"."productId"
      WHERE "m"."businessId" = ${business()} AND "m"."createdAt" >= ${w.from} AND "m"."createdAt" < ${w.to}
      ${inLocations(Prisma.sql`"m"."locationId"`, scope.locationIds)}
      ${scope.categoryId ? Prisma.sql`AND "p"."categoryId" = ${scope.categoryId}` : Prisma.empty}
      GROUP BY "m"."type"
      ORDER BY COUNT(*) DESC`;
    return rows.map((r) => ({ type: r.type, count: num(r.count), value: r.value === null ? null : num(r.value) }));
  }

  /** Hand corrections (adjustments, counts, waste) in the window, by reason code. */
  static async adjustmentTotals(scope: ReportScope, w: ReportWindow) {
    const rows = await prisma.$queryRaw<{ reasonCode: string | null; count: bigint; lost: Prisma.Decimal | null; gained: Prisma.Decimal | null }[]>`
      SELECT "m"."reasonCode", COUNT(*) AS "count",
             SUM(CASE WHEN "m"."quantity" < 0 THEN ROUND("m"."quantity" * "v"."cost") END) AS "lost",
             SUM(CASE WHEN "m"."quantity" > 0 THEN ROUND("m"."quantity" * "v"."cost") END) AS "gained"
      FROM "StockMovement" "m"
      JOIN "ProductVariant" "v" ON "v"."id" = "m"."variantId"
      JOIN "Product" "p" ON "p"."id" = "v"."productId"
      WHERE "m"."businessId" = ${business()} AND "m"."type" IN ('ADJUSTMENT', 'COUNT', 'WASTE')
        AND "m"."createdAt" >= ${w.from} AND "m"."createdAt" < ${w.to}
      ${inLocations(Prisma.sql`"m"."locationId"`, scope.locationIds)}
      ${scope.categoryId ? Prisma.sql`AND "p"."categoryId" = ${scope.categoryId}` : Prisma.empty}
      GROUP BY "m"."reasonCode"
      ORDER BY COUNT(*) DESC`;
    return rows.map((r) => ({
      reasonCode: r.reasonCode,
      count: num(r.count),
      lost: num(r.lost),
      gained: num(r.gained),
    }));
  }
}
