import { Prisma } from "../generated/prisma/client";
import ApiError from "./api-error.util";

// Philippine VAT is 12% and shelf prices include it.
const VAT_DIVISOR = new Prisma.Decimal("1.12");
// Senior Citizen / PWD discount, taken off the VAT-exclusive price.
const SPECIAL_RATE = new Prisma.Decimal("0.20");

export type LineToPrice = {
  /** For error messages, e.g. "Iced Coffee 16 oz". */
  label: string;
  unitPrice: number;
  quantity: Prisma.Decimal;
  lineDiscount: number;
  /** A Senior/PWD item: VAT-exempt and 20% off. */
  special: boolean;
};

export type OrderDiscountInput = { type: "AMOUNT" | "PERCENT"; value: number } | null;

export type PricedLine = {
  gross: number;
  lineDiscount: number;
  /** VAT taken off a Senior/PWD item before its discount (VAT-registered only). */
  vatRemoved: number;
  specialDiscount: number;
  /** This line's share of the order discount. */
  orderDiscount: number;
  lineTotal: number;
  vatExempt: boolean;
};

export type PricedSale = {
  lines: PricedLine[];
  subtotal: number;
  lessVat: number;
  discountTotal: number;
  orderDiscount: number;
  total: number;
  vatableSales: number;
  vatAmount: number;
  vatExemptSales: number;
};

export type PaymentInput = { method: "CASH" | "GCASH" | "CARD" | "OTHER"; amount: number };

const pesos = (centavoAmount: number) => `₱${(centavoAmount / 100).toFixed(2)}`;

/** A product's modifier group as checkout sees it: its limits and the choices still offered. */
export type ModifierGroupToChoose<M extends { id: string; priceDelta: number }> = {
  id: string;
  name: string;
  minSelect: number;
  maxSelect: number;
  active: boolean;
  modifiers: M[];
};

/**
 * Checks the modifiers picked for one line against what its product offers:
 * every one must be an active choice of an active group, listed once, and
 * each group must get between its minimum and maximum. Returns the chosen
 * modifiers with their group, in the product's order (group, then modifier).
 */
export function chooseModifiers<M extends { id: string; priceDelta: number }>(
  label: string,
  groups: ModifierGroupToChoose<M>[],
  chosenIds: string[],
): { group: ModifierGroupToChoose<M>; modifier: M }[] {
  if (new Set(chosenIds).size !== chosenIds.length) throw new ApiError(400, `${label}: choose each option once.`);

  const chosen: { group: ModifierGroupToChoose<M>; modifier: M }[] = [];
  const offered = groups.filter((g) => g.active);
  for (const id of chosenIds) {
    const group = offered.find((g) => g.modifiers.some((m) => m.id === id));
    if (!group) throw new ApiError(400, `${label}: one of the options isn't offered anymore. Choose again.`);
    chosen.push({ group, modifier: group.modifiers.find((m) => m.id === id)! });
  }

  for (const group of offered) {
    const count = chosen.filter((c) => c.group.id === group.id).length;
    // A group with nothing left to choose can't hold up the sale.
    const min = Math.min(group.minSelect, group.modifiers.length);
    if (count < min) {
      throw new ApiError(
        400,
        `${label}: choose ${min === group.maxSelect ? min : `at least ${min}`} for ${group.name}.`,
      );
    }
    if (count > group.maxSelect)
      throw new ApiError(400, `${label}: choose at most ${group.maxSelect} for ${group.name}.`);
  }

  const order = (c: { group: ModifierGroupToChoose<M>; modifier: M }) => [
    offered.indexOf(c.group),
    c.group.modifiers.indexOf(c.modifier),
  ];
  return chosen.sort((a, b) => {
    const [ga, ma] = order(a);
    const [gb, mb] = order(b);
    return ga - gb || ma - mb;
  });
}

/**
 * One item's price with its modifiers: the variant's price plus each chosen
 * modifier's price. Discounts, Senior/PWD, VAT and refunds then work on the
 * full line, exactly as for an item without modifiers.
 */
export function unitPriceWithModifiers(basePrice: number, modifiers: { priceDelta: number }[]) {
  return modifiers.reduce((sum, m) => sum + m.priceDelta, basePrice);
}

/**
 * Checks the payments cover the total. Only cash may go over — the rest comes
 * back as change; GCash, card and other payments are for exact amounts.
 */
export function settlePayments(total: number, payments: PaymentInput[]) {
  const paid = payments.reduce((sum, p) => sum + p.amount, 0);
  const nonCash = payments.filter((p) => p.method !== "CASH").reduce((sum, p) => sum + p.amount, 0);
  if (nonCash > total) throw new ApiError(400, "GCash, card and other payments can't be more than what's owed.");
  if (paid < total) throw new ApiError(400, `${pesos(total - paid)} is still owed.`);
  return { amountPaid: paid, change: paid - total };
}

/** Whole centavos, half-up. */
const centavos = (value: Prisma.Decimal) => value.toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP).toNumber();

/**
 * Prices a cart. Everything is whole centavos and every total adds up exactly:
 * total = subtotal − lessVat − discountTotal = Σ lineTotal, and for a
 * VAT-registered store total = vatableSales + vatAmount + vatExemptSales.
 *
 * Senior/PWD items (VAT-registered store): the 12% VAT comes off first, then
 * 20% of what's left. Non-VAT store: 20% of the price. They can't also carry
 * a line discount, and a sale with any can't have an order discount — the law
 * doesn't allow stacking discounts. The order discount is shared across the
 * lines in proportion to their amounts, so each line knows exactly what was
 * paid for it (refunds and VAT need that).
 */
export function priceSale(lines: LineToPrice[], order: OrderDiscountInput, vatRegistered: boolean): PricedSale {
  if (order && order.value > 0 && lines.some((l) => l.special)) {
    throw new ApiError(400, "A Senior/PWD discount can't be combined with an order discount.");
  }

  const priced = lines.map((line) => {
    const gross = centavos(line.quantity.times(line.unitPrice));
    if (line.lineDiscount > gross) throw new ApiError(400, `${line.label}: the discount is more than the item.`);
    if (line.special && line.lineDiscount > 0) {
      throw new ApiError(400, `${line.label}: a Senior/PWD item can't have another discount.`);
    }

    if (!line.special) {
      return { gross, lineDiscount: line.lineDiscount, vatRemoved: 0, specialDiscount: 0, net: gross - line.lineDiscount };
    }
    const base = vatRegistered ? centavos(new Prisma.Decimal(gross).div(VAT_DIVISOR)) : gross;
    const specialDiscount = centavos(SPECIAL_RATE.times(base));
    return { gross, lineDiscount: 0, vatRemoved: gross - base, specialDiscount, net: base - specialDiscount };
  });

  // Every line is eligible here: an order discount never coexists with Senior/PWD items.
  const eligible = priced.reduce((sum, line) => sum + line.net, 0);
  const orderDiscount = !order
    ? 0
    : order.type === "AMOUNT"
      ? order.value
      : centavos(new Prisma.Decimal(eligible).times(order.value).div(100));
  if (orderDiscount > eligible) throw new ApiError(400, "The order discount is more than the sale.");

  // Proportional shares; the last line takes the rounding remainder so they sum exactly.
  let allocated = 0;
  const pricedLines: PricedLine[] = priced.map((line, index) => {
    const isLast = index === priced.length - 1;
    const share =
      orderDiscount === 0
        ? 0
        : isLast
          ? orderDiscount - allocated
          : centavos(new Prisma.Decimal(orderDiscount).times(line.net).div(eligible));
    allocated += share;
    return {
      gross: line.gross,
      lineDiscount: line.lineDiscount,
      vatRemoved: line.vatRemoved,
      specialDiscount: line.specialDiscount,
      orderDiscount: share,
      lineTotal: line.net - share,
      vatExempt: vatRegistered && lines[index].special,
    };
  });

  const sum = (pick: (line: PricedLine) => number, only: (line: PricedLine) => boolean = () => true) =>
    pricedLines.filter(only).reduce((total, line) => total + pick(line), 0);

  const total = sum((l) => l.lineTotal);
  const vatExemptSales = vatRegistered ? sum((l) => l.lineTotal, (l) => l.vatExempt) : 0;
  const vatInclusive = vatRegistered ? total - vatExemptSales : 0;
  const vatableSales = centavos(new Prisma.Decimal(vatInclusive).div(VAT_DIVISOR));

  return {
    lines: pricedLines,
    subtotal: sum((l) => l.gross),
    lessVat: sum((l) => l.vatRemoved),
    discountTotal: sum((l) => l.lineDiscount + l.specialDiscount + l.orderDiscount),
    orderDiscount,
    total,
    vatableSales,
    vatAmount: vatInclusive - vatableSales,
    vatExemptSales,
  };
}
