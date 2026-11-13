import prisma from "../utils/prisma";
import PurchaseOrderRepo, {
  type OrderDetail,
  type OrderFilters,
  type OrderLine,
} from "../repositories/purchase-order.repository";
import SupplierRepo from "../repositories/supplier.repository";
import LocationService, { type LocationViewer } from "./location.service";
import QuantityUtil from "../utils/quantity.util";
import ApiError from "../utils/api-error.util";
import type { Page } from "../utils/pagination.util";
import {
  grnLabel,
  lineValue,
  poLabel,
  positiveQuantity,
  purchasableLines,
  returnLabel,
} from "../utils/purchasing.util";
import { Prisma, type PurchaseOrderStatus } from "../generated/prisma/client";

const NOT_FOUND = "Purchase order not found.";
const ZERO = new Prisma.Decimal(0);

export type OrderInput = {
  supplierId: string;
  locationId?: string;
  orderDate?: Date;
  expectedDate: Date | null;
  notes: string | null;
  /** `unitCost` (centavos) only counts from someone with COST_VIEW; otherwise the item's cost is used. */
  lines: { variantId: string; quantity: string; unitCost?: number | null }[];
};

/**
 * What the store ordered from a supplier. A draft can be changed freely and
 * expects nothing; "Mark as ordered" sends it. Goods receipts confirmed against
 * it fill in what arrived and move it to partially received / received. "Close
 * short" ends it with a backorder that's no longer expected. Orders are seen by
 * people who work where they're delivered; money needs COST_VIEW.
 */
export default class PurchaseOrderService {
  static async list(viewer: LocationViewer, params: Omit<OrderFilters, "locationIds"> & Page) {
    const accessible = await LocationService.accessibleIds(viewer);
    const { items, total } = await PurchaseOrderRepo.listPaginated({
      ...params,
      locationIds: accessible === "all" ? undefined : accessible,
    });
    return { items: items.map((o) => this.toOrder(o, viewer)), total, page: params.page, pageSize: params.pageSize };
  }

  static async get(viewer: LocationViewer, id: string) {
    const order = await this.findVisible(viewer, id);
    const links = await PurchaseOrderRepo.links(id);
    return {
      ...this.toOrder(order, viewer),
      invoices: viewer.canViewCost
        ? links.invoices.map((i) => ({ id: i.id, invoiceNo: i.invoiceNo, status: i.status, total: i.total }))
        : [],
      returns: links.returns.map((r) => ({ id: r.id, label: returnLabel(r.number), status: r.status })),
    };
  }

  static async create(viewer: LocationViewer, input: OrderInput) {
    const supplier = await this.activeSupplier(input.supplierId);
    const location = await LocationService.resolveReceiving(viewer, input.locationId);
    const lines = await this.parseLines(viewer, input.lines);
    const created = await PurchaseOrderRepo.create({
      supplierId: supplier.id,
      locationId: location.id,
      orderDate: input.orderDate,
      expectedDate: input.expectedDate,
      notes: input.notes,
      createdById: viewer.id,
      lines,
    });
    return this.toOrder(created, viewer);
  }

  /** Change a draft: supplier, where it's delivered, dates, notes, lines. */
  static async update(viewer: LocationViewer, id: string, input: Partial<OrderInput>) {
    const order = await this.findVisible(viewer, id);
    if (order.status !== "DRAFT") throw new ApiError(409, "Only a draft can be changed. This order was already sent.");
    const supplier = input.supplierId ? await this.activeSupplier(input.supplierId) : undefined;
    const location = input.locationId ? await LocationService.resolve(viewer, input.locationId, "stock") : undefined;
    const lines = input.lines ? await this.parseLines(viewer, input.lines, order) : undefined;
    const saved = await PurchaseOrderRepo.replaceDraft(id, {
      supplierId: supplier?.id,
      locationId: location?.id,
      orderDate: input.orderDate,
      expectedDate: input.expectedDate,
      notes: input.notes,
      lines,
    });
    return this.toOrder(saved, viewer);
  }

  /** Sends a draft to the supplier: from now on its goods are expected. */
  static async order(viewer: LocationViewer, id: string) {
    await this.findVisible(viewer, id);
    await prisma.$transaction(async (tx) => {
      await PurchaseOrderRepo.lock(tx, id);
      const order = (await PurchaseOrderRepo.findById(id, tx))!;
      if (order.status !== "DRAFT") throw new ApiError(409, "This order was already sent.");
      if (order.items.length === 0) throw new ApiError(400, "Add at least one item first.");
      await this.activeSupplier(order.supplierId);
      await PurchaseOrderRepo.update(tx, id, { status: "ORDERED", orderedAt: new Date(), orderedById: viewer.id });
    });
    return this.get(viewer, id);
  }

  /** Drops an order nothing has arrived for yet (a draft, or one sent but not delivered). */
  static async cancel(viewer: LocationViewer, id: string) {
    await this.findVisible(viewer, id);
    await prisma.$transaction(async (tx) => {
      await PurchaseOrderRepo.lock(tx, id);
      const order = (await PurchaseOrderRepo.findById(id, tx))!;
      if (order.status !== "DRAFT" && order.status !== "ORDERED") {
        throw new ApiError(409, "Goods have already arrived for this order. Close it short instead.");
      }
      const pending = order.receipts.find((r) => r.status === "DRAFT");
      if (pending)
        throw new ApiError(409, `${grnLabel(pending.number)} is still a draft against this order. Cancel it first.`);
      await PurchaseOrderRepo.update(tx, id, { status: "CANCELLED", closedAt: new Date(), closedById: viewer.id });
    });
    return this.get(viewer, id);
  }

  /** Ends an order that arrived in part (or in full): anything still outstanding is no longer expected. */
  static async close(viewer: LocationViewer, id: string) {
    await this.findVisible(viewer, id);
    await prisma.$transaction(async (tx) => {
      await PurchaseOrderRepo.lock(tx, id);
      const order = (await PurchaseOrderRepo.findById(id, tx))!;
      if (order.status !== "PARTIALLY_RECEIVED" && order.status !== "RECEIVED") {
        throw new ApiError(
          409,
          order.status === "ORDERED"
            ? "Nothing has arrived yet. Cancel the order instead."
            : "This order can't be closed.",
        );
      }
      const pending = order.receipts.find((r) => r.status === "DRAFT");
      if (pending)
        throw new ApiError(
          409,
          `${grnLabel(pending.number)} is still a draft against this order. Confirm or cancel it first.`,
        );
      await PurchaseOrderRepo.update(tx, id, { status: "CLOSED", closedAt: new Date(), closedById: viewer.id });
    });
    return this.get(viewer, id);
  }

  /**
   * Where an order stands after a delivery: every line in full → RECEIVED,
   * anything delivered (or turned away) → PARTIALLY_RECEIVED, else ORDERED.
   */
  static statusAfterDelivery(
    items: { quantityOrdered: Prisma.Decimal; quantityReceived: Prisma.Decimal; quantityRejected: Prisma.Decimal }[],
  ): PurchaseOrderStatus {
    if (items.every((i) => i.quantityReceived.gte(i.quantityOrdered))) return "RECEIVED";
    if (items.some((i) => i.quantityReceived.gt(0) || i.quantityRejected.gt(0))) return "PARTIALLY_RECEIVED";
    return "ORDERED";
  }

  /** An order this person may see: one delivered to a location they work at. */
  static async findVisible(viewer: LocationViewer, id: string) {
    const order = await PurchaseOrderRepo.findById(id);
    const accessible = await LocationService.accessibleIds(viewer);
    if (!order || (accessible !== "all" && !accessible.includes(order.locationId))) throw new ApiError(404, NOT_FOUND);
    return order;
  }

  private static async activeSupplier(id: string) {
    const supplier = await SupplierRepo.findById(id);
    if (!supplier) throw new ApiError(400, "That supplier no longer exists.");
    if (supplier.status === "ARCHIVED") throw new ApiError(400, `${supplier.name} is archived. Restore them first.`);
    return supplier;
  }

  /**
   * Each line with its catalog details copied. Costs: what someone with COST_VIEW
   * typed, else (for an item already on the order) what it had, else the item's cost.
   */
  private static async parseLines(
    viewer: LocationViewer,
    lines: OrderInput["lines"],
    existing?: OrderDetail,
  ): Promise<OrderLine[]> {
    const variants = await purchasableLines(lines.map((l) => l.variantId));
    const previous = new Map(existing?.items.map((i) => [i.variantId, i.unitCost]));
    return lines.map((line, i) => {
      const { variant, label } = variants[i];
      const quantity = positiveQuantity(line.quantity, variant.unit, label);
      const unitCost =
        viewer.canViewCost && line.unitCost !== undefined
          ? line.unitCost
          : previous.has(variant.id)
            ? previous.get(variant.id)!
            : variant.cost;
      return {
        variantId: variant.id,
        productName: variant.product.name,
        variantName: variant.name,
        sku: variant.sku,
        unitSymbol: variant.unit.symbol,
        unitPrecision: variant.unit.precision,
        quantityOrdered: quantity,
        unitCost,
        lineTotal: unitCost === null ? null : lineValue(quantity, unitCost),
      };
    });
  }

  static toOrder(o: OrderDetail, viewer: { canViewCost: boolean }) {
    const ended = o.status === "CLOSED" || o.status === "CANCELLED";
    const items = o.items.map((item) => {
      const fmt = (v: Prisma.Decimal) => QuantityUtil.format(v, item.unitPrecision);
      const outstanding = ended ? ZERO : Prisma.Decimal.max(item.quantityOrdered.minus(item.quantityReceived), ZERO);
      return {
        id: item.id,
        variantId: item.variantId,
        label: item.variantName === "Regular" ? item.productName : `${item.productName} ${item.variantName}`,
        sku: item.sku,
        unit: item.unitSymbol,
        unitPrecision: item.unitPrecision,
        quantityOrdered: fmt(item.quantityOrdered),
        quantityReceived: fmt(item.quantityReceived),
        quantityRejected: fmt(item.quantityRejected),
        outstanding: fmt(outstanding),
        ...(viewer.canViewCost && { unitCost: item.unitCost, lineTotal: item.lineTotal }),
      };
    });
    // Average of each line's share received, so kilos and pieces weigh the same.
    const percentReceived =
      o.items.length === 0
        ? 0
        : Math.round(
            (o.items.reduce((sum, i) => {
              const share = i.quantityOrdered.isZero()
                ? 1
                : Prisma.Decimal.min(i.quantityReceived.dividedBy(i.quantityOrdered), 1).toNumber();
              return sum + share;
            }, 0) /
              o.items.length) *
              100,
          );
    return {
      id: o.id,
      number: o.number,
      label: poLabel(o.number),
      status: o.status,
      supplier: o.supplier,
      location: o.location,
      orderDate: o.orderDate,
      expectedDate: o.expectedDate,
      notes: o.notes,
      percentReceived,
      ...(viewer.canViewCost && { subtotal: o.subtotal }),
      createdBy: o.createdBy,
      createdAt: o.createdAt,
      orderedBy: o.orderedBy,
      orderedAt: o.orderedAt,
      closedBy: o.closedBy,
      closedAt: o.closedAt,
      receipts: o.receipts.map((r) => ({
        id: r.id,
        label: grnLabel(r.number),
        status: r.status,
        receivedAt: r.receivedAt,
      })),
      items,
    };
  }
}
