import prisma from "../utils/prisma";
import InventoryRepo, { InventoryFilter, TrackedItem } from "../repositories/inventory.repository";
import type { Page } from "../utils/pagination.util";
import ProductRepo from "../repositories/product.repository";
import StockLocationRepo from "../repositories/stock-location.repository";
import StockRepo from "../repositories/stock.repository";
import QuantityUtil from "../utils/quantity.util";
import ApiError from "../utils/api-error.util";
import { ALLOW_NEGATIVE_STOCK } from "../config";
import { Prisma, type StockMovementType } from "../generated/prisma/client";
import type { CatalogViewer } from "./product.service";

const ZERO = new Prisma.Decimal(0);

export type InventoryViewer = CatalogViewer & { isAdmin: boolean };
export type { InventoryFilter };

export type RestockInput = { quantity: string; unitCost: number | null; reason: string | null };

/** `override`: an admin letting this one change take stock below zero. */
export type AdjustmentInput =
  | { type: "ADJUSTMENT" | "WASTE"; quantity: string; reason: string; override: boolean }
  | { type: "COUNT"; countedQty: string; reason: string; override: boolean };

type Unit = { name: string; symbol: string; precision: number };

/** What one locked stock change will record, worked out from what's on hand. */
type Change = {
  type: StockMovementType;
  delta: Prisma.Decimal;
  unitCost: number | null;
  reason: string | null;
  approvedById?: string | null;
};

export default class InventoryService {
  static async summary(viewer: InventoryViewer) {
    const { stockValue, ...counts } = await InventoryRepo.summary();
    return { ...counts, ...(viewer.canViewCost && { stockValue }) };
  }

  /** One page of tracked stock, most urgent first (see InventoryRepo.listTracked). */
  static async list(
    viewer: InventoryViewer,
    params: { page: number; pageSize: number; search?: string; categoryId?: string; filter: InventoryFilter },
  ) {
    const { items, total } = await InventoryRepo.listTracked(params);
    return { items: items.map((item) => this.toRow(item, viewer)), total, page: params.page, pageSize: params.pageSize };
  }

  /** One page of a variant's movements, newest first. */
  static async movements(viewer: InventoryViewer, variantId: string, page: Page) {
    const variant = await InventoryRepo.findVariant(variantId);
    if (!variant) throw new ApiError(404, "Item not found.");
    const { precision } = variant.unit;

    const { items, total } = await InventoryRepo.movements(variantId, page);
    return {
      items: items.map((m) => ({
        id: m.id,
        type: m.type,
        quantity: QuantityUtil.format(m.quantity, precision),
        balance: QuantityUtil.format(m.balance, precision),
        unitCost: viewer.canViewCost ? m.unitCost : null,
        reason: m.reason,
        createdBy: m.createdBy.name,
        approvedBy: m.approvedBy?.name ?? null,
        createdAt: m.createdAt,
      })),
      total,
      ...page,
    };
  }

  static async restock(viewer: InventoryViewer, variantId: string, input: RestockInput) {
    const variant = await this.stockableVariant(variantId);
    const quantity = QuantityUtil.parse(input.quantity, variant.unit, "Quantity");
    if (quantity.lte(0)) throw new ApiError(400, "Quantity must be more than zero.");
    const unitCost = viewer.canViewCost ? input.unitCost : null;

    return this.record(viewer, variant, async (tx) => {
      // The latest purchase cost becomes the item's cost; the ledger keeps the history.
      if (unitCost !== null) await ProductRepo.setVariantCost(tx, variant.id, unitCost);
      return { type: "RESTOCK", delta: quantity, unitCost, reason: input.reason };
    });
  }

  static async adjust(viewer: InventoryViewer, variantId: string, input: AdjustmentInput) {
    const variant = await this.stockableVariant(variantId);
    const { unit } = variant;

    let entered: Prisma.Decimal;
    if (input.type === "COUNT") {
      entered = QuantityUtil.parse(input.countedQty, unit, "Counted quantity");
    } else if (input.type === "WASTE") {
      entered = QuantityUtil.parse(input.quantity, unit, "Quantity");
      if (entered.lte(0)) throw new ApiError(400, "Quantity must be more than zero.");
    } else {
      entered = QuantityUtil.parse(input.quantity, unit, "Quantity", { allowNegative: true });
    }

    return this.record(viewer, variant, async (_tx, onHand) => {
      const delta = input.type === "COUNT" ? entered.minus(onHand) : input.type === "WASTE" ? entered.neg() : entered;
      if (delta.isZero()) {
        throw new ApiError(
          400,
          input.type === "COUNT" ? "That count matches what's on hand. Nothing to record." : "Quantity can't be zero.",
        );
      }

      const approvedById = this.assertCanGoTo(viewer, onHand.plus(delta), onHand, unit, input.override);
      return { type: input.type, delta, unitCost: null, reason: input.reason, approvedById };
    });
  }

  /**
   * Locks the stock row, works out the change from what's on hand, then writes
   * the movement and the new level — all in one transaction, so concurrent
   * changes to the same item queue up instead of overwriting each other.
   */
  private static async record(
    viewer: InventoryViewer,
    variant: { id: string; unit: Unit },
    decide: (tx: Prisma.TransactionClient, onHand: Prisma.Decimal) => Promise<Change>,
  ) {
    const movement = await prisma.$transaction(async (tx) => {
      const location = await StockLocationRepo.findDefault(tx);
      const onHand = await StockRepo.lockLevel(tx, variant.id, location.id);
      const change = await decide(tx, onHand);
      const balance = onHand.plus(change.delta);

      await StockRepo.setLevel(tx, variant.id, location.id, balance);
      return StockRepo.createMovement(tx, {
        variantId: variant.id,
        locationId: location.id,
        type: change.type,
        quantity: change.delta,
        balance,
        unitCost: change.unitCost,
        reason: change.reason,
        createdById: viewer.id,
        approvedById: change.approvedById ?? null,
      });
    });

    const { precision } = variant.unit;
    return {
      id: movement.id,
      type: movement.type,
      quantity: QuantityUtil.format(movement.quantity, precision),
      balance: QuantityUtil.format(movement.balance, precision),
      createdAt: movement.createdAt,
    };
  }

  /**
   * Stock can't go below zero unless the store allows it, or an admin
   * explicitly overrides this one change — then they're recorded as approver.
   */
  private static assertCanGoTo(
    viewer: InventoryViewer,
    balance: Prisma.Decimal,
    onHand: Prisma.Decimal,
    unit: Unit,
    override: boolean,
  ): string | null {
    if (balance.gte(0) || ALLOW_NEGATIVE_STOCK) return null;
    if (override && viewer.isAdmin) return viewer.id;
    const left = QuantityUtil.format(Prisma.Decimal.max(onHand, ZERO), unit.precision);
    throw new ApiError(409, `Only ${left} ${unit.symbol} left.`);
  }

  private static async stockableVariant(id: string) {
    const variant = await InventoryRepo.findVariant(id);
    if (!variant) throw new ApiError(404, "Item not found.");
    if (!variant.trackStock) throw new ApiError(400, "Stock isn't tracked for this item.");
    if (variant.status !== "ACTIVE" || variant.product.status !== "ACTIVE") {
      throw new ApiError(400, "This item is archived. Restore it first.");
    }
    return variant;
  }

  private static toRow(item: TrackedItem, viewer: InventoryViewer) {
    const { quantity } = item;
    const threshold = item.lowStockThreshold;
    const { precision } = item.unit;

    return {
      product: item.product,
      variant: { id: item.id, name: item.name, sku: item.sku, unit: item.unit },
      location: item.location,
      quantity: QuantityUtil.format(quantity, precision),
      lowStockThreshold: threshold === null ? null : QuantityUtil.format(threshold, precision),
      isLow: threshold !== null && quantity.gt(0) && quantity.lte(threshold),
      isOut: quantity.lte(0),
      ...(viewer.canViewCost && {
        cost: item.cost,
        // quantity × cost, in centavos, rounded half-up; nothing for negative stock.
        stockValue:
          item.cost === null
            ? null
            : Prisma.Decimal.max(quantity, ZERO).times(item.cost).toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP).toNumber(),
      }),
    };
  }
}
