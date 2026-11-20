import SaleService, { type CheckoutInput, type SalesViewer } from "../../../src/services/sale.service";
import ApiError from "../../../src/utils/api-error.util";
import { priceSale } from "../../../src/utils/sale-pricing.util";
import { Prisma, type PaymentMethod, type RefundReason, type ReturnDisposition } from "../../../src/generated/prisma/client";
import { at, hhmm, setNow, weekday } from "./clock";
import type { Item, Modifier, Variant, Where } from "./catalog.seeder";
import type { Customer, Person } from "./people.seeder";
import {
  ESPRESSO_DRINKS,
  EXTRA_SHOT_SHARE,
  OAT_SHARE,
  SALES_PER_DAY,
  menu,
  openStores,
  qty,
  storeId,
  type Event,
  type World,
} from "./world";

/** Busier on weekends: Sunday first. */
const WEEKDAY = [1.2, 0.88, 0.9, 0.95, 1, 1.12, 1.3];
/** Open 7 AM to 9 PM: the morning rush and lunch are the peaks. */
const HOURS: [number, number][] = [
  [7, 3], [8, 7], [9, 8], [10, 6], [11, 5], [12, 8], [13, 7], [14, 4], [15, 5], [16, 5], [17, 4], [18, 4], [19, 3], [20, 2],
];
const LINES = [1, 2, 3, 4];
const LINE_WEIGHTS = [55, 30, 11, 4];
const VOID_REASONS = ["Rang up the wrong item", "Customer changed their mind before paying", "Rung up twice"];

type Line = { item: Item; variant: Variant; quantity: string; modifiers: Modifier[] };

/**
 * The café's sales, played day by day (#50): every sale is a real checkout
 * through SaleService, so totals, VAT, Senior/PWD and order discounts, stock
 * taken out, costs and the sales reports are the app's own. Volume follows the
 * weekday and a slow climb over the history; baskets follow each item's
 * popularity and what's actually in stock. A few sales are voided on the spot,
 * and a few have items brought back a day or two later (refunds, admin only).
 */
export class Sales {
  constructor(private world: World) {}

  private get owner(): SalesViewer {
    return { id: this.world.people.owner.id, isAdmin: true, canViewCost: true };
  }

  events(daysAgo: number): Event[] {
    const w = this.world;
    const r = w.random;
    const trend = 0.9 + 0.2 * (1 - daysAgo / Math.max(1, w.days - 1));
    const out: Event[] = [];
    for (const where of openStores(w, daysAgo)) {
      // The kiosk's first day is a soft opening.
      const opening = where === "kiosk" && daysAgo === w.milestones.kioskOpens ? 0.6 : 1;
      const count = Math.round(SALES_PER_DAY[where] * WEEKDAY[weekday(daysAgo)] * trend * opening * (0.9 + r.next() * 0.2));
      for (let i = 0; i < count; i++) {
        const [hour] = r.weighted(HOURS, ([, weight]) => weight);
        const time = hour * 60 + r.int(0, 59);
        out.push({ time, run: () => this.ringUp(where, daysAgo, time), concurrent: true });
      }
    }
    return out;
  }

  /** Who's on the register: mornings and afternoons at Main store, the kiosk's own cashier there. */
  private cashier(where: Where, daysAgo: number, time: number): Person {
    const { people, random, milestones } = this.world;
    if (random.chance(0.04)) return people.owner;
    if (where === "kiosk") return random.chance(0.1) ? people.lead : people.kiosk!;
    if (time < hhmm("14:00")) return people.cashier;
    return daysAgo >= milestones.formerLeaves ? people.former : people.lead;
  }

  /**
   * One customer at the counter: a basket from what's in stock, a discount now
   * and then, and how they pay. A few of these run at once, so everything
   * random is decided before the first `await` (the same seed gives the same
   * sales whatever order they finish in), and the basket's stock is held until
   * the sale is through.
   */
  private async ringUp(where: Where, daysAgo: number, time: number) {
    const w = this.world;
    const r = w.random;
    const locationId = storeId(w, where)!;
    const held = new Map<string, number>();
    const lines = this.basket(where, daysAgo, locationId, held);
    if (lines.length === 0) {
      w.counts.skipped++;
      return;
    }

    const regulars = w.people.customers.filter((c) => !c.special);
    const specials = w.people.customers.filter((c) => c.special);
    let customer: Customer | null = null;
    let special = false;
    let orderDiscount: CheckoutInput["orderDiscount"] = null;
    const roll = r.next();
    if (roll < 0.04 && specials.length > 0) {
      customer = r.pick(specials);
      special = true;
    } else if (roll < 0.2 && regulars.length > 0) {
      customer = r.pick(regulars);
      if (r.chance(0.08)) orderDiscount = { type: "PERCENT", value: 10, reason: "Loyalty card: every 10th visit" };
    }

    const items = lines.map((line, index) => ({
      variantId: line.variant.id,
      quantity: line.quantity,
      lineDiscount: 0,
      special: special && index === 0,
      modifiers: line.modifiers.map((m) => m.id),
    }));
    const priced = priceSale(
      lines.map((line, index) => ({
        label: line.item.name,
        unitPrice: line.variant.price + line.modifiers.reduce((sum, m) => sum + m.priceDelta, 0),
        quantity: new Prisma.Decimal(line.quantity),
        lineDiscount: 0,
        special: special && index === 0,
      })),
      orderDiscount,
      true,
    );

    const viewer = { id: this.cashier(where, daysAgo, time).id, isAdmin: false, canViewCost: false };
    const payments = this.payments(priced.total);
    const voided = r.chance(0.0035) ? { after: r.int(2, 10), reason: r.pick(VOID_REASONS) } : null;
    const refund = !voided && daysAgo >= 1 && r.chance(0.005) ? this.planRefund(lines, daysAgo) : null;

    try {
      const sale = await SaleService.checkout(viewer, {
        clientRequestId: null,
        locationId,
        customerId: customer?.id ?? null,
        items,
        orderDiscount,
        specialDiscount:
          special && customer?.special
            ? { type: customer.special.type, idNumber: customer.special.idNumber, name: customer.name }
            : null,
        payments,
      });
      w.counts.sales++;
      this.countUsage(locationId, lines);
      await w.stock.refresh(locationId);

      if (voided) {
        setNow(at(daysAgo, time + voided.after));
        await SaleService.void(this.owner, sale.id, voided.reason);
        w.counts.voids++;
        await w.stock.refresh(locationId);
      } else if (refund) {
        this.scheduleRefund(sale, lines, refund, locationId);
      }
    } catch (error) {
      // Sold out between picking and paying: the customer leaves without it.
      if (error instanceof ApiError && (error.status === 409 || error.status === 400)) {
        w.counts.skipped++;
        return;
      }
      throw error;
    } finally {
      w.stock.release(locationId, held);
    }
  }

  /**
   * One to four lines, each something in stock at this store, with the usual
   * milk, extras and sweetness. What it uses is held (in `held`) so sales
   * being rung up at the same time don't count on the same stock.
   */
  private basket(where: Where, daysAgo: number, locationId: string, held: Map<string, number>): Line[] {
    const { random: r, stock, catalog } = this.world;
    const available = (variantId: string, amount: number) => stock.get(locationId, variantId) >= amount - 1e-9;
    const reserve = (variantId: string, amount: number) => {
      held.set(variantId, (held.get(variantId) ?? 0) + amount);
      stock.reserve(locationId, variantId, amount);
    };
    const supply = (key: string) => catalog.variant(key).id;

    const offered = menu(this.world, where, daysAgo);
    const lines: Line[] = [];
    const wanted = r.weighted(LINES, (n) => LINE_WEIGHTS[n - 1]);
    for (let tries = 0; lines.length < wanted && tries < wanted * 3; tries++) {
      const item = r.weighted(offered, (i) => i.popularity);
      if (lines.some((l) => l.item.key === item.key)) continue;
      const variant = r.weighted(item.variants, (v) => v.share);
      const amount =
        variant.unit === "kg" ? r.pick([0.25, 0.5]) : item.tracked && r.chance(0.12) ? 2 : r.chance(0.04) ? 2 : 1;
      if (variant.tracked && !available(variant.id, amount)) continue;

      const modifiers: Modifier[] = [];
      if (item.groups?.includes("milk")) {
        const { whole, oat } = catalog.groups.milk;
        const milk = amount * 0.2;
        const order = r.chance(OAT_SHARE) ? [oat, whole] : [whole, oat];
        const choice = order.find((m) => available(supply(m === oat ? "oat-milk" : "whole-milk"), milk));
        if (!choice) continue;
        reserve(supply(choice === oat ? "oat-milk" : "whole-milk"), milk);
        modifiers.push(choice);
      }
      if (item.groups?.includes("extras")) {
        const { shot, vanilla, seaSalt } = catalog.groups.extras;
        if (r.chance(EXTRA_SHOT_SHARE) && available(supply("beans"), amount * 0.018)) {
          reserve(supply("beans"), amount * 0.018);
          modifiers.push(shot);
        }
        if (r.chance(0.08)) modifiers.push(vanilla);
        else if (modifiers.length === 0 && r.chance(0.05)) modifiers.push(seaSalt);
      }
      if (item.groups?.includes("sweetness") && r.chance(0.35)) modifiers.push(r.pick(catalog.groups.sweetness));

      if (variant.tracked) reserve(variant.id, amount);
      lines.push({ item, variant, quantity: qty(amount, variant.unit), modifiers });
    }
    return lines;
  }

  /** Cash (often with change), GCash, card, or GCash with the rest in cash. */
  private payments(total: number): CheckoutInput["payments"] {
    const r = this.world.random;
    const roll = r.next();
    if (roll < 0.3) return [{ method: "GCASH", amount: total, reference: r.digits(13) }];
    if (roll < 0.43) return [{ method: "CARD", amount: total, reference: `Auth ${r.digits(6)}` }];
    if (roll < 0.47 && total >= 20000) {
      const gcash = Math.floor(total / 2 / 100) * 100;
      return [
        { method: "GCASH", amount: gcash, reference: r.digits(13) },
        { method: "CASH", amount: total - gcash, reference: null },
      ];
    }
    // Exact, or the next ₱50, ₱100, ₱500 or ₱1,000 note up.
    const up = (step: number) => Math.ceil(total / step) * step;
    const tendered = r.weighted(
      [
        { amount: total, weight: 3 },
        { amount: up(5000), weight: 3 },
        { amount: up(10000), weight: 3 },
        { amount: up(50000), weight: 2 },
        { amount: up(100000), weight: 1 },
      ],
      (option) => option.weight,
    ).amount;
    return [{ method: "CASH", amount: tendered, reference: null }];
  }

  /** Beans and matcha used by what was made, for the weekly count (the app has no recipes). */
  private countUsage(locationId: string, lines: Line[]) {
    const used = this.world.usage.get(locationId) ?? { shots: 0, matcha: 0 };
    for (const line of lines) {
      if (ESPRESSO_DRINKS.includes(line.item.key)) used.shots += Number(line.quantity);
      if (line.item.key === "matcha") used.matcha += Number(line.quantity);
    }
    this.world.usage.set(locationId, used);
  }

  /** Something from this sale is brought back a day or two later: which line, why, and when. */
  private planRefund(lines: Line[], daysAgo: number) {
    const r = this.world.random;
    const index = r.int(0, lines.length - 1);
    const line = lines[index];
    const pastry = line.item.category === "Pastries";
    const retail = line.item.category === "Retail" || line.item.category === "Supplies";
    const reasonCode: RefundReason = pastry
      ? r.pick(["EXPIRED", "DEFECTIVE"] as const)
      : retail
        ? r.pick(["DEFECTIVE", "CHANGED_MIND"] as const)
        : r.pick(["WRONG_ITEM", "OTHER"] as const);
    const disposition: ReturnDisposition = !line.item.tracked ? "NOT_RETURNED" : pastry ? "DAMAGED" : "RESTOCK";
    return { index, reasonCode, disposition, day: Math.max(0, daysAgo - r.int(1, 2)), time: hhmm("10:00") + r.int(0, 540) };
  }

  /** The owner refunds it on the day planned, to the way it was paid. */
  private scheduleRefund(
    sale: Awaited<ReturnType<typeof SaleService.checkout>>,
    lines: Line[],
    plan: ReturnType<Sales["planRefund"]>,
    locationId: string,
  ) {
    const method: PaymentMethod = sale.payments[0].method;
    const later = this.world.later.get(plan.day) ?? [];
    later.push({
      time: plan.time,
      run: async () => {
        await SaleService.refund(this.owner, sale.id, {
          items: [{ saleItemId: sale.items[plan.index].id, quantity: lines[plan.index].quantity, disposition: plan.disposition }],
          reasonCode: plan.reasonCode,
          reason: plan.reasonCode === "OTHER" ? "Spilled at the counter; made a new one" : null,
          method,
        });
        this.world.counts.refunds++;
        await this.world.stock.refresh(locationId);
      },
    });
    this.world.later.set(plan.day, later);
  }
}
