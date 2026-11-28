import prisma from "../utils/prisma";
import GoodsReceiptRepo, {
  type ReceiptDetail,
  type ReceiptFilters,
  type ReceiptLine,
} from "../repositories/goods-receipt.repository";
import PurchaseOrderRepo, { type OrderDetail } from "../repositories/purchase-order.repository";
import SupplierRepo from "../repositories/supplier.repository";
import StockRepo from "../repositories/stock.repository";
import LocationService, { type LocationViewer } from "./location.service";
import PurchaseOrderService from "./purchase-order.service";
import CostService from "./cost.service";
import QuantityUtil from "../utils/quantity.util";
import ApiError from "../utils/api-error.util";
import SettingsService from "./settings.service";
import type { Page } from "../utils/pagination.util";
import { grnLabel, itemLabel, lineValue, poLabel, purchasableLines, returnLabel } from "../utils/purchasing.util";
import { Prisma } from "../generated/prisma/client";

const NOT_FOUND = "Goods receipt not found.";
const ZERO = new Prisma.Decimal(0);

export type ReceiptInput = {
  /** Against an order: supplier and location come from it. */
  purchaseOrderId?: string | null;
  /** Without an order: who delivered, and where. */
  supplierId?: string;
  locationId?: string;
  receivedAt?: Date;
  deliveryRef: string | null;
  notes: string | null;
  lines: {
    variantId: string;
    quantityReceived: string;
    quantityDamaged?: string;
    quantityRejected?: string;
    /** Centavos; only counts from someone with COST_VIEW. */
    unitCost?: number | null;
    rejectionReason?: string | null;
  }[];
};

/**
 * Deliveries from suppliers, counted at the door. A draft changes nothing;
 * confirming adds each line's accepted quantity to stock (RECEIPT) in one
 * transaction, averages its unit cost into the item's cost, and fills in the
 * purchase order. Damaged and rejected goods are recorded but never stocked.
 */
export default class GoodsReceiptService {
  static async list(viewer: LocationViewer, params: Omit<ReceiptFilters, "locationIds"> & Page) {
    const accessible = await LocationService.accessibleIds(viewer);
    const { items, total } = await GoodsReceiptRepo.listPaginated({
      ...params,
      locationIds: accessible === "all" ? undefined : accessible,
    });
    return { items: items.map((r) => this.toReceipt(r, viewer)), total, page: params.page, pageSize: params.pageSize };
  }

  static async get(viewer: LocationViewer, id: string) {
    return this.toReceipt(await this.findVisible(viewer, id), viewer);
  }

  static async create(viewer: LocationViewer, input: ReceiptInput) {
    let order: OrderDetail | null = null;
    let supplierId: string;
    let locationId: string;
    if (input.purchaseOrderId) {
      order = await PurchaseOrderService.findVisible(viewer, input.purchaseOrderId);
      this.assertReceivable(order);
      supplierId = order.supplierId;
      locationId = (await LocationService.resolve(viewer, order.locationId, "stock")).id;
    } else {
      if (!input.supplierId) throw new ApiError(400, "Choose who delivered it, or the purchase order it's for.");
      supplierId = (await this.activeSupplier(input.supplierId)).id;
      locationId = (await LocationService.resolveReceiving(viewer, input.locationId)).id;
    }

    const lines = await this.parseLines(viewer, input.lines, order);
    // In a transaction, so the receipt number is only used if the receipt is saved.
    const created = await prisma.$transaction((tx) =>
      GoodsReceiptRepo.create(tx, {
        supplierId,
        purchaseOrderId: order?.id ?? null,
        locationId,
        receivedAt: input.receivedAt,
        deliveryRef: input.deliveryRef,
        notes: input.notes,
        receivedById: viewer.id,
        lines,
      }),
    );
    return this.get(viewer, created.id);
  }

  /** Change a draft's lines, date, reference or notes. Its order, supplier and location stay. */
  static async update(
    viewer: LocationViewer,
    id: string,
    input: Partial<Omit<ReceiptInput, "purchaseOrderId" | "supplierId" | "locationId">>,
  ) {
    const receipt = await this.findVisible(viewer, id);
    if (receipt.status !== "DRAFT") throw new ApiError(409, "Only a draft can be changed.");
    await LocationService.resolve(viewer, receipt.locationId, "stock");
    const order = receipt.purchaseOrderId ? await PurchaseOrderRepo.findById(receipt.purchaseOrderId) : null;
    const lines = input.lines ? await this.parseLines(viewer, input.lines, order) : undefined;
    const saved = await GoodsReceiptRepo.replaceDraft(id, {
      receivedAt: input.receivedAt,
      deliveryRef: input.deliveryRef,
      notes: input.notes,
      lines,
    });
    return this.toReceipt(saved, viewer);
  }

  static async cancel(viewer: LocationViewer, id: string) {
    const receipt = await this.findVisible(viewer, id);
    await LocationService.resolve(viewer, receipt.locationId, "stock");
    await prisma.$transaction(async (tx) => {
      await GoodsReceiptRepo.lock(tx, id);
      const current = (await GoodsReceiptRepo.findById(id, tx))!;
      if (current.status !== "DRAFT")
        throw new ApiError(409, "Only a draft can be cancelled: this one is already in stock.");
      await GoodsReceiptRepo.update(tx, id, { status: "CANCELLED" });
    });
    return this.get(viewer, id);
  }

  /**
   * Puts the accepted goods in stock, all lines or none. Against an order, more
   * than ordered is refused unless the store allows over-receiving (Settings)
   * or an admin allows it this once (`allowOverReceive`).
   */
  static async confirm(viewer: LocationViewer, id: string, { allowOverReceive = false } = {}) {
    const visible = await this.findVisible(viewer, id);
    await LocationService.resolve(viewer, visible.locationId, "stock");
    const storeAllows = (await SettingsService.preferences()).allowOverReceive;

    await prisma.$transaction(
      async (tx) => {
        await GoodsReceiptRepo.lock(tx, id);
        const receipt = (await GoodsReceiptRepo.findById(id, tx))!;
        if (receipt.status !== "DRAFT") throw new ApiError(409, "This receipt was already confirmed.");
        if (receipt.items.length === 0) throw new ApiError(400, "Add at least one item first.");

        let order: OrderDetail | null = null;
        if (receipt.purchaseOrderId) {
          await PurchaseOrderRepo.lock(tx, receipt.purchaseOrderId);
          order = (await PurchaseOrderRepo.findById(receipt.purchaseOrderId, tx))!;
          this.assertReceivable(order);
          const orderLines = new Map(order.items.map((i) => [i.id, i]));
          for (const item of receipt.items) {
            const line = item.purchaseOrderItemId ? orderLines.get(item.purchaseOrderItemId) : undefined;
            if (!line) throw new ApiError(409, `${itemLabel(item.variant)} is no longer on ${poLabel(order.number)}.`);
            const after = line.quantityReceived.plus(item.quantityAccepted);
            if (after.gt(line.quantityOrdered) && !storeAllows && !(allowOverReceive && viewer.isAdmin)) {
              const left = QuantityUtil.format(
                Prisma.Decimal.max(line.quantityOrdered.minus(line.quantityReceived), ZERO),
                line.unitPrecision,
              );
              throw new ApiError(
                409,
                `${itemLabel(item.variant)}: only ${left} ${line.unitSymbol} is still outstanding on ${poLabel(order.number)}. An admin can accept more than was ordered.`,
              );
            }
          }
        }

        const supplierName = receipt.supplier.name;
        const reason = `${grnLabel(receipt.number)} from ${supplierName}${order ? ` (${poLabel(order.number)})` : ""}`;
        // Same lock order as checkout, transfers and counts (variant id), so they can't deadlock.
        for (const item of [...receipt.items].sort((a, b) => a.variantId.localeCompare(b.variantId))) {
          if (item.quantityAccepted.lte(0)) continue;
          const onHand = await StockRepo.lockLevel(tx, item.variantId, receipt.locationId);
          if (item.unitCost !== null)
            await CostService.receive(tx, item.variantId, item.quantityAccepted, item.unitCost);
          const balance = onHand.plus(item.quantityAccepted);
          await StockRepo.setLevel(tx, item.variantId, receipt.locationId, balance);
          await StockRepo.createMovement(tx, {
            variantId: item.variantId,
            locationId: receipt.locationId,
            type: "RECEIPT",
            quantity: item.quantityAccepted,
            balance,
            unitCost: item.unitCost,
            reason,
            createdById: viewer.id,
            goodsReceiptId: id,
          });
        }

        if (order) {
          const updated = order.items.map((line) => {
            const delivered = receipt.items.filter((i) => i.purchaseOrderItemId === line.id);
            const accepted = delivered.reduce((sum, i) => sum.plus(i.quantityAccepted), ZERO);
            const turnedAway = delivered.reduce((sum, i) => sum.plus(i.quantityDamaged).plus(i.quantityRejected), ZERO);
            return {
              ...line,
              quantityReceived: line.quantityReceived.plus(accepted),
              quantityRejected: line.quantityRejected.plus(turnedAway),
              changed: delivered.length > 0,
            };
          });
          for (const line of updated.filter((l) => l.changed)) {
            await PurchaseOrderRepo.updateItem(tx, line.id, {
              quantityReceived: line.quantityReceived,
              quantityRejected: line.quantityRejected,
            });
          }
          await PurchaseOrderRepo.update(tx, order.id, { status: PurchaseOrderService.statusAfterDelivery(updated) });
        }

        await GoodsReceiptRepo.update(tx, id, {
          status: "CONFIRMED",
          confirmedAt: new Date(),
          confirmedById: viewer.id,
        });
      },
      // A big delivery takes longer than the default 5 seconds.
      { timeout: 30_000 },
    );
    return this.get(viewer, id);
  }

  /** A receipt this person may see: one at a location they work at. */
  static async findVisible(viewer: LocationViewer, id: string) {
    const receipt = await GoodsReceiptRepo.findById(id);
    const accessible = await LocationService.accessibleIds(viewer);
    if (!receipt || (accessible !== "all" && !accessible.includes(receipt.locationId)))
      throw new ApiError(404, NOT_FOUND);
    return receipt;
  }

  private static assertReceivable(order: OrderDetail) {
    if (order.status === "DRAFT")
      throw new ApiError(409, `${poLabel(order.number)} hasn't been sent yet. Mark it as ordered first.`);
    if (order.status !== "ORDERED" && order.status !== "PARTIALLY_RECEIVED") {
      throw new ApiError(
        409,
        `${poLabel(order.number)} is ${order.status === "RECEIVED" ? "fully received" : order.status.toLowerCase()}: nothing more is expected.`,
      );
    }
  }

  private static async activeSupplier(id: string) {
    const supplier = await SupplierRepo.findById(id);
    if (!supplier) throw new ApiError(400, "That supplier no longer exists.");
    if (supplier.status === "ARCHIVED") throw new ApiError(400, `${supplier.name} is archived. Restore them first.`);
    return supplier;
  }

  /**
   * Each line: received = accepted + damaged + rejected, with a reason for any
   * turned away. Against an order every item must be on it, and the unit cost
   * comes from its line unless someone with COST_VIEW typed one.
   */
  private static async parseLines(
    viewer: LocationViewer,
    lines: ReceiptInput["lines"],
    order: OrderDetail | null,
  ): Promise<ReceiptLine[]> {
    const variants = await purchasableLines(lines.map((l) => l.variantId));
    const orderLines = new Map(order?.items.map((i) => [i.variantId, i]));
    return lines.map((line, i) => {
      const { variant, label } = variants[i];
      const received = QuantityUtil.parse(line.quantityReceived, variant.unit, `${label} received`);
      if (received.lte(0)) throw new ApiError(400, `${label}: received must be more than zero.`);
      const damaged = line.quantityDamaged
        ? QuantityUtil.parse(line.quantityDamaged, variant.unit, `${label} damaged`)
        : ZERO;
      const rejected = line.quantityRejected
        ? QuantityUtil.parse(line.quantityRejected, variant.unit, `${label} rejected`)
        : ZERO;
      const accepted = received.minus(damaged).minus(rejected);
      if (accepted.lt(0)) throw new ApiError(400, `${label}: damaged and rejected add up to more than was received.`);
      const turnedAway = damaged.plus(rejected).gt(0);
      if (turnedAway && !line.rejectionReason)
        throw new ApiError(400, `${label}: say why some was damaged or rejected.`);

      const orderLine = orderLines.get(variant.id);
      if (order && !orderLine) {
        throw new ApiError(400, `${label}: isn't on ${poLabel(order.number)}. Receive it without a purchase order.`);
      }
      const unitCost =
        viewer.canViewCost && line.unitCost !== undefined && line.unitCost !== null
          ? line.unitCost
          : orderLine?.unitCost ?? null;
      return {
        variantId: variant.id,
        purchaseOrderItemId: orderLine?.id ?? null,
        quantityReceived: received,
        quantityAccepted: accepted,
        quantityDamaged: damaged,
        quantityRejected: rejected,
        unitCost,
        rejectionReason: turnedAway ? line.rejectionReason! : null,
      };
    });
  }

  static toReceipt(r: ReceiptDetail, viewer: { canViewCost: boolean }) {
    const acceptedValue = r.items.reduce(
      (sum, i) => (i.unitCost === null ? sum : sum + lineValue(i.quantityAccepted, i.unitCost)),
      0,
    );
    return {
      id: r.id,
      number: r.number,
      label: grnLabel(r.number),
      status: r.status,
      supplier: r.supplier,
      location: r.location,
      purchaseOrder: r.purchaseOrder
        ? { id: r.purchaseOrder.id, label: poLabel(r.purchaseOrder.number), status: r.purchaseOrder.status }
        : null,
      replacementFor: r.replacementFor
        ? { id: r.replacementFor.id, label: returnLabel(r.replacementFor.number) }
        : null,
      receivedAt: r.receivedAt,
      deliveryRef: r.deliveryRef,
      notes: r.notes,
      receivedBy: r.receivedBy,
      confirmedBy: r.confirmedBy,
      confirmedAt: r.confirmedAt,
      createdAt: r.createdAt,
      ...(viewer.canViewCost && { acceptedValue }),
      items: r.items.map((item) => {
        const { precision, symbol } = item.variant.unit;
        const fmt = (v: Prisma.Decimal) => QuantityUtil.format(v, precision);
        const po = item.purchaseOrderItem;
        return {
          id: item.id,
          variantId: item.variantId,
          purchaseOrderItemId: item.purchaseOrderItemId,
          label: itemLabel(item.variant),
          sku: item.variant.sku,
          unit: symbol,
          unitPrecision: precision,
          quantityReceived: fmt(item.quantityReceived),
          quantityAccepted: fmt(item.quantityAccepted),
          quantityDamaged: fmt(item.quantityDamaged),
          quantityRejected: fmt(item.quantityRejected),
          rejectionReason: item.rejectionReason,
          ...(po && {
            ordered: fmt(po.quantityOrdered),
            outstanding: fmt(Prisma.Decimal.max(po.quantityOrdered.minus(po.quantityReceived), ZERO)),
          }),
          ...(viewer.canViewCost && { unitCost: item.unitCost }),
        };
      }),
    };
  }
}
