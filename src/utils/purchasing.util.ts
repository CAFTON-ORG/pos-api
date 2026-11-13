import { Prisma } from "../generated/prisma/client";
import InventoryRepo from "../repositories/inventory.repository";
import QuantityUtil from "./quantity.util";
import ApiError from "./api-error.util";

/** Purchasing documents are numbered across the business: PO-000123, GRN-000045, PR-000007, PAY-000012. */
export const poLabel = (n: number) => `PO-${String(n).padStart(6, "0")}`;
export const grnLabel = (n: number) => `GRN-${String(n).padStart(6, "0")}`;
export const returnLabel = (n: number) => `PR-${String(n).padStart(6, "0")}`;
export const paymentLabel = (n: number) => `PAY-${String(n).padStart(6, "0")}`;

/** "Iced Coffee 16 oz", or just "Milk" for a product's only variant. */
export const itemLabel = (variant: { name: string; product: { name: string } }) =>
  variant.name === "Regular" ? variant.product.name : `${variant.product.name} ${variant.name}`;

/** 123450 → "₱1,234.50", for messages. */
export const pesos = (centavos: number) =>
  `₱${(centavos / 100).toLocaleString("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** quantity × centavos per unit → centavos, rounded half-up. */
export const lineValue = (quantity: Prisma.Decimal, unitCost: number) =>
  quantity.times(unitCost).toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP).toNumber();

export type PurchasableVariant = Awaited<ReturnType<typeof InventoryRepo.findVariants>>[number];

/**
 * The items of a purchasing document, in order: each must exist, be listed once,
 * track stock and be active. Errors name the line ("Line 2 (Milk): …").
 */
export async function purchasableLines(ids: string[]): Promise<{ variant: PurchasableVariant; label: string }[]> {
  const found = new Map((await InventoryRepo.findVariants([...new Set(ids)])).map((v) => [v.id, v]));
  const seen = new Set<string>();
  return ids.map((id, i) => {
    const variant = found.get(id);
    if (!variant) throw new ApiError(400, `Line ${i + 1}: that item no longer exists.`);
    const label = `Line ${i + 1} (${itemLabel(variant)})`;
    if (seen.has(id)) throw new ApiError(400, `${label}: listed more than once.`);
    seen.add(id);
    if (!variant.trackStock) throw new ApiError(400, `${label}: stock isn't tracked for this item.`);
    if (variant.status !== "ACTIVE" || variant.product.status !== "ACTIVE") {
      throw new ApiError(400, `${label}: this item is archived.`);
    }
    return { variant, label };
  });
}

/** A positive quantity at the unit's precision. */
export function positiveQuantity(
  value: string,
  unit: { name: string; symbol: string; precision: number },
  label: string,
) {
  const quantity = QuantityUtil.parse(value, unit, label);
  if (quantity.lte(0)) throw new ApiError(400, `${label}: quantity must be more than zero.`);
  return quantity;
}

/** `days` whole days after `date`. */
export function addDays(date: Date, days: number) {
  return new Date(date.getTime() + days * 86_400_000);
}
