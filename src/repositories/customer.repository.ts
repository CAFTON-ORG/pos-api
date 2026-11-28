import prisma from "../utils/prisma";
import TenantContext from "../utils/tenant-context";
import PaginationUtil, { Page } from "../utils/pagination.util";
import { Prisma, type CatalogStatus } from "../generated/prisma/client";

export const CUSTOMER_SORTS = ["name", "created"] as const;
export type CustomerSort = (typeof CUSTOMER_SORTS)[number];

export type CustomerInput = {
  name?: string;
  phone?: string | null;
  email?: string | null;
  address?: string | null;
  tin?: string | null;
  notes?: string | null;
};

export type CustomerStats = { visits: number; spent: number; lastPurchaseAt: Date | null };

export default class CustomerRepo {
  static async listPaginated({
    status,
    search,
    sort,
    dir,
    ...page
  }: { status: CatalogStatus; search?: string; sort: CustomerSort; dir: "asc" | "desc" } & Page) {
    const where: Prisma.CustomerWhereInput = {
      status,
      ...(search && {
        OR: [
          { name: { contains: search, mode: "insensitive" } },
          { phone: { contains: search.replace(/[\s().-]/g, "") } },
          { email: { contains: search, mode: "insensitive" } },
        ],
      }),
    };
    const orderBy: Prisma.CustomerOrderByWithRelationInput[] =
      sort === "created" ? [{ createdAt: dir }, { id: dir }] : [{ name: dir }, { id: "asc" }];
    const [items, total] = await prisma.$transaction([
      prisma.customer.findMany({ where, orderBy, skip: PaginationUtil.offset(page), take: page.pageSize }),
      prisma.customer.count({ where }),
    ]);
    return { items, total };
  }

  static async findById(id: string) {
    return prisma.customer.findUnique({ where: { id } });
  }

  static async findByPhone(phone: string) {
    return prisma.customer.findFirst({ where: { phone } });
  }

  static async findByEmail(email: string) {
    return prisma.customer.findFirst({ where: { email } });
  }

  static async create(data: CustomerInput & { name: string; createdById: string }) {
    return prisma.customer.create({ data });
  }

  static async update(id: string, data: CustomerInput & { status?: CatalogStatus }) {
    return prisma.customer.update({ where: { id }, data });
  }

  /**
   * Visits, money spent and last purchase per customer. Voided sales don't
   * count; refunds come off what was spent. Money is centavos.
   */
  static async stats(ids: string[]): Promise<Map<string, CustomerStats>> {
    if (ids.length === 0) return new Map();
    const rows = await prisma.$queryRaw<{ customerId: string; visits: bigint; spent: Prisma.Decimal; last: Date }[]>`
      SELECT "s"."customerId",
             COUNT(*) AS "visits",
             COALESCE(SUM("s"."total" - COALESCE("r"."refunded", 0)), 0) AS "spent",
             MAX("s"."createdAt") AS "last"
      FROM "Sale" "s"
      LEFT JOIN (SELECT "saleId", SUM("amount") AS "refunded" FROM "Refund" WHERE "businessId" = ${TenantContext.businessId()} GROUP BY "saleId") "r"
        ON "r"."saleId" = "s"."id"
      WHERE "s"."businessId" = ${TenantContext.businessId()} AND "s"."customerId" IN (${Prisma.join(ids)}) AND "s"."status" <> 'VOIDED'
      GROUP BY "s"."customerId"`;
    return new Map(
      rows.map((r) => [r.customerId, { visits: Number(r.visits), spent: Number(r.spent), lastPurchaseAt: r.last }]),
    );
  }

  /** Their latest sales, newest first, for the customer's detail. */
  static async recentSales(customerId: string, take: number) {
    return prisma.sale.findMany({
      where: { customerId },
      orderBy: { receiptNo: "desc" },
      take,
      select: { id: true, receiptNo: true, status: true, total: true, createdAt: true },
    });
  }
}
