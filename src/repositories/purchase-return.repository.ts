import prisma from "../utils/prisma";
import TenantContext from "../utils/tenant-context";
import CounterRepo from "./counter.repository";
import PaginationUtil, { Page } from "../utils/pagination.util";
import type { Prisma, PurchaseReturnReason, PurchaseReturnStatus } from "../generated/prisma/client";

type Db = Prisma.TransactionClient | typeof prisma;

const person = { select: { id: true, name: true } } as const;

const returnInclude = {
  supplier: { select: { id: true, name: true, code: true } },
  location: { select: { id: true, name: true } },
  goodsReceipt: { select: { id: true, number: true } },
  invoice: { select: { id: true, invoiceNo: true } },
  replacementReceipt: { select: { id: true, number: true, status: true } },
  createdBy: person,
  sentBy: person,
  settledBy: person,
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
    },
  },
} satisfies Prisma.PurchaseReturnInclude;

export type ReturnDetail = Prisma.PurchaseReturnGetPayload<{ include: typeof returnInclude }>;

export type ReturnLine = {
  variantId: string;
  goodsReceiptItemId: string | null;
  fromStock: boolean;
  quantity: Prisma.Decimal;
  unitCost: number | null;
  reason: PurchaseReturnReason;
  note: string | null;
};

export type ReturnFilters = {
  status?: PurchaseReturnStatus;
  supplierId?: string;
  locationId?: string;
  locationIds?: string[];
  goodsReceiptId?: string;
};

export default class PurchaseReturnRepo {
  static async findById(id: string, db: Db = prisma): Promise<ReturnDetail | null> {
    return db.purchaseReturn.findUnique({ where: { id }, include: returnInclude });
  }

  static async lock(db: Db, id: string) {
    await db.$queryRaw`SELECT "id" FROM "PurchaseReturn" WHERE "id" = ${id} AND "businessId" = ${TenantContext.businessId()} FOR UPDATE`;
  }

  static async listPaginated(f: ReturnFilters & Page) {
    const where: Prisma.PurchaseReturnWhereInput = {
      AND: [
        f.status ? { status: f.status } : {},
        f.supplierId ? { supplierId: f.supplierId } : {},
        f.locationId ? { locationId: f.locationId } : {},
        f.locationIds ? { locationId: { in: f.locationIds } } : {},
        f.goodsReceiptId ? { goodsReceiptId: f.goodsReceiptId } : {},
      ],
    };
    const [items, total] = await prisma.$transaction([
      prisma.purchaseReturn.findMany({
        where,
        include: returnInclude,
        orderBy: [{ number: "desc" }],
        skip: PaginationUtil.offset(f),
        take: f.pageSize,
      }),
      prisma.purchaseReturn.count({ where }),
    ]);
    return { items, total };
  }

  static async create(
    data: Omit<Prisma.PurchaseReturnUncheckedCreateInput, "items" | "number"> & { lines: ReturnLine[] },
  ) {
    const { lines, ...ret } = data;
    const created = await prisma.$transaction(async (tx) =>
      tx.purchaseReturn.create({
        data: {
          ...ret,
          number: await CounterRepo.next(tx, "PURCHASE_RETURN"),
          items: { create: lines.map((l, i) => ({ ...l, sortOrder: i })) },
        },
      }),
    );
    return (await this.findById(created.id))!;
  }

  static async replaceDraft(id: string, data: { notes?: string | null; lines?: ReturnLine[] }) {
    const { lines, ...fields } = data;
    await prisma.$transaction(async (tx) => {
      await tx.purchaseReturn.update({ where: { id }, data: fields });
      if (lines) {
        await tx.purchaseReturnItem.deleteMany({ where: { returnId: id } });
        await tx.purchaseReturnItem.createMany({ data: lines.map((l, i) => ({ ...l, returnId: id, sortOrder: i })) });
      }
    });
    return (await this.findById(id))!;
  }

  static async update(db: Db, id: string, data: Prisma.PurchaseReturnUncheckedUpdateInput) {
    await db.purchaseReturn.update({ where: { id }, data });
  }

  /** Damaged or rejected goods from these receipt lines already on other returns (not cancelled). */
  static async returnedFromReceipt(goodsReceiptItemIds: string[], exceptReturnId?: string) {
    const rows = await prisma.purchaseReturnItem.groupBy({
      by: ["goodsReceiptItemId"],
      where: {
        goodsReceiptItemId: { in: goodsReceiptItemIds },
        fromStock: false,
        purchaseReturn: { status: { not: "CANCELLED" }, ...(exceptReturnId && { id: { not: exceptReturnId } }) },
      },
      _sum: { quantity: true },
    });
    return new Map(rows.map((r) => [r.goodsReceiptItemId!, r._sum.quantity!]));
  }
}
