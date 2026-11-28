import { Prisma } from "../generated/prisma/client";
import TenantContext from "../utils/tenant-context";
import ProductRepo from "../repositories/product.repository";

const ZERO = new Prisma.Decimal(0);

/**
 * The item's cost after a delivery, by moving average: what was on hand (across
 * every location, never below zero) at the old cost, plus what arrived at its
 * unit cost, averaged. With nothing on hand, or no cost yet, the delivery's
 * unit cost is the new cost. Centavos, rounded half-up.
 */
export function movingAverage(
  onHand: Prisma.Decimal,
  oldCost: number | null,
  quantity: Prisma.Decimal,
  unitCost: number,
): number {
  const base = Prisma.Decimal.max(onHand, ZERO);
  if (oldCost === null || base.isZero() || quantity.lte(0)) return unitCost;
  return base
    .times(oldCost)
    .plus(quantity.times(unitCost))
    .dividedBy(base.plus(quantity))
    .toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP)
    .toNumber();
}

/** How a delivery changes what an item costs the store (see CONTEXT.md, Cost). */
export default class CostService {
  /**
   * Updates the item's cost for `quantity` arriving at `unitCost`. Call inside
   * the delivery's transaction, before its stock level is raised, so "on hand"
   * is what was there before. Locks the item, so two deliveries average in turn.
   */
  static async receive(
    tx: Prisma.TransactionClient,
    variantId: string,
    quantity: Prisma.Decimal,
    unitCost: number,
  ): Promise<number> {
    const businessId = TenantContext.businessId();
    const [row] = await tx.$queryRaw<{ cost: number | null; onHand: string | null }[]>`
      SELECT "cost",
             (SELECT SUM("quantity")::text FROM "StockLevel" WHERE "variantId" = ${variantId} AND "businessId" = ${businessId}) AS "onHand"
      FROM "ProductVariant" WHERE "id" = ${variantId} AND "businessId" = ${businessId}
      FOR UPDATE`;
    const next = movingAverage(new Prisma.Decimal(row.onHand ?? 0), row.cost, quantity, unitCost);
    if (next !== row.cost) await ProductRepo.setVariantCost(tx, variantId, next);
    return next;
  }
}
