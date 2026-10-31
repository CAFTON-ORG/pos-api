import prisma from "../utils/prisma";
import InventoryRepo, { InventoryFilter, InventorySort, TrackedItem } from "../repositories/inventory.repository";
import type { Page } from "../utils/pagination.util";
import ProductRepo from "../repositories/product.repository";
import StockLocationRepo from "../repositories/stock-location.repository";
import StockRepo from "../repositories/stock.repository";
import QuantityUtil from "../utils/quantity.util";
import ApiError from "../utils/api-error.util";
import SettingsService from "./settings.service";
import { Prisma, type StockMovementType } from "../generated/prisma/client";
import type { CatalogViewer } from "./product.service";

const ZERO = new Prisma.Decimal(0);

export type InventoryViewer = CatalogViewer & { isAdmin: boolean };
export type { InventoryFilter };

export type RestockInput = { quantity: string; unitCost: number | null; reason: string | null };

/** A delivery: many restocks saved together. `reference` is e.g. the DR or invoice no. */
export type ReceiptInput = {
  reference: string | null;
  note: string | null;
  lines: { variantId: string; quantity: string; unitCost: number | null }[];
};

/** A physical count of many items, saved together. */
export type CountInput = { reason: string; lines: { variantId: string; countedQty: string }[] };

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

  /** One page of tracked stock, most urgent first unless sorted otherwise (see InventoryRepo.listTracked). */
  static async list(
    viewer: InventoryViewer,
    params: {
      page: number;
      pageSize: number;
      search?: string;
      categoryId?: string;
      filter: InventoryFilter;
      sort: InventorySort;
      dir: "asc" | "desc";
    },
  ) {
    // Ordering by stock value would hint at costs, so without COST_VIEW it's the default order (direction too).
    const hideCost = params.sort === "value" && !viewer.canViewCost;
    const { items, total } = await InventoryRepo.listTracked(
      hideCost ? { ...params, sort: "urgency", dir: "asc" } : params,
    );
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

    // How the store sells, read once for this change.
    const { allowNegativeStock } = await SettingsService.setup();

    return this.record(viewer, variant, async (_tx, onHand) => {
      const delta = input.type === "COUNT" ? entered.minus(onHand) : input.type === "WASTE" ? entered.neg() : entered;
      if (delta.isZero()) {
        throw new ApiError(
          400,
          input.type === "COUNT" ? "That count matches what's on hand. Nothing to record." : "Quantity can't be zero.",
        );
      }

      const approvedById = this.assertCanGoTo(viewer, onHand.plus(delta), onHand, unit, input.override, allowNegativeStock);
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
    allowNegativeStock: boolean,
  ): string | null {
    if (balance.gte(0) || allowNegativeStock) return null;
    if (override && viewer.isAdmin) return viewer.id;
    const left = QuantityUtil.format(Prisma.Decimal.max(onHand, ZERO), unit.precision);
    throw new ApiError(409, `Only ${left} ${unit.symbol} left.`);
  }

  /**
   * Receives a delivery: one RESTOCK per line, all in one transaction. With
   * COST_VIEW each line's unit cost becomes the item's cost, as a single
   * restock does. Any bad line fails the whole delivery, naming the line.
   */
  static async receive(viewer: InventoryViewer, input: ReceiptInput) {
    const variants = await this.stockableLines(input.lines.map((l) => l.variantId));
    const reason = [input.reference && `Delivery ${input.reference}`, input.note].filter(Boolean).join(" · ") || "Delivery";

    const lines = input.lines.map((line, i) => {
      const { variant, label } = variants[i];
      const quantity = QuantityUtil.parse(line.quantity, variant.unit, label);
      if (quantity.lte(0)) throw new ApiError(400, `${label}: quantity must be more than zero.`);
      return { variant, quantity, unitCost: viewer.canViewCost ? line.unitCost : null };
    });

    const results = await this.recordMany(
      viewer,
      lines.map(({ variant, quantity, unitCost }) => ({
        variant,
        decide: async (tx: Prisma.TransactionClient) => {
          if (unitCost !== null) await ProductRepo.setVariantCost(tx, variant.id, unitCost);
          return { type: "RESTOCK" as const, delta: quantity, unitCost, reason };
        },
      })),
    );

    return {
      lines: results.map((r) => ({
        variantId: r.variantId,
        quantity: QuantityUtil.format(r.after.minus(r.before), r.precision),
        balance: QuantityUtil.format(r.after, r.precision),
      })),
    };
  }

  /**
   * Records a stock count: for each line the difference is what was counted
   * minus what's on hand *when this is saved* (sales during the count are not
   * lost), and only real differences become COUNT movements.
   */
  static async count(viewer: InventoryViewer, input: CountInput) {
    const variants = await this.stockableLines(input.lines.map((l) => l.variantId));
    const lines = input.lines.map((line, i) => {
      const { variant, label } = variants[i];
      return { variant, counted: QuantityUtil.parse(line.countedQty, variant.unit, label) };
    });

    const results = await this.recordMany(
      viewer,
      lines.map(({ variant, counted }) => ({
        variant,
        decide: async (_tx: Prisma.TransactionClient, onHand: Prisma.Decimal) => {
          const delta = counted.minus(onHand);
          return delta.isZero() ? null : { type: "COUNT" as const, delta, unitCost: null, reason: input.reason };
        },
      })),
    );

    return {
      adjusted: results.filter((r) => !r.after.eq(r.before)).length,
      lines: results.map((r) => ({
        variantId: r.variantId,
        before: QuantityUtil.format(r.before, r.precision),
        counted: QuantityUtil.format(r.after, r.precision),
        difference: QuantityUtil.format(r.after.minus(r.before), r.precision),
      })),
    };
  }

  /**
   * Validates the variants of a multi-line change, in order: each must exist,
   * be listed once, track stock and be active. Errors name the line.
   */
  private static async stockableLines(ids: string[]) {
    const found = new Map((await InventoryRepo.findVariants([...new Set(ids)])).map((v) => [v.id, v]));
    const seen = new Set<string>();
    return ids.map((id, i) => {
      const variant = found.get(id);
      if (!variant) throw new ApiError(400, `Line ${i + 1}: that item no longer exists.`);
      const label = `Line ${i + 1} (${variant.name === "Regular" ? variant.product.name : `${variant.product.name} ${variant.name}`})`;
      if (seen.has(id)) throw new ApiError(400, `${label}: listed more than once.`);
      seen.add(id);
      if (!variant.trackStock) throw new ApiError(400, `${label}: stock isn't tracked for this item.`);
      if (variant.status !== "ACTIVE" || variant.product.status !== "ACTIVE") {
        throw new ApiError(400, `${label}: this item is archived.`);
      }
      return { variant, label };
    });
  }

  /**
   * Many stock changes in one transaction. Rows are locked in variant-id order
   * — the same order checkout uses — so a delivery or count and a sale can't
   * deadlock. `decide` sees what's on hand once locked; returning null records
   * nothing for that line. Results come back in the order given.
   */
  private static async recordMany(
    viewer: InventoryViewer,
    items: {
      variant: { id: string; unit: Unit };
      decide: (tx: Prisma.TransactionClient, onHand: Prisma.Decimal) => Promise<Change | null>;
    }[],
  ) {
    const results = await prisma.$transaction(
      async (tx) => {
        const location = await StockLocationRepo.findDefault(tx);
        const byId = new Map<string, { before: Prisma.Decimal; after: Prisma.Decimal }>();

        for (const item of [...items].sort((a, b) => a.variant.id.localeCompare(b.variant.id))) {
          const onHand = await StockRepo.lockLevel(tx, item.variant.id, location.id);
          const change = await item.decide(tx, onHand);
          if (!change) {
            byId.set(item.variant.id, { before: onHand, after: onHand });
            continue;
          }
          const balance = onHand.plus(change.delta);
          await StockRepo.setLevel(tx, item.variant.id, location.id, balance);
          await StockRepo.createMovement(tx, {
            variantId: item.variant.id,
            locationId: location.id,
            type: change.type,
            quantity: change.delta,
            balance,
            unitCost: change.unitCost,
            reason: change.reason,
            createdById: viewer.id,
          });
          byId.set(item.variant.id, { before: onHand, after: balance });
        }
        return byId;
      },
      // A few hundred lines take longer than the default 5 seconds.
      { timeout: 30_000 },
    );

    return items.map((item) => ({
      variantId: item.variant.id,
      precision: item.variant.unit.precision,
      ...results.get(item.variant.id)!,
    }));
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
