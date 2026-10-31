import prisma from "../utils/prisma";
import ProductRepo, { ProductDetail, type ProductSort, type SortDir } from "../repositories/product.repository";
import UnitRepo from "../repositories/unit.repository";
import CategoryRepo from "../repositories/category.repository";
import FileRepo from "../repositories/file.repository";
import StockLocationRepo from "../repositories/stock-location.repository";
import StockRepo from "../repositories/stock.repository";
import QuantityUtil from "../utils/quantity.util";
import StorageUtil from "../utils/storage.util";
import ApiError from "../utils/api-error.util";
import logger from "../utils/logger";
import { STORAGE_OFF } from "./upload.service";
import { Prisma, type CatalogStatus } from "../generated/prisma/client";

const NOT_FOUND = "Product not found.";
const CODE_TAKEN = "That SKU or barcode is already used by another item.";

/** Who is asking. Cost is left out of every response without COST_VIEW. */
export type CatalogViewer = { id: string; canViewCost: boolean };

export type VariantInput = {
  /** Set to update an existing variant; left out to add a new one. */
  id?: string;
  name: string;
  unitId: string;
  sku: string | null;
  barcode: string | null;
  price: number;
  cost: number | null;
  trackStock: boolean;
  /** New variants only: written as an INITIAL stock movement. */
  initialStock?: string | null;
  lowStockThreshold: string | null;
};

export type ProductInput = {
  name: string;
  description: string | null;
  categoryId: string | null;
  /** The photo: a File from the upload endpoint, or null for none. */
  imageFileId: string | null;
  /** The full list. Existing variants left out are archived. */
  variants: VariantInput[];
};

type PreparedVariant = {
  id?: string;
  name: string;
  unitId: string;
  sku: string | null;
  barcode: string | null;
  price: number;
  cost: number | null;
  trackStock: boolean;
  initialStock: Prisma.Decimal | null;
  lowStockThreshold: Prisma.Decimal | null;
};

export default class ProductService {
  static async list(
    viewer: CatalogViewer,
    params: {
      page: number;
      pageSize: number;
      search?: string;
      categoryId?: string;
      status: CatalogStatus;
      sort: ProductSort;
      dir: SortDir;
    },
  ) {
    const { items, total } = await ProductRepo.listPaginated(params);
    return { items: items.map((p) => this.toProduct(p, viewer)), total, page: params.page, pageSize: params.pageSize };
  }

  static async get(viewer: CatalogViewer, id: string) {
    const product = await ProductRepo.findById(id);
    if (!product) throw new ApiError(404, NOT_FOUND);
    return this.toProduct(product, viewer);
  }

  static async create(viewer: CatalogViewer, input: ProductInput) {
    const variants = await this.prepare(input);

    const id = await this.writing(() =>
      prisma.$transaction(async (tx) => {
        const location = await StockLocationRepo.findDefault(tx);
        const product = await ProductRepo.create(tx, this.productFields(input));
        for (const [index, variant] of variants.entries()) {
          await this.addVariant(tx, viewer, product.id, location.id, variant, index);
        }
        return product.id;
      }),
    );

    return this.get(viewer, id);
  }

  static async update(viewer: CatalogViewer, id: string, input: ProductInput) {
    const existing = await ProductRepo.findById(id);
    if (!existing) throw new ApiError(404, NOT_FOUND);
    const variants = await this.prepare(input, existing);

    // A unit change would reinterpret every quantity already recorded.
    const withHistory = await ProductRepo.variantIdsWithMovements(id);
    for (const variant of variants) {
      const before = existing.variants.find((v) => v.id === variant.id);
      if (before && before.unitId !== variant.unitId && withHistory.has(before.id)) {
        throw new ApiError(
          400,
          `${before.name} already has stock history, so its unit can't change. Add a new variant instead.`,
        );
      }
    }

    await this.writing(() =>
      prisma.$transaction(async (tx) => {
        const location = await StockLocationRepo.findDefault(tx);
        await ProductRepo.update(tx, id, this.productFields(input));
        // Variants left out are archived and give up their SKU and barcode.
        await ProductRepo.clearVariantCodes(tx, id);
        await ProductRepo.archiveVariantsExcept(
          tx,
          id,
          variants.flatMap((v) => (v.id ? [v.id] : [])),
        );

        for (const [index, variant] of variants.entries()) {
          if (!variant.id) {
            await this.addVariant(tx, viewer, id, location.id, variant, index);
            continue;
          }
          await ProductRepo.updateVariant(tx, variant.id, {
            ...this.variantFields(variant, index),
            ...(viewer.canViewCost && { cost: variant.cost }),
          });
          if (variant.trackStock) await StockRepo.ensureLevel(tx, variant.id, location.id);
        }
      }),
    );

    // Only once the save is committed: a replaced or removed photo is no longer needed.
    if (existing.imageFile && existing.imageFile.id !== input.imageFileId) await this.deleteImage(existing.imageFile);

    return this.get(viewer, id);
  }

  static async setStatus(viewer: CatalogViewer, id: string, status: CatalogStatus) {
    if (!(await ProductRepo.findById(id))) throw new ApiError(404, NOT_FOUND);
    return this.toProduct(await ProductRepo.setStatus(id, status), viewer);
  }

  /** The Register's quick keys, in order. */
  static async listPinned(viewer: CatalogViewer) {
    return (await ProductRepo.listPinned()).map((p) => this.toProduct(p, viewer));
  }

  /** Sets the quick keys: these products, in this order. Every one must be active. */
  static async setPinned(viewer: CatalogViewer, ids: string[]) {
    const products = await ProductRepo.findStatuses(ids);
    if (products.length !== ids.length) throw new ApiError(400, "One of those products doesn't exist.");
    const archived = products.find((p) => p.status !== "ACTIVE");
    if (archived) throw new ApiError(400, `${archived.name} is archived, so it can't be on the Register.`);

    await prisma.$transaction((tx) => ProductRepo.setPinned(tx, ids));
    return this.listPinned(viewer);
  }

  /**
   * Checks everything that needs the database before writing: the category,
   * the units, that variant ids belong to this product, codes being free, and
   * quantities fitting their unit. Also normalizes codes (SKU is uppercase).
   */
  private static async prepare(input: ProductInput, existing?: ProductDetail): Promise<PreparedVariant[]> {
    if (input.imageFileId && input.imageFileId !== existing?.imageFileId) await this.claimImage(input.imageFileId);

    if (input.categoryId) {
      const category = await CategoryRepo.findById(input.categoryId);
      if (!category) throw new ApiError(400, "That category doesn't exist.");
      if (category.status === "ARCHIVED" && category.id !== existing?.categoryId) {
        throw new ApiError(400, `The ${category.name} category is archived.`);
      }
    }

    const names = new Set<string>();
    for (const variant of input.variants) {
      const key = variant.name.trim().toLowerCase();
      if (names.has(key)) throw new ApiError(400, "Each variant needs its own name.");
      names.add(key);

      if (variant.id && !existing?.variants.some((v) => v.id === variant.id)) {
        throw new ApiError(400, "That variant doesn't belong to this product.");
      }
    }

    const units = await UnitRepo.findManyByIds([...new Set(input.variants.map((v) => v.unitId))]);

    const prepared = input.variants.map((variant): PreparedVariant => {
      const unit = units.find((u) => u.id === variant.unitId);
      if (!unit) throw new ApiError(400, "Choose a unit for each variant.");
      const quantity = (value: string | null | undefined, label: string) =>
        variant.trackStock && value?.trim() ? QuantityUtil.parse(value, unit, `${variant.name}: ${label}`) : null;

      return {
        id: variant.id,
        name: variant.name.trim(),
        unitId: unit.id,
        sku: variant.sku?.trim().toUpperCase() || null,
        barcode: variant.barcode?.trim() || null,
        price: variant.price,
        cost: variant.cost,
        trackStock: variant.trackStock,
        initialStock: variant.id ? null : quantity(variant.initialStock, "opening stock"),
        lowStockThreshold: quantity(variant.lowStockThreshold, "low-stock alert"),
      };
    });

    await this.assertCodesFree(prepared, existing?.id);
    return prepared;
  }

  private static async assertCodesFree(variants: PreparedVariant[], productId?: string) {
    const skus = variants.flatMap((v) => (v.sku ? [v.sku] : []));
    const barcodes = variants.flatMap((v) => (v.barcode ? [v.barcode] : []));

    for (const [label, codes] of [
      ["SKU", skus],
      ["Barcode", barcodes],
    ] as const) {
      const repeated = codes.find((code, index) => codes.indexOf(code) !== index);
      if (repeated) throw new ApiError(409, `${label} ${repeated} is used by more than one variant.`);
    }

    const [conflict] = await ProductRepo.findCodeConflicts({ skus, barcodes }, productId);
    if (conflict) {
      const sku = conflict.sku && skus.includes(conflict.sku) ? conflict.sku : null;
      throw new ApiError(409, sku ? `SKU ${sku} is already used by another item.` : `Barcode ${conflict.barcode} is already used by another item.`);
    }
  }

  /**
   * A newly attached photo must be a product-image File no other product uses
   * (the unique link enforces that too), whose upload has finished. The first
   * time it's used, storage is checked once and the File marked UPLOADED.
   */
  private static async claimImage(fileId: string) {
    if (!StorageUtil.isConfigured()) throw new ApiError(400, STORAGE_OFF);

    const file = await FileRepo.findById(fileId);
    if (!file || file.purpose !== "PRODUCT_IMAGE") throw new ApiError(400, "That photo doesn't exist. Upload it again.");
    // Sharing would let replacing one product's photo delete the other's.
    if (file.product) throw new ApiError(400, "That photo belongs to another product.");

    if (file.status === "PENDING") {
      if (!(await StorageUtil.exists(file.key))) {
        throw new ApiError(400, "The photo didn't finish uploading. Please try again.");
      }
      await FileRepo.markUploaded(file.id);
    }
  }

  /** Removes the object, then its File. Best effort: what fails, the nightly cleanup retries. */
  private static async deleteImage(file: { id: string; key: string }) {
    if (!StorageUtil.isConfigured()) return;
    try {
      await StorageUtil.delete(file.key);
      await FileRepo.delete(file.id);
    } catch (error) {
      logger.error(`[products] could not delete image ${file.key}: ${(error as Error).message}`);
    }
  }

  /** Creates the variant and, when tracked, its stock level and opening-stock movement. */
  private static async addVariant(
    tx: Prisma.TransactionClient,
    viewer: CatalogViewer,
    productId: string,
    locationId: string,
    variant: PreparedVariant,
    index: number,
  ) {
    const cost = viewer.canViewCost ? variant.cost : null;
    const created = await ProductRepo.createVariant(tx, { ...this.variantFields(variant, index), productId, cost });
    if (!variant.trackStock) return;

    const opening = variant.initialStock ?? new Prisma.Decimal(0);
    await StockRepo.createLevel(tx, created.id, locationId, opening);
    if (opening.gt(0)) {
      await StockRepo.createMovement(tx, {
        variantId: created.id,
        locationId,
        type: "INITIAL",
        quantity: opening,
        balance: opening,
        unitCost: cost,
        reason: "Opening stock",
        createdById: viewer.id,
      });
    }
  }

  private static productFields(input: ProductInput) {
    return {
      name: input.name.trim(),
      description: input.description?.trim() || null,
      categoryId: input.categoryId,
      imageFileId: input.imageFileId,
    };
  }

  private static variantFields(variant: PreparedVariant, index: number) {
    return {
      name: variant.name,
      unitId: variant.unitId,
      sku: variant.sku,
      barcode: variant.barcode,
      price: variant.price,
      trackStock: variant.trackStock,
      lowStockThreshold: variant.lowStockThreshold,
      sortOrder: index,
    };
  }

  /** Two saves racing for the same code get past assertCodesFree; the unique index still stops one. */
  private static async writing<T>(write: () => Promise<T>): Promise<T> {
    try {
      return await write();
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        throw new ApiError(409, CODE_TAKEN);
      }
      throw error;
    }
  }

  private static toProduct(product: ProductDetail, viewer: CatalogViewer) {
    return {
      id: product.id,
      name: product.name,
      description: product.description,
      status: product.status,
      // Position among the Register's quick keys; null when it isn't one.
      pinnedOrder: product.pinnedOrder,
      category: product.category,
      // The id is what a PUT sends back to keep the photo; the URL is for showing it.
      imageFileId: product.imageFileId,
      imageUrl: product.imageFile && StorageUtil.publicUrl(product.imageFile.key),
      variants: product.variants.map((variant) => ({
        id: variant.id,
        name: variant.name,
        unit: variant.unit,
        sku: variant.sku,
        barcode: variant.barcode,
        price: variant.price,
        ...(viewer.canViewCost && { cost: variant.cost }),
        trackStock: variant.trackStock,
        status: variant.status,
        // On hand at the store's one location; null when stock isn't tracked.
        stock: variant.trackStock
          ? {
              quantity: QuantityUtil.format(variant.stockLevels[0]?.quantity ?? new Prisma.Decimal(0), variant.unit.precision),
              lowStockThreshold:
                variant.lowStockThreshold === null
                  ? null
                  : QuantityUtil.format(variant.lowStockThreshold, variant.unit.precision),
            }
          : null,
      })),
      createdAt: product.createdAt,
      updatedAt: product.updatedAt,
    };
  }
}
