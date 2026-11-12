import prisma from "../utils/prisma";
import TransferRepo, { type TransferDetail, type TransferLine } from "../repositories/transfer.repository";
import InventoryRepo from "../repositories/inventory.repository";
import StockLocationRepo from "../repositories/stock-location.repository";
import StockRepo from "../repositories/stock.repository";
import LocationService, { type LocationViewer } from "./location.service";
import SettingsService from "./settings.service";
import QuantityUtil from "../utils/quantity.util";
import ApiError from "../utils/api-error.util";
import type { Page } from "../utils/pagination.util";
import { Prisma, type StockTransferStatus } from "../generated/prisma/client";

const NOT_FOUND = "Transfer not found.";
const ZERO = new Prisma.Decimal(0);

export type TransferInput = {
  fromLocationId: string;
  toLocationId: string;
  note: string | null;
  lines: { variantId: string; quantity: string }[];
};

export type ReceiveInput = { lines: { itemId: string; quantityReceived: string; discrepancyReason: string | null }[] };

export const transferLabel = (number: number) => `TR-${String(number).padStart(6, "0")}`;

/**
 * Stock sent between stores and warehouses. A draft moves nothing. Dispatching
 * takes the stock out of the source (TRANSFER_OUT) in one transaction;
 * receiving adds what actually arrived to the destination (TRANSFER_IN). A
 * shortfall is recorded on its line, with why, and never added to stock.
 * Dispatching needs to work at the source; receiving at the destination.
 */
export default class TransferService {
  static async list(
    viewer: LocationViewer,
    params: { status?: StockTransferStatus; locationId?: string } & Page,
  ) {
    const accessible = await LocationService.accessibleIds(viewer);
    const { items, total } = await TransferRepo.listPaginated({
      ...params,
      locationIds: accessible === "all" ? undefined : accessible,
    });
    return { items: items.map((t) => this.toTransfer(t)), total, page: params.page, pageSize: params.pageSize };
  }

  static async get(viewer: LocationViewer, id: string) {
    return this.toTransfer(await this.findVisible(viewer, id));
  }

  static async create(viewer: LocationViewer, input: TransferInput) {
    const from = await LocationService.resolve(viewer, input.fromLocationId, "stock");
    const to = await this.destination(input.toLocationId, from.id);
    const lines = await this.parseLines(input.lines);
    const created = await TransferRepo.create({
      fromLocationId: from.id,
      toLocationId: to.id,
      note: input.note,
      createdById: viewer.id,
      lines,
    });
    return this.toTransfer(created);
  }

  /** Change a draft: where it goes, the note, the lines. */
  static async update(viewer: LocationViewer, id: string, input: Partial<Omit<TransferInput, "fromLocationId">>) {
    const transfer = await this.findVisible(viewer, id);
    if (transfer.status !== "DRAFT") throw new ApiError(409, "Only a draft can be changed.");
    await LocationService.resolve(viewer, transfer.fromLocationId, "stock");
    const to = input.toLocationId ? await this.destination(input.toLocationId, transfer.fromLocationId) : undefined;
    const lines = input.lines ? await this.parseLines(input.lines) : undefined;
    return this.toTransfer(await TransferRepo.replaceDraft(id, { toLocationId: to?.id, note: input.note, lines }));
  }

  static async cancel(viewer: LocationViewer, id: string) {
    const transfer = await this.findVisible(viewer, id);
    if (transfer.status !== "DRAFT") throw new ApiError(409, "Only a draft can be cancelled: this one has already left.");
    await LocationService.resolve(viewer, transfer.fromLocationId, "stock");
    await TransferRepo.update(prisma, id, { status: "CANCELLED" });
    return this.get(viewer, id);
  }

  /** Takes every line out of the source, all or nothing, and marks it on its way. */
  static async dispatch(viewer: LocationViewer, id: string) {
    const visible = await this.findVisible(viewer, id);
    await LocationService.resolve(viewer, visible.fromLocationId, "stock");
    await this.destination(visible.toLocationId, visible.fromLocationId);
    const { allowNegativeStock } = await SettingsService.setup();

    await prisma.$transaction(async (tx) => {
      await TransferRepo.lock(tx, id);
      const transfer = (await TransferRepo.findById(id, tx))!;
      if (transfer.status !== "DRAFT") throw new ApiError(409, "This transfer has already been dispatched.");
      if (transfer.items.length === 0) throw new ApiError(400, "Add at least one item first.");

      const reason = `${transferLabel(transfer.number)} to ${transfer.toLocation.name}`;
      // Same lock order as checkout and stock counts, so they can't deadlock.
      for (const item of [...transfer.items].sort((a, b) => a.variantId.localeCompare(b.variantId))) {
        const onHand = await StockRepo.lockLevel(tx, item.variantId, transfer.fromLocationId);
        const balance = onHand.minus(item.quantitySent);
        if (balance.lt(0) && !allowNegativeStock) {
          const { precision, symbol } = item.variant.unit;
          const left = QuantityUtil.format(Prisma.Decimal.max(onHand, ZERO), precision);
          throw new ApiError(409, `Only ${left} ${symbol} of ${this.itemLabel(item.variant)} at ${transfer.fromLocation.name}.`);
        }
        await StockRepo.setLevel(tx, item.variantId, transfer.fromLocationId, balance);
        await StockRepo.createMovement(tx, {
          variantId: item.variantId,
          locationId: transfer.fromLocationId,
          type: "TRANSFER_OUT",
          quantity: item.quantitySent.neg(),
          balance,
          unitCost: null,
          reason,
          createdById: viewer.id,
          transferId: id,
        });
      }
      await TransferRepo.update(tx, id, { status: "DISPATCHED", dispatchedAt: new Date(), dispatchedById: viewer.id });
    });
    return this.get(viewer, id);
  }

  /**
   * Records what arrived. A line left out arrived in full. Less than was sent
   * needs a reason, and only what arrived is added at the destination.
   */
  static async receive(viewer: LocationViewer, id: string, input: ReceiveInput) {
    const visible = await this.findVisible(viewer, id);
    await LocationService.resolve(viewer, visible.toLocationId, "stock");

    await prisma.$transaction(async (tx) => {
      await TransferRepo.lock(tx, id);
      const transfer = (await TransferRepo.findById(id, tx))!;
      if (transfer.status !== "DISPATCHED") {
        throw new ApiError(409, transfer.status === "DRAFT" ? "Dispatch it first." : "This transfer was already received.");
      }

      const given = new Map(input.lines.map((l) => [l.itemId, l]));
      for (const itemId of given.keys()) {
        if (!transfer.items.some((i) => i.id === itemId)) throw new ApiError(400, "That item isn't on this transfer.");
      }

      let short = false;
      const reason = `${transferLabel(transfer.number)} from ${transfer.fromLocation.name}`;
      for (const item of [...transfer.items].sort((a, b) => a.variantId.localeCompare(b.variantId))) {
        const label = this.itemLabel(item.variant);
        const line = given.get(item.id);
        const received = line
          ? QuantityUtil.parse(line.quantityReceived, { ...item.variant.unit, name: item.variant.unit.symbol }, label)
          : item.quantitySent;
        if (received.lt(0)) throw new ApiError(400, `${label}: received can't be below zero.`);
        if (received.gt(item.quantitySent)) {
          throw new ApiError(400, `${label}: more than was sent. Record extra stock as an adjustment instead.`);
        }
        const shortfall = received.lt(item.quantitySent);
        if (shortfall && !line?.discrepancyReason) throw new ApiError(400, `${label}: say why less arrived than was sent.`);
        short ||= shortfall;

        await TransferRepo.updateItem(tx, item.id, {
          quantityReceived: received,
          discrepancyReason: shortfall ? line!.discrepancyReason : null,
        });
        if (received.isZero()) continue;
        const onHand = await StockRepo.lockLevel(tx, item.variantId, transfer.toLocationId);
        const balance = onHand.plus(received);
        await StockRepo.setLevel(tx, item.variantId, transfer.toLocationId, balance);
        await StockRepo.createMovement(tx, {
          variantId: item.variantId,
          locationId: transfer.toLocationId,
          type: "TRANSFER_IN",
          quantity: received,
          balance,
          unitCost: null,
          reason: shortfall ? `${reason} (short: ${line!.discrepancyReason})` : reason,
          createdById: viewer.id,
          transferId: id,
        });
      }
      await TransferRepo.update(tx, id, {
        status: short ? "PARTIALLY_RECEIVED" : "RECEIVED",
        receivedAt: new Date(),
        receivedById: viewer.id,
      });
    });
    return this.get(viewer, id);
  }

  /** A transfer this person may see: one from or to a location they work at. */
  private static async findVisible(viewer: LocationViewer, id: string) {
    const transfer = await TransferRepo.findById(id);
    const accessible = await LocationService.accessibleIds(viewer);
    if (
      !transfer ||
      (accessible !== "all" &&
        !accessible.includes(transfer.fromLocationId) &&
        !accessible.includes(transfer.toLocationId))
    ) {
      throw new ApiError(404, NOT_FOUND);
    }
    return transfer;
  }

  /** Where it goes: an active location other than the source. Anyone can send stock to it. */
  private static async destination(id: string, fromId: string) {
    const to = await StockLocationRepo.findById(id);
    if (!to) throw new ApiError(400, "That destination no longer exists.");
    if (to.status === "ARCHIVED") throw new ApiError(400, `${to.name} is archived. Restore it first.`);
    if (to.id === fromId) throw new ApiError(400, "Send it somewhere other than where it is.");
    return to;
  }

  /** Each line: an active, tracked item, listed once, with a quantity at its unit's precision. */
  private static async parseLines(lines: TransferInput["lines"]): Promise<TransferLine[]> {
    const found = new Map(
      (await InventoryRepo.findVariants([...new Set(lines.map((l) => l.variantId))])).map((v) => [v.id, v]),
    );
    const seen = new Set<string>();
    return lines.map((line, i) => {
      const variant = found.get(line.variantId);
      if (!variant) throw new ApiError(400, `Line ${i + 1}: that item no longer exists.`);
      const label = `Line ${i + 1} (${variant.name === "Regular" ? variant.product.name : `${variant.product.name} ${variant.name}`})`;
      if (seen.has(variant.id)) throw new ApiError(400, `${label}: listed more than once.`);
      seen.add(variant.id);
      if (!variant.trackStock) throw new ApiError(400, `${label}: stock isn't tracked for this item.`);
      if (variant.status !== "ACTIVE" || variant.product.status !== "ACTIVE") {
        throw new ApiError(400, `${label}: this item is archived.`);
      }
      const quantity = QuantityUtil.parse(line.quantity, variant.unit, label);
      if (quantity.lte(0)) throw new ApiError(400, `${label}: quantity must be more than zero.`);
      return { variantId: variant.id, quantitySent: quantity };
    });
  }

  private static itemLabel(variant: { name: string; product: { name: string } }) {
    return variant.name === "Regular" ? variant.product.name : `${variant.product.name} ${variant.name}`;
  }

  private static toTransfer(t: TransferDetail) {
    return {
      id: t.id,
      number: t.number,
      label: transferLabel(t.number),
      status: t.status,
      from: t.fromLocation,
      to: t.toLocation,
      note: t.note,
      createdBy: t.createdBy,
      createdAt: t.createdAt,
      dispatchedBy: t.dispatchedBy,
      dispatchedAt: t.dispatchedAt,
      receivedBy: t.receivedBy,
      receivedAt: t.receivedAt,
      items: t.items.map((item) => {
        const { precision, symbol } = item.variant.unit;
        return {
          id: item.id,
          variantId: item.variantId,
          label: this.itemLabel(item.variant),
          sku: item.variant.sku,
          unit: symbol,
          unitPrecision: precision,
          quantitySent: QuantityUtil.format(item.quantitySent, precision),
          quantityReceived: item.quantityReceived === null ? null : QuantityUtil.format(item.quantityReceived, precision),
          discrepancyReason: item.discrepancyReason,
        };
      }),
    };
  }
}
