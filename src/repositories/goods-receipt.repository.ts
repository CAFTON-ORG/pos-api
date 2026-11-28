import prisma from "../utils/prisma";
import TenantContext from "../utils/tenant-context";
import CounterRepo from "./counter.repository";
import PaginationUtil, { Page } from "../utils/pagination.util";
import type { GoodsReceiptStatus, Prisma } from "../generated/prisma/client";

type Db = Prisma.TransactionClient | typeof prisma;

const person = { select: { id: true, name: true } } as const;

const receiptInclude = {
  supplier: { select: { id: true, name: true, code: true } },
  location: { select: { id: true, name: true } },
  purchaseOrder: { select: { id: true, number: true, status: true } },
  receivedBy: person,
  confirmedBy: person,
  replacementFor: { select: { id: true, number: true } },
  items: {
    orderBy: { sortOrder: "asc" },
    include: {
      variant: {
        select: {
          id: true,
          name: true,
          sku: true,
          unit: { select: { name: true, symbol: true, precision: true } },
          product: { select: { name: true } },
        },
      },
      purchaseOrderItem: { select: { id: true, quantityOrdered: true, quantityReceived: true, unitCost: true } },
    },
  },
} satisfies Prisma.GoodsReceiptInclude;

export type ReceiptDetail = Prisma.GoodsReceiptGetPayload<{ include: typeof receiptInclude }>;

export type ReceiptLine = {
  variantId: string;
  purchaseOrderItemId: string | null;
  quantityReceived: Prisma.Decimal;
  quantityAccepted: Prisma.Decimal;
  quantityDamaged: Prisma.Decimal;
  quantityRejected: Prisma.Decimal;
  unitCost: number | null;
  rejectionReason: string | null;
};

export type ReceiptFilters = {
  status?: GoodsReceiptStatus;
  supplierId?: string;
  purchaseOrderId?: string;
  locationId?: string;
  locationIds?: string[];
  number?: number;
  /** By when it arrived; `to` exclusive. */
  from?: Date;
  to?: Date;
};

export default class GoodsReceiptRepo {
  static async findById(id: string, db: Db = prisma): Promise<ReceiptDetail | null> {
    return db.goodsReceipt.findUnique({ where: { id }, include: receiptInclude });
  }

  /** Holds the receipt until the transaction ends, so it can't be confirmed twice at once. */
  static async lock(db: Db, id: string) {
    await db.$queryRaw`SELECT "id" FROM "GoodsReceipt" WHERE "id" = ${id} AND "businessId" = ${TenantContext.businessId()} FOR UPDATE`;
  }

  static async listPaginated(f: ReceiptFilters & Page) {
    const where: Prisma.GoodsReceiptWhereInput = {
      AND: [
        f.status ? { status: f.status } : {},
        f.supplierId ? { supplierId: f.supplierId } : {},
        f.purchaseOrderId ? { purchaseOrderId: f.purchaseOrderId } : {},
        f.locationId ? { locationId: f.locationId } : {},
        f.locationIds ? { locationId: { in: f.locationIds } } : {},
        f.number !== undefined ? { number: f.number } : {},
        f.from || f.to ? { receivedAt: { ...(f.from && { gte: f.from }), ...(f.to && { lt: f.to }) } } : {},
      ],
    };
    const [items, total] = await prisma.$transaction([
      prisma.goodsReceipt.findMany({
        where,
        include: receiptInclude,
        orderBy: [{ number: "desc" }],
        skip: PaginationUtil.offset(f),
        take: f.pageSize,
      }),
      prisma.goodsReceipt.count({ where }),
    ]);
    return { items, total };
  }

  static async create(
    db: Db,
    data: {
      supplierId: string;
      purchaseOrderId: string | null;
      locationId: string;
      receivedAt?: Date;
      deliveryRef: string | null;
      notes: string | null;
      receivedById: string;
      lines: ReceiptLine[];
    },
  ) {
    const { lines, ...receipt } = data;
    return db.goodsReceipt.create({
      data: {
        ...receipt,
        number: await CounterRepo.next(db, "GOODS_RECEIPT"),
        items: { create: lines.map((l, i) => ({ ...l, sortOrder: i })) },
      },
    });
  }

  static async replaceDraft(
    id: string,
    data: { receivedAt?: Date; deliveryRef?: string | null; notes?: string | null; lines?: ReceiptLine[] },
  ) {
    const { lines, ...fields } = data;
    await prisma.$transaction(async (tx) => {
      await tx.goodsReceipt.update({ where: { id }, data: fields });
      if (lines) {
        await tx.goodsReceiptItem.deleteMany({ where: { goodsReceiptId: id } });
        await tx.goodsReceiptItem.createMany({
          data: lines.map((l, i) => ({ ...l, goodsReceiptId: id, sortOrder: i })),
        });
      }
    });
    return (await this.findById(id))!;
  }

  static async update(db: Db, id: string, data: Prisma.GoodsReceiptUncheckedUpdateInput) {
    await db.goodsReceipt.update({ where: { id }, data });
  }
}
