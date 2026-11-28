import prisma from "../utils/prisma";
import TenantContext from "../utils/tenant-context";
import PaginationUtil, { Page } from "../utils/pagination.util";
import type { InvoiceMatchStatus, Prisma, SupplierInvoiceStatus } from "../generated/prisma/client";

type Db = Prisma.TransactionClient | typeof prisma;

const person = { select: { id: true, name: true } } as const;

const invoiceInclude = {
  supplier: { select: { id: true, name: true, code: true, paymentTermsDays: true } },
  createdBy: person,
  voidedBy: person,
  items: {
    orderBy: { sortOrder: "asc" },
    include: {
      variant: { select: { unit: { select: { symbol: true, precision: true } } } },
      purchaseOrderItem: { select: { purchaseOrder: { select: { id: true, number: true } } } },
      goodsReceiptItem: { select: { goodsReceipt: { select: { id: true, number: true } } } },
    },
  },
  allocations: {
    include: { payment: { select: { id: true, number: true, paidAt: true, method: true, voidedAt: true } } },
    orderBy: { payment: { paidAt: "asc" } },
  },
  credits: {
    where: { status: "SETTLED", settlement: "CREDIT" },
    select: { id: true, number: true, creditAmount: true, settledAt: true },
    orderBy: { settledAt: "asc" },
  },
} satisfies Prisma.SupplierInvoiceInclude;

export type InvoiceDetail = Prisma.SupplierInvoiceGetPayload<{ include: typeof invoiceInclude }>;

export type InvoiceLine = {
  variantId: string | null;
  purchaseOrderItemId: string | null;
  goodsReceiptItemId: string | null;
  description: string;
  quantity: Prisma.Decimal;
  unitCost: number;
  lineTotal: number;
  matchStatus: InvoiceMatchStatus | null;
};

/** Still owing something. */
export const OPEN_INVOICE_STATUSES: SupplierInvoiceStatus[] = ["UNPAID", "PARTIALLY_PAID"];

export type InvoiceFilters = {
  supplierId?: string;
  status?: SupplierInvoiceStatus;
  /** Only invoices still owing something. */
  open?: boolean;
  /** Open and past due as of `today`. */
  overdue?: boolean;
  /** Open and due before this moment. */
  dueBefore?: Date;
  search?: string;
  today: Date;
};

export default class SupplierInvoiceRepo {
  static async findById(id: string, db: Db = prisma): Promise<InvoiceDetail | null> {
    return db.supplierInvoice.findUnique({ where: { id }, include: invoiceInclude });
  }

  static async findByNumber(supplierId: string, invoiceNo: string) {
    return prisma.supplierInvoice.findUnique({ where: { supplierId_invoiceNo: { supplierId, invoiceNo } } });
  }

  /** Holds invoices until the transaction ends, in id order, so concurrent payments queue up. */
  static async lock(db: Db, ids: string[]) {
    for (const id of [...ids].sort()) {
      await db.$queryRaw`SELECT "id" FROM "SupplierInvoice" WHERE "id" = ${id} AND "businessId" = ${TenantContext.businessId()} FOR UPDATE`;
    }
  }

  static async listPaginated(f: InvoiceFilters & Page) {
    const open = { status: { in: OPEN_INVOICE_STATUSES } };
    const where: Prisma.SupplierInvoiceWhereInput = {
      AND: [
        f.supplierId ? { supplierId: f.supplierId } : {},
        f.status ? { status: f.status } : {},
        f.open ? open : {},
        f.overdue ? { ...open, dueDate: { lt: f.today } } : {},
        f.dueBefore ? { ...open, dueDate: { lt: f.dueBefore } } : {},
        f.search ? { invoiceNo: { contains: f.search, mode: "insensitive" } } : {},
      ],
    };
    // Asking what's due: soonest first. Otherwise newest first.
    const orderBy: Prisma.SupplierInvoiceOrderByWithRelationInput[] =
      f.open || f.overdue || f.dueBefore
        ? [{ dueDate: "asc" }, { id: "asc" }]
        : [{ invoiceDate: "desc" }, { createdAt: "desc" }];
    const [items, total] = await prisma.$transaction([
      prisma.supplierInvoice.findMany({
        where,
        include: invoiceInclude,
        orderBy,
        skip: PaginationUtil.offset(f),
        take: f.pageSize,
      }),
      prisma.supplierInvoice.count({ where }),
    ]);
    return { items, total };
  }

  static async create(data: Omit<Prisma.SupplierInvoiceUncheckedCreateInput, "items"> & { lines: InvoiceLine[] }) {
    const { lines, ...invoice } = data;
    const created = await prisma.supplierInvoice.create({
      data: { ...invoice, items: { create: lines.map((l, i) => ({ ...l, sortOrder: i })) } },
    });
    return (await this.findById(created.id))!;
  }

  static async replace(id: string, data: Prisma.SupplierInvoiceUncheckedUpdateInput, lines?: InvoiceLine[]) {
    await prisma.$transaction(async (tx) => {
      await tx.supplierInvoice.update({ where: { id }, data });
      if (lines) {
        await tx.supplierInvoiceItem.deleteMany({ where: { invoiceId: id } });
        await tx.supplierInvoiceItem.createMany({ data: lines.map((l, i) => ({ ...l, invoiceId: id, sortOrder: i })) });
      }
    });
    return (await this.findById(id))!;
  }

  static async update(db: Db, id: string, data: Prisma.SupplierInvoiceUncheckedUpdateInput) {
    await db.supplierInvoice.update({ where: { id }, data });
  }

  /** Order and receipt lines an invoice line may point at, with what they say was ordered, accepted and paid per unit. */
  static async findOrderItems(ids: string[]) {
    return prisma.purchaseOrderItem.findMany({
      where: { id: { in: ids } },
      include: { purchaseOrder: { select: { supplierId: true, number: true } } },
    });
  }

  static async findReceiptItems(ids: string[]) {
    return prisma.goodsReceiptItem.findMany({
      where: { id: { in: ids } },
      include: {
        goodsReceipt: { select: { supplierId: true, number: true, status: true } },
        purchaseOrderItem: { select: { unitCost: true } },
        variant: { select: { name: true, product: { select: { name: true } } } },
      },
    });
  }

  /**
   * What the store owes a supplier: every open invoice's balance, less credits
   * from purchase returns not applied to a particular invoice.
   */
  static async outstanding(supplierId: string) {
    const [invoices, credits] = await Promise.all([
      prisma.supplierInvoice.aggregate({
        where: { supplierId, status: { in: OPEN_INVOICE_STATUSES } },
        _sum: { total: true, amountPaid: true, amountCredited: true },
      }),
      prisma.purchaseReturn.aggregate({
        where: { supplierId, status: "SETTLED", settlement: "CREDIT", invoiceId: null },
        _sum: { creditAmount: true },
      }),
    ]);
    const owed = (invoices._sum.total ?? 0) - (invoices._sum.amountPaid ?? 0) - (invoices._sum.amountCredited ?? 0);
    return { owed, unappliedCredit: credits._sum.creditAmount ?? 0 };
  }
}
