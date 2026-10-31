import prisma from "../utils/prisma";
import { unitFields } from "./unit.repository";
import type { Prisma, SaleStatus } from "../generated/prisma/client";

type Db = Prisma.TransactionClient | typeof prisma;

export const saleDetail = {
  cashier: { select: { id: true, name: true } },
  voidedBy: { select: { name: true } },
  items: { orderBy: { sortOrder: "asc" } },
  payments: true,
  refunds: {
    orderBy: { createdAt: "asc" },
    include: { createdBy: { select: { name: true } }, items: true },
  },
} satisfies Prisma.SaleInclude;

export type SaleDetail = Prisma.SaleGetPayload<{ include: typeof saleDetail }>;

export default class SaleRepo {
  static async findById(id: string, db: Db = prisma): Promise<SaleDetail | null> {
    return db.sale.findUnique({ where: { id }, include: saleDetail });
  }

  static async findByReceiptNo(receiptNo: number): Promise<SaleDetail | null> {
    return prisma.sale.findUnique({ where: { receiptNo }, include: saleDetail });
  }

  static async findByClientRequestId(clientRequestId: string): Promise<SaleDetail | null> {
    return prisma.sale.findUnique({ where: { clientRequestId }, include: saleDetail });
  }

  /** What checkout needs to know about each variant being sold. */
  static async findVariantsForSale(ids: string[]) {
    return prisma.productVariant.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        name: true,
        sku: true,
        price: true,
        cost: true,
        trackStock: true,
        status: true,
        unit: { select: unitFields },
        product: { select: { name: true, status: true } },
      },
    });
  }

  static async listPaginated({
    page,
    pageSize,
    cashierId,
    status,
    from,
    to,
  }: {
    page: number;
    pageSize: number;
    cashierId?: string;
    status?: SaleStatus;
    from?: Date;
    to?: Date;
  }) {
    const where: Prisma.SaleWhereInput = {
      cashierId,
      status,
      ...((from || to) && { createdAt: { ...(from && { gte: from }), ...(to && { lt: to }) } }),
    };

    const [items, total] = await prisma.$transaction([
      prisma.sale.findMany({
        where,
        orderBy: { receiptNo: "desc" },
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: {
          cashier: { select: { id: true, name: true } },
          payments: { select: { method: true } },
          _count: { select: { items: true } },
        },
      }),
      prisma.sale.count({ where }),
    ]);

    return { items, total };
  }

  /** Holds the sale until the transaction ends, so a void and a refund can't overlap. */
  static async lock(db: Db, id: string) {
    await db.$queryRaw`SELECT "id" FROM "Sale" WHERE "id" = ${id} FOR UPDATE`;
  }

  static async create(db: Db, data: Prisma.SaleUncheckedCreateInput) {
    return db.sale.create({ data });
  }

  static async update(db: Db, id: string, data: Prisma.SaleUncheckedUpdateInput) {
    await db.sale.update({ where: { id }, data });
  }

  static async updateItem(db: Db, id: string, data: Prisma.SaleItemUncheckedUpdateInput) {
    await db.saleItem.update({ where: { id }, data });
  }

  static async createRefund(db: Db, data: Prisma.RefundUncheckedCreateInput) {
    return db.refund.create({ data });
  }
}
