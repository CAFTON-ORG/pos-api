import prisma from "../utils/prisma";
import PurchaseReturnRepo, {
  type ReturnDetail,
  type ReturnFilters,
  type ReturnLine,
} from "../repositories/purchase-return.repository";
import GoodsReceiptRepo, { type ReceiptDetail } from "../repositories/goods-receipt.repository";
import SupplierInvoiceRepo from "../repositories/supplier-invoice.repository";
import SupplierRepo from "../repositories/supplier.repository";
import InventoryRepo from "../repositories/inventory.repository";
import StockRepo from "../repositories/stock.repository";
import LocationService, { type LocationViewer } from "./location.service";
import GoodsReceiptService from "./goods-receipt.service";
import SettingsService from "./settings.service";
import { invoiceStatus } from "./supplier-invoice.service";
import QuantityUtil from "../utils/quantity.util";
import ApiError from "../utils/api-error.util";
import type { Page } from "../utils/pagination.util";
import { grnLabel, itemLabel, lineValue, pesos, positiveQuantity, returnLabel } from "../utils/purchasing.util";
import { Prisma, type PurchaseReturnReason, type PurchaseReturnSettlement } from "../generated/prisma/client";

const NOT_FOUND = "Purchase return not found.";
const ZERO = new Prisma.Decimal(0);

/** Who is asking: where they work, whether they see costs, and whether they handle supplier money. */
export type ReturnViewer = LocationViewer & { canPay: boolean };

export type ReturnInput = {
  supplierId?: string;
  /** Returning goods from this delivery: supplier and location come from it. */
  goodsReceiptId?: string | null;
  locationId?: string;
  notes: string | null;
  lines: {
    variantId: string;
    /** The receipt line it came in on. Required for damaged or rejected goods (not from stock). */
    goodsReceiptItemId?: string | null;
    fromStock: boolean;
    quantity: string;
    unitCost?: number | null;
    reason: PurchaseReturnReason;
    note?: string | null;
  }[];
};

export type SettleInput = {
  settlement: PurchaseReturnSettlement;
  /** Credit or refund, centavos. Defaults to the goods' value at cost. */
  amount?: number | null;
  /** A credit applied to this invoice; otherwise it's held against the supplier's balance. */
  invoiceId?: string | null;
};

/**
 * Goods sent back to a supplier: defective, wrong, expired or over-delivered.
 * Lines from stock take stock out when the return is sent (PURCHASE_RETURN).
 * Damaged or rejected goods from a receipt never entered stock, so they're
 * recorded and nothing moves. The supplier then settles it with a credit, a
 * replacement (a draft goods receipt, linked) or a refund.
 */
export default class PurchaseReturnService {
  static async list(viewer: ReturnViewer, params: Omit<ReturnFilters, "locationIds"> & Page) {
    const accessible = await LocationService.accessibleIds(viewer);
    const { items, total } = await PurchaseReturnRepo.listPaginated({
      ...params,
      locationIds: accessible === "all" ? undefined : accessible,
    });
    return { items: items.map((r) => this.toReturn(r, viewer)), total, page: params.page, pageSize: params.pageSize };
  }

  static async get(viewer: ReturnViewer, id: string) {
    return this.toReturn(await this.findVisible(viewer, id), viewer);
  }

  static async create(viewer: ReturnViewer, input: ReturnInput) {
    let receipt: ReceiptDetail | null = null;
    let supplierId: string;
    let locationId: string;
    if (input.goodsReceiptId) {
      receipt = await GoodsReceiptService.findVisible(viewer, input.goodsReceiptId);
      if (receipt.status !== "CONFIRMED")
        throw new ApiError(
          400,
          `${grnLabel(receipt.number)} hasn't been confirmed, so nothing from it can go back yet.`,
        );
      if (input.supplierId && input.supplierId !== receipt.supplierId)
        throw new ApiError(400, `${grnLabel(receipt.number)} came from another supplier.`);
      supplierId = receipt.supplierId;
      locationId = (await LocationService.resolve(viewer, receipt.locationId, "stock")).id;
    } else {
      if (!input.supplierId) throw new ApiError(400, "Choose the supplier it goes back to.");
      const supplier = await SupplierRepo.findById(input.supplierId);
      if (!supplier) throw new ApiError(400, "That supplier no longer exists.");
      supplierId = supplier.id;
      locationId = (await LocationService.resolve(viewer, input.locationId, "stock")).id;
    }
    const lines = await this.parseLines(viewer, input.lines, receipt);
    const created = await PurchaseReturnRepo.create({
      supplierId,
      locationId,
      goodsReceiptId: receipt?.id ?? null,
      notes: input.notes,
      createdById: viewer.id,
      lines,
    });
    return this.toReturn(created, viewer);
  }

  static async update(viewer: ReturnViewer, id: string, input: Pick<Partial<ReturnInput>, "notes" | "lines">) {
    const ret = await this.findVisible(viewer, id);
    if (ret.status !== "DRAFT") throw new ApiError(409, "Only a draft can be changed.");
    const receipt = ret.goodsReceiptId ? await GoodsReceiptRepo.findById(ret.goodsReceiptId) : null;
    const lines = input.lines ? await this.parseLines(viewer, input.lines, receipt, id) : undefined;
    return this.toReturn(await PurchaseReturnRepo.replaceDraft(id, { notes: input.notes, lines }), viewer);
  }

  static async cancel(viewer: ReturnViewer, id: string) {
    const ret = await this.findVisible(viewer, id);
    await LocationService.resolve(viewer, ret.locationId, "stock");
    await prisma.$transaction(async (tx) => {
      await PurchaseReturnRepo.lock(tx, id);
      const current = (await PurchaseReturnRepo.findById(id, tx))!;
      if (current.status !== "DRAFT")
        throw new ApiError(409, "Only a draft can be cancelled: this one was already sent.");
      await PurchaseReturnRepo.update(tx, id, { status: "CANCELLED" });
    });
    return this.get(viewer, id);
  }

  /** Hands the goods back: lines from stock leave stock now, all or nothing. */
  static async send(viewer: ReturnViewer, id: string) {
    const visible = await this.findVisible(viewer, id);
    await LocationService.resolve(viewer, visible.locationId, "stock");
    const { allowNegativeStock } = await SettingsService.setup();

    await prisma.$transaction(async (tx) => {
      await PurchaseReturnRepo.lock(tx, id);
      const ret = (await PurchaseReturnRepo.findById(id, tx))!;
      if (ret.status !== "DRAFT") throw new ApiError(409, "This return was already sent.");
      if (ret.items.length === 0) throw new ApiError(400, "Add at least one item first.");

      const reason = `${returnLabel(ret.number)} to ${ret.supplier.name}`;
      for (const item of ret.items.filter((i) => i.fromStock).sort((a, b) => a.variantId.localeCompare(b.variantId))) {
        const onHand = await StockRepo.lockLevel(tx, item.variantId, ret.locationId);
        const balance = onHand.minus(item.quantity);
        if (balance.lt(0) && !allowNegativeStock) {
          const { precision, symbol } = item.variant.unit;
          const left = QuantityUtil.format(Prisma.Decimal.max(onHand, ZERO), precision);
          throw new ApiError(409, `Only ${left} ${symbol} of ${itemLabel(item.variant)} at ${ret.location.name}.`);
        }
        await StockRepo.setLevel(tx, item.variantId, ret.locationId, balance);
        await StockRepo.createMovement(tx, {
          variantId: item.variantId,
          locationId: ret.locationId,
          type: "PURCHASE_RETURN",
          quantity: item.quantity.neg(),
          balance,
          unitCost: item.unitCost,
          reason,
          createdById: viewer.id,
          purchaseReturnId: id,
        });
      }
      await PurchaseReturnRepo.update(tx, id, { status: "SENT", sentAt: new Date(), sentById: viewer.id });
    });
    return this.get(viewer, id);
  }

  /**
   * What the supplier gave back. A credit lowers what the store owes (on one
   * invoice, or the supplier's balance); a replacement opens a draft goods
   * receipt for the same goods; a refund records the money. Money needs
   * SUPPLIER_PAYMENTS.
   */
  static async settle(viewer: ReturnViewer, id: string, input: SettleInput) {
    const visible = await this.findVisible(viewer, id);
    if (input.settlement !== "REPLACEMENT" && !viewer.canPay) {
      throw new ApiError(403, "Recording a credit or refund needs permission for supplier payments.");
    }
    const value = this.valueOf(visible);
    const amount = input.settlement === "REPLACEMENT" ? 0 : input.amount ?? value;
    if (input.settlement !== "REPLACEMENT" && amount <= 0) {
      throw new ApiError(400, "Enter the amount the supplier credited or refunded.");
    }
    if (input.settlement === "REPLACEMENT") await LocationService.resolve(viewer, visible.locationId, "stock");

    await prisma.$transaction(async (tx) => {
      if (input.settlement === "CREDIT" && input.invoiceId) await SupplierInvoiceRepo.lock(tx, [input.invoiceId]);
      await PurchaseReturnRepo.lock(tx, id);
      const ret = (await PurchaseReturnRepo.findById(id, tx))!;
      if (ret.status !== "SENT") {
        throw new ApiError(
          409,
          ret.status === "DRAFT" ? "Send it back to the supplier first." : "This return was already settled.",
        );
      }

      let invoiceId: string | null = null;
      let replacementReceiptId: string | null = null;
      if (input.settlement === "CREDIT" && input.invoiceId) {
        const invoice = await SupplierInvoiceRepo.findById(input.invoiceId, tx);
        if (!invoice || invoice.supplierId !== ret.supplierId)
          throw new ApiError(400, `That invoice isn't from ${ret.supplier.name}.`);
        if (invoice.status === "VOID") throw new ApiError(409, `Invoice ${invoice.invoiceNo} was voided.`);
        const balance = invoice.total - invoice.amountPaid - invoice.amountCredited;
        if (amount > balance)
          throw new ApiError(409, `Invoice ${invoice.invoiceNo} only has ${pesos(balance)} left to pay.`);
        const amountCredited = invoice.amountCredited + amount;
        await SupplierInvoiceRepo.update(tx, invoice.id, {
          amountCredited,
          status: invoiceStatus(invoice.total, invoice.amountPaid, amountCredited),
        });
        invoiceId = invoice.id;
      }
      if (input.settlement === "REPLACEMENT") {
        // The same goods, coming again: one line per item, accepted in full until counted at the door.
        const byVariant = new Map<string, { quantity: Prisma.Decimal; unitCost: number | null }>();
        for (const item of ret.items) {
          const line = byVariant.get(item.variantId);
          byVariant.set(item.variantId, {
            quantity: (line?.quantity ?? ZERO).plus(item.quantity),
            unitCost: line?.unitCost ?? item.unitCost,
          });
        }
        const receipt = await GoodsReceiptRepo.create(tx, {
          supplierId: ret.supplierId,
          purchaseOrderId: null,
          locationId: ret.locationId,
          deliveryRef: null,
          notes: `Replacement for ${returnLabel(ret.number)}`,
          receivedById: viewer.id,
          lines: [...byVariant].map(([variantId, l]) => ({
            variantId,
            purchaseOrderItemId: null,
            quantityReceived: l.quantity,
            quantityAccepted: l.quantity,
            quantityDamaged: ZERO,
            quantityRejected: ZERO,
            unitCost: l.unitCost,
            rejectionReason: null,
          })),
        });
        replacementReceiptId = receipt.id;
      }

      await PurchaseReturnRepo.update(tx, id, {
        status: "SETTLED",
        settlement: input.settlement,
        creditAmount: amount,
        invoiceId,
        replacementReceiptId,
        settledAt: new Date(),
        settledById: viewer.id,
      });
    });
    return this.get(viewer, id);
  }

  /** A return this person may see: one at a location they work at. */
  private static async findVisible(viewer: ReturnViewer, id: string) {
    const ret = await PurchaseReturnRepo.findById(id);
    const accessible = await LocationService.accessibleIds(viewer);
    if (!ret || (accessible !== "all" && !accessible.includes(ret.locationId))) throw new ApiError(404, NOT_FOUND);
    return ret;
  }

  /**
   * Each line: an active, tracked item, once from stock and once from turned-away
   * goods at most. Turned-away goods must come from the receipt the return is for,
   * and only as much as was damaged or rejected there and isn't already going back.
   */
  private static async parseLines(
    viewer: ReturnViewer,
    lines: ReturnInput["lines"],
    receipt: ReceiptDetail | null,
    exceptReturnId?: string,
  ): Promise<ReturnLine[]> {
    const variants = new Map(
      (await InventoryRepo.findVariants([...new Set(lines.map((l) => l.variantId))])).map((v) => [v.id, v]),
    );
    const receiptItems = new Map(receipt?.items.map((i) => [i.id, i]));
    const alreadyBack = await PurchaseReturnRepo.returnedFromReceipt(
      lines.flatMap((l) => (l.goodsReceiptItemId && !l.fromStock ? [l.goodsReceiptItemId] : [])),
      exceptReturnId,
    );
    const seen = new Set<string>();

    return lines.map((line, i) => {
      const variant = variants.get(line.variantId);
      if (!variant) throw new ApiError(400, `Line ${i + 1}: that item no longer exists.`);
      const label = `Line ${i + 1} (${itemLabel(variant)})`;
      const key = `${variant.id}:${line.fromStock}`;
      if (seen.has(key)) throw new ApiError(400, `${label}: listed more than once.`);
      seen.add(key);
      if (!variant.trackStock) throw new ApiError(400, `${label}: stock isn't tracked for this item.`);
      if (line.fromStock && (variant.status !== "ACTIVE" || variant.product.status !== "ACTIVE")) {
        throw new ApiError(400, `${label}: this item is archived.`);
      }
      const quantity = positiveQuantity(line.quantity, variant.unit, label);

      const receiptItem = line.goodsReceiptItemId ? receiptItems.get(line.goodsReceiptItemId) : undefined;
      if (line.goodsReceiptItemId && (!receiptItem || receiptItem.variantId !== variant.id)) {
        throw new ApiError(
          400,
          `${label}: that isn't a line of ${receipt ? grnLabel(receipt.number) : "the receipt this return is for"}.`,
        );
      }
      if (!line.fromStock) {
        if (!receiptItem)
          throw new ApiError(400, `${label}: damaged or rejected goods go back from the receipt they came in on.`);
        const turnedAway = receiptItem.quantityDamaged.plus(receiptItem.quantityRejected);
        const left = turnedAway.minus(alreadyBack.get(receiptItem.id) ?? ZERO);
        if (quantity.gt(left)) {
          const { precision, symbol } = variant.unit;
          throw new ApiError(
            400,
            `${label}: only ${QuantityUtil.format(Prisma.Decimal.max(left, ZERO), precision)} ${symbol} was turned away and isn't already going back.`,
          );
        }
      }
      const unitCost =
        viewer.canViewCost && line.unitCost !== undefined && line.unitCost !== null
          ? line.unitCost
          : receiptItem?.unitCost ?? variant.cost;
      return {
        variantId: variant.id,
        goodsReceiptItemId: receiptItem?.id ?? null,
        fromStock: line.fromStock,
        quantity,
        unitCost,
        reason: line.reason,
        note: line.note?.trim() || null,
      };
    });
  }

  /** The goods' value at cost: what a credit or refund defaults to. */
  private static valueOf(ret: ReturnDetail) {
    return ret.items.reduce((sum, i) => (i.unitCost === null ? sum : sum + lineValue(i.quantity, i.unitCost)), 0);
  }

  static toReturn(r: ReturnDetail, viewer: { canViewCost: boolean }) {
    return {
      id: r.id,
      number: r.number,
      label: returnLabel(r.number),
      status: r.status,
      settlement: r.settlement,
      supplier: r.supplier,
      location: r.location,
      goodsReceipt: r.goodsReceipt ? { id: r.goodsReceipt.id, label: grnLabel(r.goodsReceipt.number) } : null,
      invoice: r.invoice,
      replacementReceipt: r.replacementReceipt
        ? {
            id: r.replacementReceipt.id,
            label: grnLabel(r.replacementReceipt.number),
            status: r.replacementReceipt.status,
          }
        : null,
      notes: r.notes,
      ...(viewer.canViewCost && { value: this.valueOf(r), creditAmount: r.creditAmount }),
      createdBy: r.createdBy,
      createdAt: r.createdAt,
      sentBy: r.sentBy,
      sentAt: r.sentAt,
      settledBy: r.settledBy,
      settledAt: r.settledAt,
      items: r.items.map((item) => {
        const { precision, symbol } = item.variant.unit;
        return {
          id: item.id,
          variantId: item.variantId,
          goodsReceiptItemId: item.goodsReceiptItemId,
          label: itemLabel(item.variant),
          sku: item.variant.sku,
          unit: symbol,
          unitPrecision: precision,
          fromStock: item.fromStock,
          quantity: QuantityUtil.format(item.quantity, precision),
          reason: item.reason,
          note: item.note,
          ...(viewer.canViewCost && { unitCost: item.unitCost }),
        };
      }),
    };
  }
}
