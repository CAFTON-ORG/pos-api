import prisma from "../utils/prisma";
import PaginationUtil, { Page } from "../utils/pagination.util";
import { Prisma, type CatalogStatus, type LocationType } from "../generated/prisma/client";

type Db = Prisma.TransactionClient | typeof prisma;

export type LocationInput = {
  name?: string;
  code?: string | null;
  type?: LocationType;
  address?: string | null;
  phone?: string | null;
};

const withStaffCount = { _count: { select: { users: true } } };

export default class StockLocationRepo {
  /** The default location: where a sale or stock change goes when none is named. Created by the seed script. */
  static async findDefault(db: Db = prisma) {
    const location = await db.stockLocation.findFirst({ where: { isDefault: true } });
    if (!location) throw new Error("No default stock location. Run `yarn db:seed`.");
    return location;
  }

  static async findById(id: string, db: Db = prisma) {
    return db.stockLocation.findUnique({ where: { id }, include: withStaffCount });
  }

  /** Case-insensitive, so "Main store" and "main store" can't both exist. */
  static async findByName(name: string) {
    return prisma.stockLocation.findFirst({ where: { name: { equals: name, mode: "insensitive" } } });
  }

  static async findByCode(code: string) {
    return prisma.stockLocation.findUnique({ where: { code } });
  }

  /** The default first, then by name. `ids` limits the list to the locations someone works at. */
  static async listPaginated({
    status,
    search,
    ids,
    ...page
  }: { status: CatalogStatus; search?: string; ids?: string[] } & Page) {
    const where: Prisma.StockLocationWhereInput = {
      status,
      ...(ids && { id: { in: ids } }),
      ...(search && {
        OR: [
          { name: { contains: search, mode: "insensitive" } },
          { code: { contains: search, mode: "insensitive" } },
          { address: { contains: search, mode: "insensitive" } },
        ],
      }),
    };
    const [items, total] = await prisma.$transaction([
      prisma.stockLocation.findMany({
        where,
        include: withStaffCount,
        orderBy: [{ isDefault: "desc" }, { name: "asc" }, { id: "asc" }],
        skip: PaginationUtil.offset(page),
        take: page.pageSize,
      }),
      prisma.stockLocation.count({ where }),
    ]);
    return { items, total };
  }

  /** How many tracked items have stock at each location, and what it's worth (centavos; nothing for stock below zero). */
  static async stockTotals(ids: string[]) {
    if (ids.length === 0) return new Map<string, { stockedItems: number; stockValue: number }>();
    const rows = await prisma.$queryRaw<{ locationId: string; items: bigint; value: Prisma.Decimal }[]>`
      SELECT "sl"."locationId",
             COUNT(*) FILTER (WHERE "sl"."quantity" > 0) AS "items",
             COALESCE(SUM(CASE WHEN "v"."cost" IS NULL OR "sl"."quantity" <= 0 THEN 0
                               ELSE ROUND("sl"."quantity" * "v"."cost") END), 0) AS "value"
      FROM "StockLevel" "sl"
      JOIN "ProductVariant" "v" ON "v"."id" = "sl"."variantId"
      WHERE "sl"."locationId" IN (${Prisma.join(ids)}) AND "v"."trackStock" = true
      GROUP BY "sl"."locationId"`;
    return new Map(rows.map((r) => [r.locationId, { stockedItems: Number(r.items), stockValue: Number(r.value) }]));
  }

  /** Items with any stock (or stock below zero) at the location: why it can't be archived yet. */
  static async countNonZeroLevels(id: string) {
    return prisma.stockLevel.count({ where: { locationId: id, quantity: { not: 0 } } });
  }

  static async create(data: LocationInput & { name: string }) {
    return prisma.stockLocation.create({ data, include: withStaffCount });
  }

  static async update(id: string, data: LocationInput & { status?: CatalogStatus }) {
    return prisma.stockLocation.update({ where: { id }, data, include: withStaffCount });
  }

  /** Makes this the one default location. */
  static async makeDefault(id: string) {
    await prisma.$transaction([
      prisma.stockLocation.updateMany({ where: { isDefault: true, id: { not: id } }, data: { isDefault: false } }),
      prisma.stockLocation.update({ where: { id }, data: { isDefault: true } }),
    ]);
  }

  /** The locations an employee was assigned to. Empty means the default location only. */
  static async assignedIds(userId: string) {
    const rows = await prisma.userLocation.findMany({ where: { userId }, select: { locationId: true } });
    return rows.map((r) => r.locationId);
  }

  static async findManyByIds(ids: string[]) {
    return prisma.stockLocation.findMany({ where: { id: { in: ids } } });
  }

  /** Replaces an employee's assigned locations. */
  static async setAssigned(userId: string, locationIds: string[]) {
    await prisma.$transaction([
      prisma.userLocation.deleteMany({ where: { userId } }),
      prisma.userLocation.createMany({ data: locationIds.map((locationId) => ({ userId, locationId })) }),
    ]);
  }
}
