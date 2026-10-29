import prisma from "../utils/prisma";
import { unitFields } from "./unit.repository";
import type { CatalogStatus, Prisma } from "../generated/prisma/client";

type Db = Prisma.TransactionClient | typeof prisma;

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
} satisfies Prisma.ProductInclude;

export type ProductDetail = Prisma.ProductGetPayload<{ include: typeof productDetail }>;

export default class ProductRepo {
  static async findById(id: string, db: Db = prisma): Promise<ProductDetail | null> {
    return db.product.findUnique({ where: { id }, include: productDetail });
  }

  /** Search matches the product name, or any of its variants' SKU or barcode. */
  static async listPaginated({
    page,
    pageSize,
    search,
    categoryId,
    status,
  }: {
    page: number;
    pageSize: number;
    search?: string;
    categoryId?: string;
    status: CatalogStatus;
  }) {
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
        orderBy: { name: "asc" },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      prisma.product.count({ where }),
    ]);

    return { items, total };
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
    return prisma.product.update({ where: { id }, data: { status }, include: productDetail });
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
