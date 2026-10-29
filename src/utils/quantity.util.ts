import { Prisma } from "../generated/prisma/client";
import ApiError from "./api-error.util";

type UnitLike = { name: string; symbol: string; precision: number };

// Quantities are Decimal(12, 3): up to 9 whole digits and 3 decimals.
const QUANTITY = /^\d{1,9}(\.\d{1,3})?$/;
const SIGNED_QUANTITY = /^-?\d{1,9}(\.\d{1,3})?$/;

/**
 * Quantities travel as strings ("1.500") and are stored as Decimal, never as
 * floats. Each one must fit its unit's precision: pieces are whole numbers,
 * kilograms allow three decimals.
 */
export default class QuantityUtil {
  /** Parses a quantity (non-negative unless allowed), or throws a 400 that names the field. */
  static parse(value: string, unit: UnitLike, label: string, { allowNegative = false } = {}): Prisma.Decimal {
    const trimmed = value.trim();
    if (!(allowNegative ? SIGNED_QUANTITY : QUANTITY).test(trimmed)) {
      throw new ApiError(400, `${label} must be a number, like 12 or 1.5.`);
    }
    const quantity = new Prisma.Decimal(trimmed);
    if (quantity.decimalPlaces() > unit.precision) {
      throw new ApiError(
        400,
        unit.precision === 0
          ? `${label}: ${unit.name} is counted in whole numbers.`
          : `${label}: use at most ${unit.precision} decimal places for ${unit.symbol}.`,
      );
    }
    return quantity;
  }

  /** 1.5 at precision 3 → "1.500"; at precision 0 → "2". */
  static format(value: Prisma.Decimal, precision: number): string {
    return value.toFixed(precision);
  }
}
