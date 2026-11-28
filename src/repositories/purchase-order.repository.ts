import prisma from "../utils/prisma";
import TenantContext from "../utils/tenant-context";
import CounterRepo from "./counter.repository";
import PaginationUtil, { Page } from "../utils/pagination.util";
import type { Prisma, PurchaseOrderStatus } from "../generated/prisma/client";

type Db = Prisma.TransactionClient | typeof prisma;

const person = { select: { id: true, name: true } } as const;

const orderInclude = {
  supplier: { select: { id: true, name: true, code: true } },
  location: { select: { id: true, name: true } },
  createdBy: person,
  orderedBy: person,
  closedBy: person,
  items: { orderBy: { sortOrder: "asc" } },
  receipts: {
    where: { status: { not: "CANCELLED" } },
    select: { id: true, number: true, status: true, receivedAt: true },
    orderBy: { number: "asc" },
  },
} satisfies Prisma.PurchaseOrderInclude;

export type OrderDetail = Prisma.PurchaseOrderGetPayload<{ include: typeof orderInclude }>;

export type OrderLine = {
  variantId: string;
  productName: string;
  variantName: string;
  sku: string | null;
  unitSymbol: string;
  unitPrecision: number;
  quantityOrdered: Prisma.Decimal;
  unitCost: number | null;
  lineTotal: number | null;
};

/** Still waiting on the supplier: ordered, and not everything has arrived. */
export const OPEN_ORDER_STATUSES: PurchaseOrderStatus[] = ["ORDERED", "PARTIALLY_RECEIVED"];

export type OrderFilters = {
  status?: PurchaseOrderStatus;
  supplierId?: string;
  locationId?: string;
  /** An employee's locations; undefined for everywhere. */
  locationIds?: string[];
  /** Only orders still waiting on goods. */
  outstanding?: boolean;
  /** A PO number: "PO-000012", "12". */
  number?: number;
  /** By order date; `to` exclusive. */
  from?: Date;
  to?: Date;
};

export default class PurchaseOrderRepo {
  static async findById(id: string, db: Db = prisma): Promise<OrderDetail | null> {
    return db.purchaseOrder.findUnique({ where: { id }, include: orderInclude });
  }

  /** Holds the order until the transaction ends, so two receipts or status changes can't race. */
  static async lock(db: Db, id: string) {
    await db.$queryRaw`SELECT "id" FROM "PurchaseOrder" WHERE "id" = ${id} AND "businessId" = ${TenantContext.businessId()} FOR UPDATE`;
  }

  static async listPaginated(f: OrderFilters & Page) {
    const where: Prisma.PurchaseOrderWhereInput = {
      AND: [
        f.status ? { status: f.status } : {},
        f.outstanding ? { status: { in: OPEN_ORDER_STATUSES } } : {},
        f.supplierId ? { supplierId: f.supplierId } : {},
        f.locationId ? { locationId: f.locationId } : {},
        f.locationIds ? { locationId: { in: f.locationIds } } : {},
        f.number !== undefined ? { number: f.number } : {},
        f.from || f.to ? { orderDate: { ...(f.from && { gte: f.from }), ...(f.to && { lt: f.to }) } } : {},
      ],
    };
    const [items, total] = await prisma.$transaction([
      prisma.purchaseOrder.findMany({
        where,
        include: orderInclude,
        orderBy: [{ number: "desc" }],
        skip: PaginationUtil.offset(f),
        take: f.pageSize,
      }),
      prisma.purchaseOrder.count({ where }),
    ]);
    return { items, total };
  }

  static async create(data: {
    supplierId: string;
    locationId: string;
    orderDate?: Date;
    expectedDate: Date | null;
    notes: string | null;
    createdById: string;
    lines: OrderLine[];
  }) {
    const { lines, ...order } = data;
    const created = await prisma.$transaction(async (tx) =>
      tx.purchaseOrder.create({
        data: {
          ...order,
          number: await CounterRepo.next(tx, "PURCHASE_ORDER"),
          subtotal: subtotalOf(lines),
          items: { create: lines.map((l, i) => ({ ...l, sortOrder: i })) },
        },
      }),
    );
    return (await this.findById(created.id))!;
  }

  /** A draft's new details, and its lines when given (replacing the old ones). */
  static async replaceDraft(
    id: string,
    data: {
      supplierId?: string;
      locationId?: string;
      orderDate?: Date;
      expectedDate?: Date | null;
      notes?: string | null;
      lines?: OrderLine[];
    },
  ) {
    const { lines, ...fields } = data;
    await prisma.$transaction(async (tx) => {
      await tx.purchaseOrder.update({
        where: { id },
        data: { ...fields, ...(lines && { subtotal: subtotalOf(lines) }) },
      });
      if (lines) {
        await tx.purchaseOrderItem.deleteMany({ where: { purchaseOrderId: id } });
        await tx.purchaseOrderItem.createMany({
          data: lines.map((l, i) => ({ ...l, purchaseOrderId: id, sortOrder: i })),
        });
      }
    });
    return (await this.findById(id))!;
  }

  static async update(db: Db, id: string, data: Prisma.PurchaseOrderUncheckedUpdateInput) {
    await db.purchaseOrder.update({ where: { id }, data });
  }

  static async updateItem(db: Db, id: string, data: Prisma.PurchaseOrderItemUncheckedUpdateInput) {
    await db.purchaseOrderItem.update({ where: { id }, data });
  }

  /** The supplier invoices and purchase returns that point at this order, for its detail. */
  static async links(id: string) {
    const [invoices, returns] = await Promise.all([
      prisma.supplierInvoice.findMany({
        where: { items: { some: { purchaseOrderItem: { purchaseOrderId: id } } } },
        select: { id: true, invoiceNo: true, status: true, total: true },
        orderBy: { invoiceDate: "asc" },
      }),
      prisma.purchaseReturn.findMany({
        where: { goodsReceipt: { purchaseOrderId: id }, status: { not: "CANCELLED" } },
        select: { id: true, number: true, status: true },
        orderBy: { number: "asc" },
      }),
    ]);
    return { invoices, returns };
  }

  /** How many orders each supplier is still waiting on. */
  static async countOpen(supplierId: string) {
    return prisma.purchaseOrder.count({ where: { supplierId, status: { in: OPEN_ORDER_STATUSES } } });
  }
}

const subtotalOf = (lines: OrderLine[]) => lines.reduce((sum, l) => sum + (l.lineTotal ?? 0), 0);
