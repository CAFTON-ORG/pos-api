import prisma from "../utils/prisma";
import TenantContext from "../utils/tenant-context";
import CounterRepo from "./counter.repository";
import { unitFields } from "./unit.repository";
import type { PaymentMethod, Prisma, RefundReason, ReturnDisposition, SaleStatus } from "../generated/prisma/client";

type Db = Prisma.TransactionClient | typeof prisma;

export const saleDetail = {
  cashier: { select: { id: true, name: true } },
  customer: { select: { id: true, name: true, phone: true } },
  location: { select: { id: true, name: true } },
  voidedBy: { select: { name: true } },
  items: { orderBy: { sortOrder: "asc" }, include: { modifiers: { orderBy: { sortOrder: "asc" } } } },
  payments: true,
  refunds: {
    orderBy: { createdAt: "asc" },
    include: { createdBy: { select: { name: true } }, items: true },
  },
} satisfies Prisma.SaleInclude;

export type SaleDetail = Prisma.SaleGetPayload<{ include: typeof saleDetail }>;

/** What the sales list, its summary and its export can be narrowed to. `to` is exclusive. */
export type SaleFilters = {
  cashierId?: string;
  locationId?: string;
  customerId?: string;
  status?: SaleStatus;
  method?: PaymentMethod;
  from?: Date;
  to?: Date;
};

/** The same filters, as a query: one place, so the list, summary and export always agree. */
function saleWhere({ cashierId, locationId, customerId, status, method, from, to }: SaleFilters): Prisma.SaleWhereInput {
  return {
    cashierId,
    locationId,
    customerId,
    status,
    ...(method && { payments: { some: { method } } }),
    ...((from || to) && { createdAt: { ...(from && { gte: from }), ...(to && { lt: to }) } }),
  };
}

export default class SaleRepo {
  static async findById(id: string, db: Db = prisma): Promise<SaleDetail | null> {
    return db.sale.findUnique({ where: { id }, include: saleDetail });
  }

  static async findByReceiptNo(receiptNo: number): Promise<SaleDetail | null> {
    return prisma.sale.findFirst({ where: { receiptNo }, include: saleDetail });
  }

  static async findByClientRequestId(clientRequestId: string): Promise<SaleDetail | null> {
    return prisma.sale.findFirst({ where: { clientRequestId }, include: saleDetail });
  }

  /** What checkout needs to know about each variant being sold, with the modifiers its product offers. */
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
        product: {
          select: {
            name: true,
            status: true,
            modifierGroups: {
              orderBy: { sortOrder: "asc" },
              select: {
                group: {
                  select: {
                    id: true,
                    name: true,
                    minSelect: true,
                    maxSelect: true,
                    status: true,
                    modifiers: {
                      where: { status: "ACTIVE" },
                      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
                      select: {
                        id: true,
                        name: true,
                        priceDelta: true,
                        costDelta: true,
                        variantId: true,
                        stockQuantity: true,
                        variant: {
                          select: {
                            name: true,
                            cost: true,
                            trackStock: true,
                            unit: { select: unitFields },
                            product: { select: { name: true } },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });
  }

  /** Which of these variants have their stock tracked: only those go back on the shelf. */
  static async findTrackedIds(ids: string[]) {
    const rows = await prisma.productVariant.findMany({
      where: { id: { in: ids }, trackStock: true },
      select: { id: true },
    });
    return new Set(rows.map((r) => r.id));
  }

  static async listPaginated({ page, pageSize, ...filters }: { page: number; pageSize: number } & SaleFilters) {
    const where = saleWhere(filters);

    const [items, total] = await prisma.$transaction([
      prisma.sale.findMany({
        where,
        orderBy: { receiptNo: "desc" },
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: {
          cashier: { select: { id: true, name: true } },
          customer: { select: { id: true, name: true } },
          location: { select: { id: true, name: true } },
          payments: { select: { method: true } },
          _count: { select: { items: true } },
        },
      }),
      prisma.sale.count({ where }),
    ]);

    return { items, total };
  }

  /**
   * Totals for every sale matching the filters, for the Sales page's summary.
   * Voided sales are only counted: they never took money. Refunds are summed
   * over the sales that weren't voided.
   */
  static async summary(filters: SaleFilters) {
    const where = saleWhere(filters);
    const kept: Prisma.SaleWhereInput = { AND: [where, { status: { not: "VOIDED" } }] };

    const [byStatus, refunds] = await Promise.all([
      prisma.sale.groupBy({ by: ["status"], where, _count: { _all: true }, _sum: { total: true } }),
      prisma.refund.aggregate({ where: { sale: kept }, _sum: { amount: true }, _count: { _all: true } }),
    ]);

    return { byStatus, refunded: refunds._sum.amount ?? 0, refunds: refunds._count._all };
  }

  /** Every sale matching the filters, newest first, with what an export needs. At most `limit`. */
  static async exportRows(filters: SaleFilters, limit: number) {
    return prisma.sale.findMany({
      where: saleWhere(filters),
      orderBy: { receiptNo: "desc" },
      take: limit,
      select: {
        receiptNo: true,
        createdAt: true,
        status: true,
        subtotal: true,
        discountTotal: true,
        vatAmount: true,
        total: true,
        cashier: { select: { name: true } },
        customer: { select: { name: true } },
        location: { select: { name: true } },
        payments: { select: { method: true } },
        refunds: { select: { amount: true } },
        _count: { select: { items: true } },
      },
    });
  }

  /** Holds the sale until the transaction ends, so a void and a refund can't overlap. */
  static async lock(db: Db, id: string) {
    await db.$queryRaw`SELECT "id" FROM "Sale" WHERE "id" = ${id} AND "businessId" = ${TenantContext.businessId()} FOR UPDATE`;
  }

  /** Takes the business's next receipt number: call it inside the sale's transaction. */
  static async create(db: Db, data: Omit<Prisma.SaleUncheckedCreateInput, "receiptNo">) {
    return db.sale.create({ data: { ...data, receiptNo: await CounterRepo.next(db, "RECEIPT") } });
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

  /** One page of returns (refunds) across sales, newest first, with the totals for every match. */
  static async listReturns({ page, pageSize, ...filters }: { page: number; pageSize: number } & ReturnFilters) {
    const where = returnWhere(filters);
    const [items, total, sums, byDisposition] = await prisma.$transaction([
      prisma.refund.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: {
          createdBy: { select: { id: true, name: true } },
          sale: {
            select: {
              id: true,
              receiptNo: true,
              cashier: { select: { id: true, name: true } },
              customer: { select: { id: true, name: true } },
              location: { select: { id: true, name: true } },
            },
          },
          items: {
            include: {
              saleItem: {
                select: {
                  productName: true,
                  variantName: true,
                  unitSymbol: true,
                  unitPrecision: true,
                  sortOrder: true,
                },
              },
            },
          },
        },
      }),
      prisma.refund.count({ where }),
      prisma.refund.aggregate({ where, _sum: { amount: true } }),
      prisma.refundItem.groupBy({
        by: ["disposition"],
        where: { refund: where },
        orderBy: { disposition: "asc" },
        _sum: { quantity: true },
      }),
    ]);
    return { items, total, amount: sums._sum.amount ?? 0, byDisposition };
  }
}

/** What the returns list can be narrowed to. Dates are when the refund was made; `to` is exclusive. */
export type ReturnFilters = {
  from?: Date;
  to?: Date;
  /** Who rang up the sale. */
  cashierId?: string;
  /** Who processed the return. */
  processedById?: string;
  reasonCode?: RefundReason;
  /** Returns with at least one line handled this way. */
  disposition?: ReturnDisposition;
  locationId?: string;
  customerId?: string;
  receiptNo?: number;
};

function returnWhere(f: ReturnFilters): Prisma.RefundWhereInput {
  return {
    createdById: f.processedById,
    reasonCode: f.reasonCode,
    ...(f.disposition && { items: { some: { disposition: f.disposition } } }),
    ...((f.from || f.to) && { createdAt: { ...(f.from && { gte: f.from }), ...(f.to && { lt: f.to }) } }),
    sale: { cashierId: f.cashierId, locationId: f.locationId, customerId: f.customerId, receiptNo: f.receiptNo },
  };
}
