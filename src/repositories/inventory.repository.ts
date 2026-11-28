import prisma from "../utils/prisma";
import TenantContext from "../utils/tenant-context";
import PaginationUtil, { Page } from "../utils/pagination.util";
import { unitFields } from "./unit.repository";
import { Prisma } from "../generated/prisma/client";

/** `reorder`: low or out of stock, what needs buying. */
export type InventoryFilter = "all" | "low" | "out" | "reorder";
export const INVENTORY_SORTS = ["urgency", "name", "quantity", "value"] as const;
export type InventorySort = (typeof INVENTORY_SORTS)[number];

/** One tracked variant and what's on hand of it at one location. */
export type TrackedItem = {
  id: string;
  name: string;
  sku: string | null;
  cost: number | null;
  lowStockThreshold: Prisma.Decimal | null;
  quantity: Prisma.Decimal;
  unit: { id: string; name: string; symbol: string; precision: number };
  product: { id: string; name: string; category: string | null };
  location: { id: string; name: string } | null;
};

type TrackedRow = {
  id: string;
  name: string;
  sku: string | null;
  cost: number | null;
  lowStockThreshold: string | null;
  quantity: string;
  unitId: string;
  unitName: string;
  unitSymbol: string;
  unitPrecision: number;
  productId: string;
  productName: string;
  category: string | null;
  locationId: string | null;
  locationName: string | null;
};

// On hand at the location asked about; a tracked variant with no level row there has none.
const ON_HAND = Prisma.sql`COALESCE("sl"."quantity", 0)`;
const IS_OUT = Prisma.sql`${ON_HAND} <= 0`;
const IS_LOW = Prisma.sql`("v"."lowStockThreshold" IS NOT NULL AND ${ON_HAND} > 0 AND ${ON_HAND} <= "v"."lowStockThreshold")`;

/** Active, tracked variants of active products, with their stock at one location. */
// The current business's tracked, active variants, with their stock at one of its locations.
const fromTracked = (locationId: string) => Prisma.sql`
  FROM "ProductVariant" "v"
  JOIN "Product" "p" ON "p"."id" = "v"."productId"
  JOIN "Unit" "u" ON "u"."id" = "v"."unitId"
  LEFT JOIN "Category" "c" ON "c"."id" = "p"."categoryId"
  LEFT JOIN "StockLocation" "loc" ON "loc"."id" = ${locationId} AND "loc"."businessId" = "v"."businessId"
  LEFT JOIN "StockLevel" "sl" ON "sl"."variantId" = "v"."id" AND "sl"."locationId" = "loc"."id"
  WHERE "v"."businessId" = ${TenantContext.businessId()} AND "v"."trackStock" = true AND "v"."status" = 'ACTIVE' AND "p"."status" = 'ACTIVE'`;

function conditions({ search, categoryId, filter }: { search?: string; categoryId?: string; filter: InventoryFilter }) {
  const pattern = search && `%${PaginationUtil.escapeLike(search)}%`;
  return Prisma.sql`
    ${categoryId ? Prisma.sql`AND "p"."categoryId" = ${categoryId}` : Prisma.empty}
    ${
      pattern
        ? Prisma.sql`AND ("p"."name" ILIKE ${pattern} OR "v"."name" ILIKE ${pattern} OR "v"."sku" ILIKE ${pattern})`
        : Prisma.empty
    }
    ${
      filter === "low"
        ? Prisma.sql`AND ${IS_LOW}`
        : filter === "out"
          ? Prisma.sql`AND ${IS_OUT}`
          : filter === "reorder"
            ? Prisma.sql`AND (${IS_OUT} OR ${IS_LOW})`
            : Prisma.empty
    }`;
}

/**
 * The ORDER BY for a sort, from a fixed list (never from input). The direction
 * applies to the chosen key; the tie-breakers always run the same way and end
 * on the id, so pages never overlap.
 */
function orderBy(sort: InventorySort, dir: "asc" | "desc") {
  const d = Prisma.raw(dir === "desc" ? "DESC" : "ASC");
  const stockValue = Prisma.sql`CASE WHEN "v"."cost" IS NULL OR ${ON_HAND} <= 0 THEN 0 ELSE ${ON_HAND} * "v"."cost" END`;
  switch (sort) {
    case "name":
      return Prisma.sql`"p"."name" ${d}, "v"."sortOrder", "v"."id"`;
    case "quantity":
      return Prisma.sql`${ON_HAND} ${d}, "p"."name", "v"."sortOrder", "v"."id"`;
    case "value":
      return Prisma.sql`${stockValue} ${d}, "p"."name", "v"."sortOrder", "v"."id"`;
    default:
      // Most urgent first: out of stock, then low, then the rest.
      return Prisma.sql`CASE WHEN ${IS_OUT} THEN 0 WHEN ${IS_LOW} THEN 1 ELSE 2 END ${d}, "p"."name", "v"."sortOrder", "v"."id"`;
  }
}

function toItem(r: TrackedRow): TrackedItem {
  return {
    id: r.id,
    name: r.name,
    sku: r.sku,
    cost: r.cost,
    lowStockThreshold: r.lowStockThreshold === null ? null : new Prisma.Decimal(r.lowStockThreshold),
    quantity: new Prisma.Decimal(r.quantity),
    unit: { id: r.unitId, name: r.unitName, symbol: r.unitSymbol, precision: r.unitPrecision },
    product: { id: r.productId, name: r.productName, category: r.category },
    location: r.locationId ? { id: r.locationId, name: r.locationName! } : null,
  };
}

export default class InventoryRepo {
  /**
   * One page of tracked stock, filtered, ordered and counted in the database.
   * The default order is most urgent first (out of stock, then low, then the
   * rest); see orderBy for the others.
   */
  static async listTracked(
    params: {
      locationId: string;
      search?: string;
      categoryId?: string;
      filter: InventoryFilter;
      sort: InventorySort;
      dir: "asc" | "desc";
    } & Page,
  ): Promise<{ items: TrackedItem[]; total: number }> {
    const where = conditions(params);
    const [rows, [count]] = await Promise.all([
      prisma.$queryRaw<TrackedRow[]>`
        SELECT "v"."id", "v"."name", "v"."sku", "v"."cost",
               "v"."lowStockThreshold"::text AS "lowStockThreshold", ${ON_HAND}::text AS "quantity",
               "u"."id" AS "unitId", "u"."name" AS "unitName", "u"."symbol" AS "unitSymbol", "u"."precision" AS "unitPrecision",
               "p"."id" AS "productId", "p"."name" AS "productName", "c"."name" AS "category",
               "loc"."id" AS "locationId", "loc"."name" AS "locationName"
        ${fromTracked(params.locationId)} ${where}
        ORDER BY ${orderBy(params.sort, params.dir)}
        LIMIT ${params.pageSize} OFFSET ${PaginationUtil.offset(params)}`,
      prisma.$queryRaw<{ total: bigint }[]>`SELECT COUNT(*) AS "total" ${fromTracked(params.locationId)} ${where}`,
    ]);
    return { items: rows.map(toItem), total: Number(count.total) };
  }

  /** The inventory tiles, counted in one query. Stock value is quantity × cost, nothing for stock below zero. */
  static async summary(locationId: string) {
    const [row] = await prisma.$queryRaw<
      { tracked: bigint; low: bigint; out: bigint; value: Prisma.Decimal; units: Prisma.Decimal }[]
    >`
      SELECT COUNT(*) AS "tracked",
             COALESCE(SUM(GREATEST(${ON_HAND}, 0)), 0) AS "units",
             COUNT(*) FILTER (WHERE ${IS_LOW}) AS "low",
             COUNT(*) FILTER (WHERE ${IS_OUT}) AS "out",
             COALESCE(SUM(CASE WHEN "v"."cost" IS NULL OR ${ON_HAND} <= 0 THEN 0
                               ELSE ROUND(${ON_HAND} * "v"."cost") END), 0) AS "value"
      ${fromTracked(locationId)}`;
    return {
      trackedItems: Number(row.tracked),
      lowStock: Number(row.low),
      outOfStock: Number(row.out),
      stockValue: Number(row.value),
      /** Everything on hand added up, whatever its unit (pieces and kilos alike): a rough size, not a count. */
      unitsOnHand: Number(row.units),
    };
  }

  /** Stock value and items in stock per category at one location, most valuable first. */
  static async valueByCategory(locationId: string) {
    const rows = await prisma.$queryRaw<{ category: string | null; items: bigint; value: Prisma.Decimal }[]>`
      SELECT "c"."name" AS "category",
             COUNT(*) FILTER (WHERE ${ON_HAND} > 0) AS "items",
             COALESCE(SUM(CASE WHEN "v"."cost" IS NULL OR ${ON_HAND} <= 0 THEN 0
                               ELSE ROUND(${ON_HAND} * "v"."cost") END), 0) AS "value"
      ${fromTracked(locationId)}
      GROUP BY "c"."name"
      ORDER BY "value" DESC, "c"."name" ASC NULLS LAST`;
    return rows.map((r) => ({ category: r.category, items: Number(r.items), value: Number(r.value) }));
  }

  static async findVariant(id: string) {
    return prisma.productVariant.findUnique({
      where: { id },
      select: {
        id: true,
        name: true,
        trackStock: true,
        status: true,
        unit: { select: unitFields },
        product: { select: { status: true } },
      },
    });
  }

  /** Several variants at once, with what a line-by-line error message needs. */
  static async findVariants(ids: string[]) {
    return prisma.productVariant.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        name: true,
        sku: true,
        cost: true,
        trackStock: true,
        status: true,
        unit: { select: unitFields },
        product: { select: { name: true, status: true } },
      },
    });
  }

  /** One page of a variant's stock history, newest first. */
  static async movements(variantId: string, page: Page) {
    const [items, total] = await prisma.$transaction([
      prisma.stockMovement.findMany({
        where: { variantId },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: PaginationUtil.offset(page),
        take: page.pageSize,
        include: {
          createdBy: { select: { name: true } },
          approvedBy: { select: { name: true } },
          location: { select: { id: true, name: true } },
        },
      }),
      prisma.stockMovement.count({ where: { variantId } }),
    ]);
    return { items, total };
  }
}
