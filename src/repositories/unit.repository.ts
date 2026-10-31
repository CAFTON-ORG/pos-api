import prisma from "../utils/prisma";

export const unitFields = { id: true, name: true, symbol: true, precision: true } as const;

export default class UnitRepo {
  static async list() {
    return prisma.unit.findMany({ select: unitFields, orderBy: { name: "asc" } });
  }

  static async findManyByIds(ids: string[]) {
    return prisma.unit.findMany({ where: { id: { in: ids } }, select: unitFields });
  }
}
