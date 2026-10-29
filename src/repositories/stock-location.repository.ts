import prisma from "../utils/prisma";
import type { Prisma } from "../generated/prisma/client";

type Db = Prisma.TransactionClient | typeof prisma;

export default class StockLocationRepo {
  /** The store's one location. Created by the seed script. */
  static async findDefault(db: Db = prisma) {
    const location = await db.stockLocation.findFirst({ where: { isDefault: true } });
    if (!location) throw new Error("No default stock location. Run `yarn db:seed`.");
    return location;
  }
}
