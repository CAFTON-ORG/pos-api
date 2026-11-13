import prisma from "../utils/prisma";
import { unitFields } from "./unit.repository";
import type { CatalogStatus, Prisma } from "../generated/prisma/client";

type Db = Prisma.TransactionClient | typeof prisma;

export const modifierGroupDetail = {
  modifiers: {
    orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
    include: {
      variant: { select: { id: true, name: true, unit: { select: unitFields }, product: { select: { name: true } } } },
    },
  },
  _count: { select: { products: true } },
} satisfies Prisma.ModifierGroupInclude;

export type ModifierGroupDetail = Prisma.ModifierGroupGetPayload<{ include: typeof modifierGroupDetail }>;

export type ModifierFields = {
  name: string;
  priceDelta: number;
  costDelta?: number | null;
  variantId: string | null;
  stockQuantity: Prisma.Decimal;
  sortOrder: number;
};

export default class ModifierRepo {
  static async findById(id: string, db: Db = prisma): Promise<ModifierGroupDetail | null> {
    return db.modifierGroup.findUnique({ where: { id }, include: modifierGroupDetail });
  }

  static async list(params: { status: CatalogStatus; search?: string }) {
    return prisma.modifierGroup.findMany({
      where: {
        status: params.status,
        ...(params.search && { name: { contains: params.search, mode: "insensitive" } }),
      },
      orderBy: [{ name: "asc" }, { id: "asc" }],
      include: modifierGroupDetail,
    });
  }

  static async findByIds(ids: string[]) {
    return prisma.modifierGroup.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true, status: true },
    });
  }

  static async createGroup(db: Db, data: { name: string; minSelect: number; maxSelect: number }) {
    return db.modifierGroup.create({ data });
  }

  static async updateGroup(db: Db, id: string, data: Prisma.ModifierGroupUncheckedUpdateInput) {
    return db.modifierGroup.update({ where: { id }, data });
  }

  static async createModifier(db: Db, data: ModifierFields & { groupId: string }) {
    return db.modifier.create({ data });
  }

  static async updateModifier(db: Db, id: string, data: ModifierFields & { status: CatalogStatus }) {
    return db.modifier.update({ where: { id }, data });
  }

  /** Modifiers left out of a save stop being offered (archived, never deleted: sales point at them). */
  static async archiveModifiersExcept(db: Db, groupId: string, keepIds: string[]) {
    await db.modifier.updateMany({
      where: { groupId, id: { notIn: keepIds }, status: "ACTIVE" },
      data: { status: "ARCHIVED" },
    });
  }

  /** Replaces the groups a product offers with these, in this order. */
  static async setProductGroups(db: Db, productId: string, groupIds: string[]) {
    await db.productModifierGroup.deleteMany({ where: { productId } });
    if (groupIds.length > 0) {
      await db.productModifierGroup.createMany({
        data: groupIds.map((groupId, sortOrder) => ({ productId, groupId, sortOrder })),
      });
    }
  }
}
