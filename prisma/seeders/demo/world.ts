import prisma from "../../../src/utils/prisma";
import type { Random } from "./clock";
import type { Catalog, Item, Where } from "./catalog.seeder";
import type { People } from "./people.seeder";

/**
 * Something that happens on a day of the history, at `time` (minutes past
 * midnight, Manila). `concurrent` events (sales) may run a few at a time, each
 * on its own clock; everything else runs alone, after what came before it.
 */
export type Event = { time: number; run: () => Promise<void>; concurrent?: boolean };

/**
 * What's on hand, read back from the database after every change, so the
 * history only ever asks for stock that's there (the store doesn't allow
 * selling below zero).
 */
export class StockMirror {
  private levels = new Map<string, number>();
  /** Promised to sales that are being rung up right now, not yet taken out. */
  private pending = new Map<string, number>();

  async refresh(locationId: string) {
    for (const level of await prisma.stockLevel.findMany({ where: { locationId } })) {
      this.levels.set(`${locationId}|${level.variantId}`, level.quantity.toNumber());
    }
  }

  /** What's on hand and not promised to a sale in progress. */
  get(locationId: string, variantId: string) {
    const key = `${locationId}|${variantId}`;
    return (this.levels.get(key) ?? 0) - (this.pending.get(key) ?? 0);
  }

  reserve(locationId: string, variantId: string, amount: number) {
    const key = `${locationId}|${variantId}`;
    this.pending.set(key, (this.pending.get(key) ?? 0) + amount);
  }

  release(locationId: string, held: Map<string, number>) {
    for (const [variantId, amount] of held) {
      const key = `${locationId}|${variantId}`;
      this.pending.set(key, (this.pending.get(key) ?? 0) - amount);
    }
  }
}

/** Everything the history works with, shared by the purchasing and sales parts. */
export type World = {
  /** How many days of history, ending today. */
  days: number;
  random: Random;
  people: People;
  catalog: Catalog;
  stock: StockMirror;
  suppliers: Record<SupplierKey, string>;
  /** Drinks made since the last count, per location, for the beans and matcha they used (no recipes in the app). */
  usage: Map<string, { shots: number; matcha: number }>;
  /** Events planned on a later day (refunds), by days ago. */
  later: Map<number, Event[]>;
  /** The next invoice number per supplier. */
  invoiceNo: Record<SupplierKey, number>;
  /** When the kiosk opens, the seasonal item ends and the former cashier leaves, in days ago. */
  milestones: { kioskOpens: number; seasonalEnds: number; formerLeaves: number };
  counts: { sales: number; skipped: number; voids: number; refunds: number };
};

export type SupplierKey = "kusina" | "bakery" | "roaster" | "metro" | "dairy";

/** Sales per day at an average store day, before the weekday and the trend. */
export const SALES_PER_DAY: Record<Where, number> = { main: 46, kiosk: 26 };
/** Items rung up per sale, on average (lines and quantities). */
const ITEMS_PER_SALE = 1.75;

/** What `where` sells, as the history sees it (the seasonal item while it's on). */
export const menu = (world: World, where: Where, daysAgo: number) =>
  Object.values(world.catalog.items).filter(
    (item) => item.where.includes(where) && item.popularity > 0 && !(item.seasonal && daysAgo <= world.milestones.seasonalEnds),
  );

/** How many of an item `where` sells on an average day: what deliveries and transfers are sized from. */
export function dailyDemand(world: World, item: Item, where: Where) {
  const items = Object.values(world.catalog.items).filter((i) => i.where.includes(where) && !i.seasonal);
  const weight = items.reduce((sum, i) => sum + i.popularity, 0);
  return item.where.includes(where) ? (item.popularity / weight) * SALES_PER_DAY[where] * ITEMS_PER_SALE : 0;
}

/** Drinks made with a shot of espresso: what the weekly beans count is based on. */
export const ESPRESSO_DRINKS = [
  "spanish-latte",
  "americano",
  "latte",
  "cappuccino",
  "flat-white",
  "caramel-macchiato",
  "espresso",
  "pumpkin-spice",
];
/** Kilos of beans in a drink's shot, and of matcha powder in a matcha latte. */
export const BEANS_PER_DRINK = 0.018;
export const MATCHA_PER_DRINK = 0.02;
/** Share of milk drinks made with oat milk. */
export const OAT_SHARE = 0.22;
/** Share of espresso drinks with an extra shot. */
export const EXTRA_SHOT_SHARE = 0.12;

/** What a store uses in a day of each supply, from what it sells. */
export function dailySupplyUse(world: World, where: Where) {
  const items = Object.values(world.catalog.items);
  const demand = (pred: (i: Item) => boolean) =>
    items.filter(pred).reduce((sum, i) => sum + dailyDemand(world, i, where), 0);
  const milkDrinks = demand((i) => !!i.groups?.includes("milk"));
  const espresso = demand((i) => ESPRESSO_DRINKS.includes(i.key));
  const by = (key: string) => dailyDemand(world, world.catalog.items[key], where);
  return {
    "whole-milk": milkDrinks * (1 - OAT_SHARE) * 0.2,
    "oat-milk": milkDrinks * OAT_SHARE * 0.2 + by("oat-milk"),
    beans: espresso * BEANS_PER_DRINK * (1 + EXTRA_SHOT_SHARE) + by("beans") * 0.375,
    "matcha-powder": by("matcha") * MATCHA_PER_DRINK,
  } as Record<string, number>;
}

/** A quantity as the API takes it: whole for pieces, three decimals for kilos and liters. */
export const qty = (value: number, unit: "pc" | "kg" | "L") => (unit === "pc" ? String(Math.round(value)) : value.toFixed(3));

/** The location id for a store, or null before the kiosk opens. */
export const storeId = (world: World, where: Where) =>
  where === "main" ? world.people.locations.main : world.people.locations.kiosk;

/** The stores open on a day. */
export const openStores = (world: World, daysAgo: number): Where[] =>
  daysAgo <= world.milestones.kioskOpens && world.people.locations.kiosk ? ["main", "kiosk"] : ["main"];
