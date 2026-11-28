import prisma from "../utils/prisma";
import TenantContext from "../utils/tenant-context";
import { Prisma, type StockMovementType, type StockReasonCode } from "../generated/prisma/client";
import NotificationService from "../services/notification.service";

type Db = Prisma.TransactionClient | typeof prisma;

/**
 * StockLevel and StockMovement always change together: call these inside one
 * transaction so the level always equals the last movement's balance.
 */
export default class StockRepo {
  static async createLevel(db: Db, variantId: string, locationId: string, quantity: Prisma.Decimal) {
    return db.stockLevel.create({ data: { variantId, locationId, quantity } });
  }

  /** Adds a zero level when a variant starts being tracked; keeps an existing one as is. */
  static async ensureLevel(db: Db, variantId: string, locationId: string) {
    return db.stockLevel.upsert({
      where: { variantId_locationId: { variantId, locationId } },
      create: { variantId, locationId, quantity: 0 },
      update: {},
    });
  }

  /**
   * Locks the variant's stock row until the transaction ends and returns what's
   * on hand. A second sale or adjustment of the same item waits here instead
   * of reading a quantity that is about to change.
   */
  static async lockLevel(db: Db, variantId: string, locationId: string): Promise<Prisma.Decimal> {
    await this.ensureLevel(db, variantId, locationId);
    const [row] = await db.$queryRaw<{ quantity: string }[]>`
      SELECT "quantity"::text AS "quantity" FROM "StockLevel"
      WHERE "variantId" = ${variantId} AND "locationId" = ${locationId} AND "businessId" = ${TenantContext.businessId()}
      FOR UPDATE`;
    return new Prisma.Decimal(row.quantity);
  }

  static async setLevel(db: Db, variantId: string, locationId: string, quantity: Prisma.Decimal) {
    await db.stockLevel.update({ where: { variantId_locationId: { variantId, locationId } }, data: { quantity } });
  }

  static async createMovement(
    db: Db,
    data: {
      variantId: string;
      locationId: string;
      type: StockMovementType;
      quantity: Prisma.Decimal;
      balance: Prisma.Decimal;
      unitCost: number | null;
      reason: string | null;
      createdById: string;
      approvedById?: string | null;
      reasonCode?: StockReasonCode | null;
      /**
       * The document behind it: a sale (and the refund, for a refund's RETURN), a
       * transfer, a goods receipt or a purchase return. At most one (a database check).
       */
      saleId?: string | null;
      refundId?: string | null;
      transferId?: string | null;
      goodsReceiptId?: string | null;
      purchaseReturnId?: string | null;
    },
  ) {
    const movement = await db.stockMovement.create({ data });
    // Every stock change passes here, so this is where "just ran out" / "just went low" is noticed.
    await NotificationService.onStockChange(db, {
      variantId: data.variantId,
      locationId: data.locationId,
      before: data.balance.minus(data.quantity),
      after: data.balance,
      actorId: data.createdById,
    });
    return movement;
  }
}
