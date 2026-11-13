import LedgerRepo, { type LedgerFilters, type LedgerRow } from "../repositories/ledger.repository";
import QuantityUtil from "../utils/quantity.util";
import { grnLabel, returnLabel } from "../utils/purchasing.util";
import type { Page } from "../utils/pagination.util";
import { Prisma, type StockMovementType } from "../generated/prisma/client";

/** Who is reading: costs and value need COST_VIEW. Location limits come in the filters. */
export type LedgerViewer = { canViewCost: boolean };

/** The movements that are someone correcting stock by hand: what Stock Adjustments lists. */
export const ADJUSTMENT_TYPES: StockMovementType[] = ["ADJUSTMENT", "COUNT", "WASTE"];

/**
 * The stock ledger as the Stock Movements and Stock Adjustments pages show it:
 * each movement with its item, location, who did it, why, and the document
 * behind it (receipt, refund, transfer) resolved to something to link to.
 */
export default class LedgerService {
  static async list(viewer: LedgerViewer, filters: LedgerFilters & Page) {
    const { items, total } = await LedgerRepo.list(filters);
    return { items: items.map((m) => this.toRow(m, viewer)), total, page: filters.page, pageSize: filters.pageSize };
  }

  private static toRow(m: LedgerRow, viewer: LedgerViewer) {
    const { precision, symbol } = m.variant.unit;
    const label = m.variant.name === "Regular" ? m.variant.product.name : `${m.variant.product.name} ${m.variant.name}`;
    // What the change was worth: at the cost recorded on it (deliveries), else the item's cost now.
    const unitCost = m.unitCost ?? m.variant.cost;
    const value =
      unitCost === null ? null : m.quantity.times(unitCost).toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP).toNumber();

    return {
      id: m.id,
      type: m.type,
      createdAt: m.createdAt,
      item: { variantId: m.variant.id, productId: m.variant.product.id, label, unit: symbol },
      quantity: QuantityUtil.format(m.quantity, precision),
      balance: QuantityUtil.format(m.balance, precision),
      location: m.location,
      source: m.transfer
        ? { type: "TRANSFER" as const, id: m.transfer.id, label: `TR-${String(m.transfer.number).padStart(6, "0")}` }
        : m.goodsReceipt
          ? { type: "RECEIPT" as const, id: m.goodsReceipt.id, label: grnLabel(m.goodsReceipt.number) }
          : m.purchaseReturn
            ? { type: "PURCHASE_RETURN" as const, id: m.purchaseReturn.id, label: returnLabel(m.purchaseReturn.number) }
            : m.sale
              ? {
                  type: m.refundId ? ("REFUND" as const) : ("SALE" as const),
                  id: m.sale.id,
                  label: `${m.refundId ? "Refund on receipt" : "Receipt"} #${m.sale.receiptNo}`,
                }
              : null,
      reasonCode: m.reasonCode,
      reason: m.reason,
      createdBy: m.createdBy,
      approvedBy: m.approvedBy?.name ?? null,
      ...(viewer.canViewCost && { unitCost: m.unitCost, value }),
    };
  }
}
