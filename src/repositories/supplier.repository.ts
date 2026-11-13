import prisma from "../utils/prisma";
import PaginationUtil, { Page } from "../utils/pagination.util";
import type { CatalogStatus, Prisma } from "../generated/prisma/client";

export const SUPPLIER_SORTS = ["name", "created"] as const;
export type SupplierSort = (typeof SUPPLIER_SORTS)[number];

export type SupplierInput = {
  code?: string | null;
  name?: string;
  contactName?: string | null;
  email?: string | null;
  phone?: string | null;
  address?: string | null;
  tin?: string | null;
  paymentTermsDays?: number | null;
  notes?: string | null;
};

export default class SupplierRepo {
  static async listPaginated({
    status,
    search,
    sort,
    dir,
    ...page
  }: { status: CatalogStatus; search?: string; sort: SupplierSort; dir: "asc" | "desc" } & Page) {
    const where: Prisma.SupplierWhereInput = {
      status,
      ...(search && {
        OR: [
          { name: { contains: search, mode: "insensitive" } },
          { code: { contains: search, mode: "insensitive" } },
          { contactName: { contains: search, mode: "insensitive" } },
          { email: { contains: search, mode: "insensitive" } },
          { phone: { contains: search } },
        ],
      }),
    };
    const orderBy: Prisma.SupplierOrderByWithRelationInput[] =
      sort === "created" ? [{ createdAt: dir }, { id: dir }] : [{ name: dir }, { id: "asc" }];
    const [items, total] = await prisma.$transaction([
      prisma.supplier.findMany({ where, orderBy, skip: PaginationUtil.offset(page), take: page.pageSize }),
      prisma.supplier.count({ where }),
    ]);
    return { items, total };
  }

  static async findById(id: string) {
    return prisma.supplier.findUnique({ where: { id } });
  }

  /** Case-insensitive, so "ABC Trading" and "abc trading" can't both exist. */
  static async findByName(name: string) {
    return prisma.supplier.findFirst({ where: { name: { equals: name, mode: "insensitive" } } });
  }

  static async findByCode(code: string) {
    return prisma.supplier.findUnique({ where: { code } });
  }

  static async create(data: SupplierInput & { name: string }) {
    return prisma.supplier.create({ data });
  }

  static async update(id: string, data: SupplierInput & { status?: CatalogStatus }) {
    return prisma.supplier.update({ where: { id }, data });
  }
}
