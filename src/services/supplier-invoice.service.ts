import prisma from "../utils/prisma";
import SupplierInvoiceRepo, {
  type InvoiceDetail,
  type InvoiceFilters,
  type InvoiceLine,
} from "../repositories/supplier-invoice.repository";
import SupplierRepo from "../repositories/supplier.repository";
import InventoryRepo from "../repositories/inventory.repository";
import QuantityUtil from "../utils/quantity.util";
import ApiError from "../utils/api-error.util";
import SettingsService from "./settings.service";
import type { Page } from "../utils/pagination.util";
import { addDays, grnLabel, itemLabel, lineValue, paymentLabel, poLabel, returnLabel } from "../utils/purchasing.util";
import type { InvoiceMatchStatus, SupplierInvoiceStatus } from "../generated/prisma/client";

const NOT_FOUND = "Invoice not found.";
const DAY_MS = 86_400_000;
/** A line with no item to go by may still have up to three decimals. */
const ANY_UNIT = { name: "Quantity", symbol: "", precision: 3 };

export type InvoiceInput = {
  supplierId: string;
  invoiceNo: string;
  invoiceDate: Date;
  /** Defaults to the invoice date plus the supplier's payment terms. */
  dueDate?: Date | null;
  vat: number;
  /** Needed only when there are no lines; otherwise the lines add up to it. */
  subtotal?: number | null;
  notes: string | null;
  lines: {
    purchaseOrderItemId?: string | null;
    goodsReceiptItemId?: string | null;
    variantId?: string | null;
    description?: string | null;
    quantity: string;
    unitCost: number;
  }[];
};

/** The balance left and the status that goes with it. */
export function invoiceStatus(total: number, paid: number, credited: number): SupplierInvoiceStatus {
  const settled = paid + credited;
  if (settled >= total) return "PAID";
  return settled > 0 ? "PARTIALLY_PAID" : "UNPAID";
}

/** Midnight today, the moment "overdue" starts counting from. */
export function startOfToday(now = new Date()) {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

/**
 * What suppliers billed, and what's still owed. Every line is compared with
 * the order and the goods actually accepted: a quantity or price that doesn't
 * match is flagged, never refused. Needs SUPPLIER_PAYMENTS (with COST_VIEW).
 */
export default class SupplierInvoiceService {
  static async list(params: Omit<InvoiceFilters, "today"> & Page) {
    const today = startOfToday();
    const { items, total } = await SupplierInvoiceRepo.listPaginated({ ...params, today });
    return { items: items.map((i) => this.toInvoice(i, today)), total, page: params.page, pageSize: params.pageSize };
  }

  static async get(id: string) {
    return this.toInvoice(await this.find(id), startOfToday());
  }

  /** Days to pay: the supplier's own terms, else the store's default (Settings), else due on the invoice date. */
  private static async termsOf(supplier: { paymentTermsDays: number | null }) {
    if (supplier.paymentTermsDays !== null) return supplier.paymentTermsDays;
    return (await SettingsService.preferences()).defaultPaymentTermsDays ?? 0;
  }

  static async create(userId: string, input: InvoiceInput) {
    const supplier = await SupplierRepo.findById(input.supplierId);
    if (!supplier) throw new ApiError(400, "That supplier no longer exists.");
    const invoiceNo = this.cleanNumber(input.invoiceNo);
    if (await SupplierInvoiceRepo.findByNumber(supplier.id, invoiceNo)) {
      throw new ApiError(409, `Invoice ${invoiceNo} from ${supplier.name} is already recorded.`);
    }
    const lines = await this.parseLines(supplier.id, input.lines);
    const amounts = this.amounts(input, lines);
    const terms = await this.termsOf(supplier);
    const created = await SupplierInvoiceRepo.create({
      supplierId: supplier.id,
      invoiceNo,
      invoiceDate: input.invoiceDate,
      dueDate: input.dueDate ?? addDays(input.invoiceDate, terms),
      ...amounts,
      status: invoiceStatus(amounts.total, 0, 0),
      notes: input.notes,
      createdById: userId,
      lines,
    });
    return this.toInvoice(created, startOfToday());
  }

  /** Corrects an invoice nothing has been paid or credited against yet. */
  static async update(id: string, input: Partial<Omit<InvoiceInput, "supplierId">>) {
    const invoice = await this.find(id);
    if (invoice.status === "VOID") throw new ApiError(409, "This invoice was voided.");
    if (invoice.amountPaid > 0 || invoice.amountCredited > 0) {
      throw new ApiError(
        409,
        "Payments or credits are recorded against this invoice, so it can't be changed. Void them first.",
      );
    }
    const invoiceNo = input.invoiceNo !== undefined ? this.cleanNumber(input.invoiceNo) : undefined;
    if (
      invoiceNo &&
      invoiceNo !== invoice.invoiceNo &&
      (await SupplierInvoiceRepo.findByNumber(invoice.supplierId, invoiceNo))
    ) {
      throw new ApiError(409, `Invoice ${invoiceNo} from ${invoice.supplier.name} is already recorded.`);
    }
    const lines = input.lines ? await this.parseLines(invoice.supplierId, input.lines) : undefined;
    const amounts =
      lines || input.vat !== undefined || input.subtotal !== undefined
        ? this.amounts(
            { vat: input.vat ?? invoice.vat, subtotal: input.subtotal ?? (lines ? null : invoice.subtotal) },
            lines ?? (invoice.items.length > 0 ? invoice.items : []),
          )
        : undefined;
    const invoiceDate = input.invoiceDate ?? invoice.invoiceDate;
    const terms = await this.termsOf(invoice.supplier);
    const saved = await SupplierInvoiceRepo.replace(
      id,
      {
        invoiceNo,
        invoiceDate: input.invoiceDate,
        // A new invoice date moves a due date that was never set by hand along with it.
        dueDate:
          input.dueDate !== undefined
            ? input.dueDate ?? addDays(invoiceDate, terms)
            : input.invoiceDate
              ? addDays(invoiceDate, terms)
              : undefined,
        notes: input.notes,
        ...(amounts && { ...amounts, status: invoiceStatus(amounts.total, 0, 0) }),
      },
      lines,
    );
    return this.toInvoice(saved, startOfToday());
  }

  /** An invoice entered by mistake. Only before anything was paid or credited against it. */
  static async void(userId: string, id: string, reason: string) {
    await this.find(id);
    await prisma.$transaction(async (tx) => {
      await SupplierInvoiceRepo.lock(tx, [id]);
      const invoice = (await SupplierInvoiceRepo.findById(id, tx))!;
      if (invoice.status === "VOID") throw new ApiError(409, "This invoice was already voided.");
      if (invoice.amountPaid > 0 || invoice.amountCredited > 0) {
        throw new ApiError(409, "Payments or credits are recorded against this invoice. Void the payments first.");
      }
      await SupplierInvoiceRepo.update(tx, id, {
        status: "VOID",
        voidedAt: new Date(),
        voidedById: userId,
        voidReason: reason,
      });
    });
    return this.get(id);
  }

  private static async find(id: string) {
    const invoice = await SupplierInvoiceRepo.findById(id);
    if (!invoice) throw new ApiError(404, NOT_FOUND);
    return invoice;
  }

  /** Invoice numbers are kept as printed, uppercase: "si-0012 " → "SI-0012". */
  private static cleanNumber(raw: string) {
    const invoiceNo = raw.trim().toUpperCase();
    if (!invoiceNo) throw new ApiError(400, "Enter the invoice number.");
    return invoiceNo;
  }

  /** subtotal (from the lines, or as typed when there are none), VAT and total. */
  private static amounts(input: { vat: number; subtotal?: number | null }, lines: { lineTotal: number }[]) {
    let subtotal: number;
    if (lines.length > 0) subtotal = lines.reduce((sum, l) => sum + l.lineTotal, 0);
    else if (input.subtotal !== undefined && input.subtotal !== null) subtotal = input.subtotal;
    else throw new ApiError(400, "Add the invoice's lines, or enter its amount before VAT.");
    return { subtotal, vat: input.vat, total: subtotal + input.vat };
  }

  /**
   * Each line, linked to an order line and/or the receipt line it bills for
   * (both from this supplier), and matched: the quantity against what was
   * accepted, then the price against what was agreed.
   */
  private static async parseLines(supplierId: string, lines: InvoiceInput["lines"]): Promise<InvoiceLine[]> {
    const orderItems = new Map(
      (
        await SupplierInvoiceRepo.findOrderItems(
          lines.flatMap((l) => (l.purchaseOrderItemId ? [l.purchaseOrderItemId] : [])),
        )
      ).map((i) => [i.id, i]),
    );
    const receiptItems = new Map(
      (
        await SupplierInvoiceRepo.findReceiptItems(
          lines.flatMap((l) => (l.goodsReceiptItemId ? [l.goodsReceiptItemId] : [])),
        )
      ).map((i) => [i.id, i]),
    );
    const variantIds = lines.flatMap((l) => {
      const id =
        l.variantId ??
        (l.purchaseOrderItemId && orderItems.get(l.purchaseOrderItemId)?.variantId) ??
        (l.goodsReceiptItemId && receiptItems.get(l.goodsReceiptItemId)?.variantId);
      return id ? [id] : [];
    });
    const variants = new Map((await InventoryRepo.findVariants([...new Set(variantIds)])).map((v) => [v.id, v]));

    return lines.map((line, i) => {
      const at = `Line ${i + 1}`;
      const orderItem = line.purchaseOrderItemId ? orderItems.get(line.purchaseOrderItemId) : undefined;
      const receiptItem = line.goodsReceiptItemId ? receiptItems.get(line.goodsReceiptItemId) : undefined;
      if (line.purchaseOrderItemId && (!orderItem || orderItem.purchaseOrder.supplierId !== supplierId)) {
        throw new ApiError(400, `${at}: that order line isn't from this supplier.`);
      }
      if (line.goodsReceiptItemId && (!receiptItem || receiptItem.goodsReceipt.supplierId !== supplierId)) {
        throw new ApiError(400, `${at}: that receipt line isn't from this supplier.`);
      }
      if (receiptItem && receiptItem.goodsReceipt.status !== "CONFIRMED") {
        throw new ApiError(400, `${at}: ${grnLabel(receiptItem.goodsReceipt.number)} hasn't been confirmed yet.`);
      }
      if (orderItem && receiptItem && receiptItem.purchaseOrderItemId !== orderItem.id) {
        throw new ApiError(400, `${at}: that receipt line isn't for that order line.`);
      }

      const variantId = line.variantId ?? orderItem?.variantId ?? receiptItem?.variantId ?? null;
      const variant = variantId ? variants.get(variantId) : undefined;
      if (variantId && !variant) throw new ApiError(400, `${at}: that item no longer exists.`);
      const description =
        line.description?.trim() ||
        (orderItem
          ? orderItem.variantName === "Regular"
            ? orderItem.productName
            : `${orderItem.productName} ${orderItem.variantName}`
          : null) ||
        (variant ? itemLabel(variant) : null);
      if (!description) throw new ApiError(400, `${at}: describe what it's for.`);

      const quantity = QuantityUtil.parse(line.quantity, variant?.unit ?? ANY_UNIT, `${at} (${description})`);
      if (quantity.lte(0)) throw new ApiError(400, `${at} (${description}): quantity must be more than zero.`);

      // What should have been billed: the accepted quantity, at the agreed price.
      let matchStatus: InvoiceMatchStatus | null = null;
      if (orderItem || receiptItem) {
        const expectedQty = receiptItem ? receiptItem.quantityAccepted : orderItem!.quantityReceived;
        const expectedCost = receiptItem
          ? receiptItem.unitCost ?? receiptItem.purchaseOrderItem?.unitCost ?? null
          : orderItem!.unitCost;
        matchStatus = !quantity.eq(expectedQty)
          ? "QTY_MISMATCH"
          : expectedCost !== null && expectedCost !== line.unitCost
            ? "PRICE_MISMATCH"
            : "MATCHED";
      }

      return {
        variantId,
        purchaseOrderItemId: orderItem?.id ?? null,
        goodsReceiptItemId: receiptItem?.id ?? null,
        description,
        quantity,
        unitCost: line.unitCost,
        lineTotal: lineValue(quantity, line.unitCost),
        matchStatus,
      };
    });
  }

  static toInvoice(inv: InvoiceDetail, today: Date) {
    const balance = inv.status === "VOID" ? 0 : inv.total - inv.amountPaid - inv.amountCredited;
    // Due on a day means payable through that day: overdue from the next one.
    const overdueDays =
      balance > 0 && inv.dueDate < today
        ? Math.max(1, Math.floor((today.getTime() - inv.dueDate.getTime()) / DAY_MS))
        : 0;
    return {
      id: inv.id,
      invoiceNo: inv.invoiceNo,
      supplier: { id: inv.supplier.id, name: inv.supplier.name, code: inv.supplier.code },
      status: inv.status,
      invoiceDate: inv.invoiceDate,
      dueDate: inv.dueDate,
      subtotal: inv.subtotal,
      vat: inv.vat,
      total: inv.total,
      amountPaid: inv.amountPaid,
      amountCredited: inv.amountCredited,
      balance,
      overdueDays,
      mismatches: inv.items.filter((i) => i.matchStatus && i.matchStatus !== "MATCHED").length,
      notes: inv.notes,
      createdBy: inv.createdBy,
      createdAt: inv.createdAt,
      voidedBy: inv.voidedBy,
      voidedAt: inv.voidedAt,
      voidReason: inv.voidReason,
      items: inv.items.map((item) => ({
        id: item.id,
        variantId: item.variantId,
        purchaseOrderItemId: item.purchaseOrderItemId,
        goodsReceiptItemId: item.goodsReceiptItemId,
        description: item.description,
        unit: item.variant?.unit.symbol ?? null,
        quantity: QuantityUtil.format(item.quantity, item.variant?.unit.precision ?? 3),
        unitCost: item.unitCost,
        lineTotal: item.lineTotal,
        matchStatus: item.matchStatus,
        order: item.purchaseOrderItem
          ? { id: item.purchaseOrderItem.purchaseOrder.id, label: poLabel(item.purchaseOrderItem.purchaseOrder.number) }
          : null,
        receipt: item.goodsReceiptItem
          ? { id: item.goodsReceiptItem.goodsReceipt.id, label: grnLabel(item.goodsReceiptItem.goodsReceipt.number) }
          : null,
      })),
      payments: inv.allocations.map((a) => ({
        id: a.payment.id,
        label: paymentLabel(a.payment.number),
        paidAt: a.payment.paidAt,
        method: a.payment.method,
        amount: a.amount,
        voided: !!a.payment.voidedAt,
      })),
      credits: inv.credits.map((c) => ({
        id: c.id,
        label: returnLabel(c.number),
        amount: c.creditAmount,
        settledAt: c.settledAt,
      })),
    };
  }
}
