import prisma from "../utils/prisma";
import PaginationUtil, { Page } from "../utils/pagination.util";
import type { Prisma, StockMovementType, StockReasonCode } from "../generated/prisma/client";

/** Where a movement came from: a sale, a refund of one, a transfer, a goods receipt, a purchase return, or someone's own hand. */
export const LEDGER_SOURCES = ["SALE", "REFUND", "TRANSFER", "RECEIPT", "PURCHASE_RETURN", "MANUAL"] as const;
export type LedgerSource = (typeof LEDGER_SOURCES)[number];

/** The movements a person may see and asked for. `locationIds` limits an employee to where they work. */
export type LedgerFilters = {
  types?: StockMovementType[];
  variantId?: string;
  productId?: string;
  search?: string;
  locationId?: string;
  locationIds?: string[];
  userId?: string;
  reasonCode?: StockReasonCode;
  source?: LedgerSource;
  /** `to` is exclusive. */
  from?: Date;
  to?: Date;
};

const ledgerInclude = {
  variant: {
    select: {
      id: true,
      name: true,
      cost: true,
      unit: { select: { symbol: true, precision: true } },
      product: { select: { id: true, name: true } },
    },
  },
  location: { select: { id: true, name: true } },
  createdBy: { select: { id: true, name: true } },
  approvedBy: { select: { name: true } },
  sale: { select: { id: true, receiptNo: true } },
  transfer: { select: { id: true, number: true } },
  goodsReceipt: { select: { id: true, number: true } },
  purchaseReturn: { select: { id: true, number: true } },
} satisfies Prisma.StockMovementInclude;

export type LedgerRow = Prisma.StockMovementGetPayload<{ include: typeof ledgerInclude }>;

function sourceWhere(source?: LedgerSource): Prisma.StockMovementWhereInput {
  switch (source) {
    case "SALE":
      return { saleId: { not: null }, refundId: null };
    case "REFUND":
      return { refundId: { not: null } };
    case "TRANSFER":
      return { transferId: { not: null } };
    case "RECEIPT":
      return { goodsReceiptId: { not: null } };
    case "PURCHASE_RETURN":
      return { purchaseReturnId: { not: null } };
    case "MANUAL":
      return { saleId: null, transferId: null, goodsReceiptId: null, purchaseReturnId: null };
    default:
      return {};
  }
}

function ledgerWhere(f: LedgerFilters): Prisma.StockMovementWhereInput {
  return {
    AND: [
      f.types ? { type: { in: f.types } } : {},
      f.variantId ? { variantId: f.variantId } : {},
      f.productId ? { variant: { productId: f.productId } } : {},
      f.search
        ? {
            OR: [
              { variant: { product: { name: { contains: f.search, mode: "insensitive" } } } },
              { variant: { name: { contains: f.search, mode: "insensitive" } } },
              { variant: { sku: { contains: f.search, mode: "insensitive" } } },
            ],
          }
        : {},
      f.locationId ? { locationId: f.locationId } : f.locationIds ? { locationId: { in: f.locationIds } } : {},
      f.userId ? { createdById: f.userId } : {},
      f.reasonCode ? { reasonCode: f.reasonCode } : {},
      sourceWhere(f.source),
      f.from || f.to ? { createdAt: { ...(f.from && { gte: f.from }), ...(f.to && { lt: f.to }) } } : {},
    ],
  };
}

/** The stock ledger across items and locations: every movement, newest first. */
export default class LedgerRepo {
  static async list(filters: LedgerFilters & Page) {
    const where = ledgerWhere(filters);
    const [items, total] = await prisma.$transaction([
      prisma.stockMovement.findMany({
        where,
        include: ledgerInclude,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: PaginationUtil.offset(filters),
        take: filters.pageSize,
      }),
      prisma.stockMovement.count({ where }),
    ]);
    return { items, total };
  }
}
