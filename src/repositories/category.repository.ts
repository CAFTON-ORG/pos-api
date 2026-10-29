import prisma from "../utils/prisma";
import PaginationUtil, { Page } from "../utils/pagination.util";
import type { CatalogStatus } from "../generated/prisma/client";

// productCount only counts active products: archived ones don't show anywhere.
const withActiveProductCount = {
  _count: { select: { products: { where: { status: "ACTIVE" as const } } } },
};

export default class CategoryRepo {
  static async listPaginated({ status, search, ...page }: { status: CatalogStatus; search?: string } & Page) {
    const where = { status, ...(search && { name: { contains: search, mode: "insensitive" as const } }) };
    const [items, total] = await prisma.$transaction([
      prisma.category.findMany({
        where,
        include: withActiveProductCount,
        orderBy: [{ name: "asc" }, { id: "asc" }],
        skip: PaginationUtil.offset(page),
        take: page.pageSize,
      }),
      prisma.category.count({ where }),
    ]);
    return { items, total };
  }

  static async findById(id: string) {
    return prisma.category.findUnique({ where: { id }, include: withActiveProductCount });
  }

  /** Case-insensitive, so "Drinks" and "drinks" can't both exist. */
  static async findByName(name: string) {
    return prisma.category.findFirst({ where: { name: { equals: name, mode: "insensitive" } } });
  }

  static async create(name: string) {
    return prisma.category.create({ data: { name }, include: withActiveProductCount });
  }

  static async update(id: string, data: { name?: string; status?: CatalogStatus }) {
    return prisma.category.update({ where: { id }, data, include: withActiveProductCount });
  }
}
