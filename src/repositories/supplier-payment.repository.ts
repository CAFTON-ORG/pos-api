import prisma from "../utils/prisma";
import TenantContext from "../utils/tenant-context";
import CounterRepo from "./counter.repository";
import PaginationUtil, { Page } from "../utils/pagination.util";
import type { Prisma, SupplierPaymentMethod } from "../generated/prisma/client";

type Db = Prisma.TransactionClient | typeof prisma;

const person = { select: { id: true, name: true } } as const;

const paymentInclude = {
  supplier: { select: { id: true, name: true, code: true } },
  createdBy: person,
  voidedBy: person,
  allocations: {
    include: { invoice: { select: { id: true, invoiceNo: true, total: true, status: true } } },
    orderBy: { invoice: { dueDate: "asc" } },
  },
} satisfies Prisma.SupplierPaymentInclude;

export type PaymentDetail = Prisma.SupplierPaymentGetPayload<{ include: typeof paymentInclude }>;

export type PaymentFilters = {
  supplierId?: string;
  method?: SupplierPaymentMethod;
  /** By when it was paid; `to` exclusive. */
  from?: Date;
  to?: Date;
  /** Voided payments are listed only when asked for. */
  includeVoided?: boolean;
};

export default class SupplierPaymentRepo {
  static async findById(id: string, db: Db = prisma): Promise<PaymentDetail | null> {
    return db.supplierPayment.findUnique({ where: { id }, include: paymentInclude });
  }

  static async lock(db: Db, id: string) {
    await db.$queryRaw`SELECT "id" FROM "SupplierPayment" WHERE "id" = ${id} AND "businessId" = ${TenantContext.businessId()} FOR UPDATE`;
  }

  static async listPaginated(f: PaymentFilters & Page) {
    const where: Prisma.SupplierPaymentWhereInput = {
      AND: [
        f.supplierId ? { supplierId: f.supplierId } : {},
        f.method ? { method: f.method } : {},
        f.includeVoided ? {} : { voidedAt: null },
        f.from || f.to ? { paidAt: { ...(f.from && { gte: f.from }), ...(f.to && { lt: f.to }) } } : {},
      ],
    };
    const [items, total] = await prisma.$transaction([
      prisma.supplierPayment.findMany({
        where,
        include: paymentInclude,
        orderBy: [{ paidAt: "desc" }, { number: "desc" }],
        skip: PaginationUtil.offset(f),
        take: f.pageSize,
      }),
      prisma.supplierPayment.count({ where }),
    ]);
    return { items, total };
  }

  static async create(
    db: Db,
    data: Omit<Prisma.SupplierPaymentUncheckedCreateInput, "allocations" | "number"> & {
      allocations: { invoiceId: string; amount: number }[];
    },
  ) {
    const { allocations, ...payment } = data;
    return db.supplierPayment.create({
      data: { ...payment, number: await CounterRepo.next(db, "SUPPLIER_PAYMENT"), allocations: { create: allocations } },
    });
  }

  static async update(db: Db, id: string, data: Prisma.SupplierPaymentUncheckedUpdateInput) {
    await db.supplierPayment.update({ where: { id }, data });
  }
}
