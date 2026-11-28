import prisma from "../utils/prisma";
import TenantContext from "../utils/tenant-context";
import PaginationUtil from "../utils/pagination.util";
import { unitFields } from "./unit.repository";
import { Prisma, type CatalogStatus } from "../generated/prisma/client";

type Db = Prisma.TransactionClient | typeof prisma;

export const PRODUCT_SORTS = ["name", "price", "updated"] as const;
export type ProductSort = (typeof PRODUCT_SORTS)[number];
export type SortDir = "asc" | "desc";

// Everything a product response shows. Stock is read at the default location
// only — the store has one (see StockLocation).
export const productDetail = {
  category: { select: { id: true, name: true } },
  imageFile: { select: { id: true, key: true } },
  variants: {
    orderBy: { sortOrder: "asc" },
    include: {
      unit: { select: unitFields },
      stockLevels: { where: { location: { isDefault: true } }, select: { quantity: true } },
    },
  },
  // What the register asks for when the product is added: the groups in order, with the choices still offered.
  modifierGroups: {
    orderBy: { sortOrder: "asc" },
    include: {
      group: {
        include: {
          modifiers: { where: { status: "ACTIVE" }, orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }] },
        },
      },
    },
  },
} satisfies Prisma.ProductInclude;

export type ProductDetail = Prisma.ProductGetPayload<{ include: typeof productDetail }>;

export default class ProductRepo {
  static async findById(id: string, db: Db = prisma): Promise<ProductDetail | null> {
    return db.product.findUnique({ where: { id }, include: productDetail });
  }

  /**
   * One page of products. Search matches the product name, or any of its
   * variants' SKU or barcode. Every sort ends on the id, so pages never
   * overlap. Price is a product's lowest active-variant price (none last).
   */
  static async listPaginated({
    page,
    pageSize,
    search,
    categoryId,
    status,
    sort,
    dir,
  }: {
    page: number;
    pageSize: number;
    search?: string;
    categoryId?: string;
    status: CatalogStatus;
    sort: ProductSort;
    dir: SortDir;
  }) {
    if (sort === "price") return this.listByPrice({ page, pageSize, search, categoryId, status, dir });

    const where: Prisma.ProductWhereInput = {
      status,
      categoryId,
      ...(search && {
        OR: [
          { name: { contains: search, mode: "insensitive" } },
          {
            variants: {
              some: {
                OR: [
                  { sku: { contains: search, mode: "insensitive" } },
                  { barcode: { contains: search, mode: "insensitive" } },
                ],
              },
            },
          },
        ],
      }),
    };

    const [items, total] = await prisma.$transaction([
      prisma.product.findMany({
        where,
        include: productDetail,
        orderBy: sort === "updated" ? [{ updatedAt: dir }, { id: "asc" }] : [{ name: dir }, { id: "asc" }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      prisma.product.count({ where }),
    ]);

    return { items, total };
  }

  /** Sorting by an aggregate (lowest price) needs SQL: page the ids there, then load those products in that order. */
  private static async listByPrice({
    page,
    pageSize,
    search,
    categoryId,
    status,
    dir,
  }: {
    page: number;
    pageSize: number;
    search?: string;
    categoryId?: string;
    status: CatalogStatus;
    dir: SortDir;
  }) {
    const pattern = search && `%${PaginationUtil.escapeLike(search)}%`;
    const where = Prisma.sql`
      WHERE "p"."businessId" = ${TenantContext.businessId()} AND "p"."status" = ${status}::"CatalogStatus"
      ${categoryId ? Prisma.sql`AND "p"."categoryId" = ${categoryId}` : Prisma.empty}
      ${
        pattern
          ? Prisma.sql`AND ("p"."name" ILIKE ${pattern} OR EXISTS (
              SELECT 1 FROM "ProductVariant" "sv" WHERE "sv"."productId" = "p"."id"
                AND ("sv"."sku" ILIKE ${pattern} OR "sv"."barcode" ILIKE ${pattern})))`
          : Prisma.empty
      }`;
    const minPrice = Prisma.sql`(SELECT MIN("v"."price") FROM "ProductVariant" "v" WHERE "v"."productId" = "p"."id" AND "v"."status" = 'ACTIVE')`;

    const [rows, [count]] = await Promise.all([
      prisma.$queryRaw<{ id: string }[]>`
        SELECT "p"."id" FROM "Product" "p" ${where}
        ORDER BY ${minPrice} ${Prisma.raw(dir === "desc" ? "DESC" : "ASC")} NULLS LAST, "p"."name", "p"."id"
        LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
      prisma.$queryRaw<{ total: bigint }[]>`SELECT COUNT(*) AS "total" FROM "Product" "p" ${where}`,
    ]);

    const ids = rows.map((r) => r.id);
    const products = await prisma.product.findMany({ where: { id: { in: ids } }, include: productDetail });
    const byId = new Map(products.map((p) => [p.id, p]));
    return { items: ids.map((id) => byId.get(id)!).filter(Boolean), total: Number(count.total) };
  }

  /** Variants of other products already using any of these codes. */
  static async findCodeConflicts(codes: { skus: string[]; barcodes: string[] }, exceptProductId?: string) {
    if (codes.skus.length === 0 && codes.barcodes.length === 0) return [];
    return prisma.productVariant.findMany({
      where: {
        OR: [{ sku: { in: codes.skus } }, { barcode: { in: codes.barcodes } }],
        ...(exceptProductId && { productId: { not: exceptProductId } }),
      },
      select: { sku: true, barcode: true },
    });
  }

  /** Ids of this product's variants that already have stock history. */
  static async variantIdsWithMovements(productId: string) {
    const rows = await prisma.stockMovement.findMany({
      where: { variant: { productId } },
      distinct: ["variantId"],
      select: { variantId: true },
    });
    return new Set(rows.map((r) => r.variantId));
  }

  static async setStatus(id: string, status: CatalogStatus) {
    // An archived product can't be sold, so it can't stay a quick key.
    const data = status === "ARCHIVED" ? { status, pinnedOrder: null } : { status };
    return prisma.product.update({ where: { id }, data, include: productDetail });
  }

  static async findStatuses(ids: string[]) {
    return prisma.product.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, status: true } });
  }

  /** The Register's quick keys, in order. Only active products are ever pinned (see setPinned). */
  static async listPinned(): Promise<ProductDetail[]> {
    return prisma.product.findMany({
      where: { pinnedOrder: { not: null }, status: "ACTIVE" },
      include: productDetail,
      orderBy: [{ pinnedOrder: "asc" }, { name: "asc" }],
    });
  }

  /** Replaces the quick keys with these products, in this order. */
  static async setPinned(db: Db, ids: string[]) {
    await db.product.updateMany({ where: { pinnedOrder: { not: null } }, data: { pinnedOrder: null } });
    for (const [index, id] of ids.entries()) {
      await db.product.update({ where: { id }, data: { pinnedOrder: index } });
    }
  }

  static async create(db: Db, data: ProductFields) {
    return db.product.create({ data });
  }

  static async update(db: Db, id: string, data: ProductFields) {
    return db.product.update({ where: { id }, data });
  }

  static async createVariant(db: Db, data: VariantFields & { productId: string; cost: number | null }) {
    return db.productVariant.create({ data });
  }

  static async updateVariant(db: Db, id: string, data: VariantFields & { cost?: number | null }) {
    return db.productVariant.update({ where: { id }, data: { ...data, status: "ACTIVE" } });
  }

  static async setVariantCost(db: Db, id: string, cost: number) {
    await db.productVariant.update({ where: { id }, data: { cost } });
  }

  /** Frees this product's SKUs and barcodes so its variants can swap them in one save. */
  static async clearVariantCodes(db: Db, productId: string) {
    await db.productVariant.updateMany({ where: { productId }, data: { sku: null, barcode: null } });
  }

  /** Archives, never deletes: stock history and sales point at variants. */
  static async archiveVariantsExcept(db: Db, productId: string, keepIds: string[]) {
    await db.productVariant.updateMany({
      where: { productId, id: { notIn: keepIds } },
      data: { status: "ARCHIVED" },
    });
  }
}

type ProductFields = {
  name: string;
  description: string | null;
  categoryId: string | null;
  imageFileId: string | null;
};

type VariantFields = {
  name: string;
  unitId: string;
  sku: string | null;
  barcode: string | null;
  price: number;
  trackStock: boolean;
  lowStockThreshold: Prisma.Decimal | null;
  sortOrder: number;
};
