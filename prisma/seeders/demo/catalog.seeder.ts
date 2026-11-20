import prisma from "../../../src/utils/prisma";
import CatalogService from "../../../src/services/catalog.service";
import ProductService from "../../../src/services/product.service";
import ModifierService from "../../../src/services/modifier.service";
import type { People } from "./people.seeder";

export type Where = "main" | "kiosk";
type UnitSymbol = "pc" | "kg" | "L";
type GroupKey = "milk" | "extras" | "sweetness";

type VariantDef = {
  name: string;
  unit: UnitSymbol;
  price: number;
  cost: number;
  sku: string;
  barcode?: string;
  lowStock?: string;
  /** How often this size is picked, against the product's other sizes. */
  share?: number;
};

type ItemDef = {
  key: string;
  name: string;
  category: string;
  description?: string;
  /** Kept in stock (bought, counted, sold out); otherwise made to order. */
  tracked: boolean;
  variants: VariantDef[];
  groups?: GroupKey[];
  /** How often it's rung up, against the rest of the menu. */
  popularity: number;
  where: Where[];
  /** On the Register's quick keys, in this order. */
  pinned?: number;
  /** A seasonal item: archived this many days before the end of the history (a share of it). */
  seasonal?: boolean;
};

const BOTH: Where[] = ["main", "kiosk"];
const MAIN: Where[] = ["main"];
const cup = (price: number, cost: number, sku: string, large = 2000): VariantDef[] => [
  { name: "12 oz", unit: "pc", price, cost, sku: `${sku}-12`, share: 65 },
  { name: "16 oz", unit: "pc", price: price + large, cost: cost + 600, sku: `${sku}-16`, share: 35 },
];
const one = (price: number, cost: number, sku: string, extra: Partial<VariantDef> = {}): VariantDef[] => [
  { name: "Regular", unit: "pc", price, cost, sku, ...extra },
];

/**
 * The menu of the landing page's example café, Kapé Kanto (pos-web
 * `features/landing/lib/sample-register.ts`): the same names and prices for
 * the ten items the landing page's Register sells, and more around them.
 * Money is centavos. Drink costs leave out the milk: the Milk modifier adds it
 * from the milk's own cost, as it uses that stock.
 */
const ITEMS: ItemDef[] = [
  // Coffee: made to order.
  { key: "spanish-latte", name: "Iced Spanish Latte", category: "Coffee", tracked: false, variants: cup(16500, 2900, "KK-SPL"), groups: ["milk", "extras", "sweetness"], popularity: 14, where: BOTH, pinned: 0 },
  { key: "americano", name: "Americano", category: "Coffee", tracked: false, variants: cup(12000, 2300, "KK-AME"), groups: ["extras"], popularity: 10, where: BOTH, pinned: 1 },
  { key: "latte", name: "Caffè Latte", category: "Coffee", tracked: false, variants: cup(15000, 2500, "KK-LAT"), groups: ["milk", "extras", "sweetness"], popularity: 10, where: BOTH, pinned: 2 },
  { key: "cappuccino", name: "Cappuccino", category: "Coffee", tracked: false, variants: cup(15000, 2400, "KK-CAP"), groups: ["milk", "extras"], popularity: 5, where: BOTH },
  { key: "flat-white", name: "Flat White", category: "Coffee", tracked: false, variants: one(16000, 2800, "KK-FLW"), groups: ["milk", "extras"], popularity: 3, where: MAIN },
  { key: "caramel-macchiato", name: "Caramel Macchiato", category: "Coffee", tracked: false, variants: cup(17500, 3300, "KK-CRM"), groups: ["milk", "extras", "sweetness"], popularity: 6, where: BOTH },
  { key: "espresso", name: "Espresso", category: "Coffee", tracked: false, variants: one(9000, 1900, "KK-ESP"), groups: ["extras"], popularity: 2, where: MAIN },
  { key: "cold-brew", name: "Cold Brew", category: "Coffee", tracked: false, variants: cup(15500, 3000, "KK-CDB"), groups: ["sweetness"], popularity: 4, where: BOTH },
  { key: "pumpkin-spice", name: "Pumpkin Spice Latte", category: "Coffee", description: "Seasonal.", tracked: false, variants: cup(18500, 3600, "KK-PSL"), groups: ["milk", "extras"], popularity: 5, where: BOTH, seasonal: true },
  // Non-coffee.
  { key: "matcha", name: "Matcha Latte", category: "Non-coffee", tracked: false, variants: cup(17500, 3600, "KK-MAT"), groups: ["milk", "sweetness"], popularity: 8, where: BOTH, pinned: 3 },
  { key: "calamansi", name: "Calamansi Cooler", category: "Non-coffee", tracked: false, variants: one(11000, 2200, "KK-CAL"), groups: ["sweetness"], popularity: 5, where: BOTH, pinned: 4 },
  { key: "hot-chocolate", name: "Hot Chocolate", category: "Non-coffee", tracked: false, variants: cup(14000, 2600, "KK-CHO"), groups: ["milk"], popularity: 3, where: BOTH },
  { key: "iced-tea", name: "House Iced Tea", category: "Non-coffee", tracked: false, variants: cup(9500, 1500, "KK-TEA"), groups: ["sweetness"], popularity: 4, where: BOTH },
  // Pastries: bought in from the bakeshop, counted, and thrown out when stale.
  { key: "ensaymada", name: "Ensaymada", category: "Pastries", tracked: true, variants: one(8500, 4500, "KK-ENS", { lowStock: "6" }), popularity: 7, where: BOTH, pinned: 5 },
  { key: "ube-pandesal", name: "Ube Cheese Pandesal", category: "Pastries", tracked: true, variants: one(4500, 2200, "KK-UBE", { lowStock: "8" }), popularity: 8, where: BOTH, pinned: 6 },
  { key: "banana-bread", name: "Banana Bread", category: "Pastries", tracked: true, variants: one(9500, 4800, "KK-BAN", { lowStock: "4" }), popularity: 4, where: BOTH, pinned: 7 },
  { key: "cookie", name: "Chocolate Chip Cookie", category: "Pastries", tracked: true, variants: one(7500, 3200, "KK-CCC", { lowStock: "6" }), popularity: 4, where: BOTH },
  { key: "croissant", name: "Butter Croissant", category: "Pastries", tracked: true, variants: one(11000, 5500, "KK-CRO", { lowStock: "4" }), popularity: 3, where: MAIN },
  // Meals: made to order at Main store.
  { key: "pesto-sandwich", name: "Chicken Pesto Sandwich", category: "Meals", tracked: false, variants: one(21000, 9000, "KK-PES"), popularity: 4, where: MAIN, pinned: 8 },
  { key: "tuna-melt", name: "Tuna Melt", category: "Meals", tracked: false, variants: one(19500, 8200, "KK-TUN"), popularity: 3, where: MAIN, pinned: 9 },
  { key: "longganisa", name: "Longganisa Rice Bowl", category: "Meals", tracked: false, variants: one(22000, 9500, "KK-LNG"), popularity: 3, where: MAIN },
  { key: "tapa", name: "Beef Tapa Rice Bowl", category: "Meals", tracked: false, variants: one(24000, 10500, "KK-TAP"), popularity: 3, where: MAIN },
  // Retail: bought for the commissary and sent to the stores.
  { key: "drip-bags", name: "Drip Coffee Bags (10s)", category: "Retail", tracked: true, variants: one(38000, 21000, "KK-DRP", { barcode: "4800417000105", lowStock: "3" }), popularity: 0.6, where: BOTH },
  { key: "sagada-beans", name: "Sagada Beans 250 g", category: "Retail", tracked: true, variants: one(52000, 30000, "KK-SAG", { barcode: "4800417000204", lowStock: "3" }), popularity: 0.4, where: MAIN },
  { key: "tumbler", name: "Kapé Kanto Tumbler", category: "Retail", tracked: true, variants: one(65000, 32000, "KK-TMB", { barcode: "4800417000303", lowStock: "2" }), popularity: 0.3, where: MAIN },
  { key: "tote", name: "Canvas Tote", category: "Retail", tracked: true, variants: one(35000, 15000, "KK-TOT", { barcode: "4800417000402", lowStock: "2" }), popularity: 0.25, where: MAIN },
  { key: "water", name: "Bottled Water 500 mL", category: "Retail", tracked: true, variants: one(3500, 1500, "KK-WTR", { barcode: "4800049720114", lowStock: "12" }), popularity: 3, where: BOTH },
  { key: "banana-chips", name: "Banana Chips", category: "Retail", tracked: true, variants: one(6000, 3000, "KK-BCH", { barcode: "4800194110219", lowStock: "6" }), popularity: 1.5, where: BOTH },
  // Supplies: what the drinks are made with. Milk is used through the Milk
  // modifier and an extra shot through Extras; the rest is counted weekly.
  // Beans and oat milk are also sold over the counter, the beans by weight.
  { key: "beans", name: "Espresso beans", category: "Supplies", tracked: true, variants: [{ name: "Regular", unit: "kg", price: 140000, cost: 85000, sku: "KK-BNS", lowStock: "3" }], popularity: 0.3, where: MAIN },
  { key: "whole-milk", name: "Whole milk", category: "Supplies", tracked: true, variants: [{ name: "Regular", unit: "L", price: 12000, cost: 9500, sku: "KK-MLK", lowStock: "10" }], popularity: 0, where: [] },
  { key: "oat-milk", name: "Oat milk", category: "Supplies", tracked: true, variants: [{ name: "Regular", unit: "L", price: 26000, cost: 19000, sku: "KK-OAT", lowStock: "4" }], popularity: 0.2, where: BOTH },
  { key: "matcha-powder", name: "Matcha powder", category: "Supplies", tracked: true, variants: [{ name: "Regular", unit: "kg", price: 300000, cost: 180000, sku: "KK-MTP", lowStock: "0.5" }], popularity: 0, where: [] },
];

export type Modifier = { id: string; name: string; priceDelta: number };
export type Variant = { id: string; name: string; price: number; unit: UnitSymbol; tracked: boolean; share: number };
export type Item = Omit<ItemDef, "variants"> & { id: string; variants: Variant[] };

export type Catalog = {
  items: Record<string, Item>;
  groups: {
    milk: { whole: Modifier; oat: Modifier };
    extras: { shot: Modifier; vanilla: Modifier; seaSalt: Modifier };
    sweetness: Modifier[];
  };
  /** A product's only (or named) variant. */
  variant: (key: string, name?: string) => Variant;
};

/** Grams of a modifier's stock per drink, as written on the modifier. */
export const MILK_PER_DRINK = "0.200";
export const BEANS_PER_SHOT = "0.018";

/** The base seed's general-store categories: archived, as an admin would, since this is a café. */
const GENERAL_STORE = ["Beverages", "Bakery", "Grocery", "Snacks", "Household", "Apparel", "Hardware"];

/**
 * Categories, the supplies and products, the modifier groups, and the
 * Register's quick keys (#48), through the same services as the app. Products
 * start with no stock: it all arrives through deliveries in the history.
 */
export async function seedCatalog(people: People): Promise<Catalog> {
  const viewer = { id: people.owner.id, canViewCost: true };

  for (const category of await prisma.category.findMany({ where: { name: { in: GENERAL_STORE } } })) {
    await CatalogService.updateCategory(category.id, { status: "ARCHIVED" });
  }
  const categories = new Map<string, string>();
  for (const name of [...new Set(ITEMS.map((i) => i.category))]) {
    const existing = await prisma.category.findFirst({ where: { name } });
    categories.set(name, existing?.id ?? (await CatalogService.createCategory(name)).id);
  }
  const units = new Map((await prisma.unit.findMany()).map((u) => [u.symbol, u.id]));

  const items: Record<string, Item> = {};
  const create = async (def: ItemDef, groupIds: string[]) => {
    const product = await ProductService.create(viewer, {
      name: def.name,
      description: def.description ?? null,
      categoryId: categories.get(def.category)!,
      imageFileId: null,
      modifierGroupIds: groupIds,
      variants: def.variants.map((v) => ({
        name: v.name,
        unitId: units.get(v.unit)!,
        sku: v.sku,
        barcode: v.barcode ?? null,
        price: v.price,
        cost: v.cost,
        trackStock: def.tracked,
        initialStock: null,
        lowStockThreshold: v.lowStock ?? null,
      })),
    });
    items[def.key] = {
      ...def,
      id: product.id,
      variants: def.variants.map((v) => ({
        id: product.variants.find((pv) => pv.name === v.name)!.id,
        name: v.name,
        price: v.price,
        unit: v.unit,
        tracked: def.tracked,
        share: v.share ?? 1,
      })),
    };
  };

  // Supplies first: the modifiers use their stock.
  for (const def of ITEMS.filter((i) => i.category === "Supplies")) await create(def, []);
  const variantOf = (key: string) => items[key].variants[0].id;

  const modifierViewer = { canViewCost: true };
  const milk = await ModifierService.create(modifierViewer, {
    name: "Milk",
    minSelect: 1,
    maxSelect: 1,
    modifiers: [
      { name: "Whole milk", priceDelta: 0, costDelta: null, variantId: variantOf("whole-milk"), stockQuantity: MILK_PER_DRINK },
      { name: "Oat milk", priceDelta: 2000, costDelta: null, variantId: variantOf("oat-milk"), stockQuantity: MILK_PER_DRINK },
    ],
  });
  const extras = await ModifierService.create(modifierViewer, {
    name: "Extras",
    minSelect: 0,
    maxSelect: 2,
    modifiers: [
      { name: "Extra shot", priceDelta: 3000, costDelta: null, variantId: variantOf("beans"), stockQuantity: BEANS_PER_SHOT },
      { name: "Vanilla syrup", priceDelta: 2500, costDelta: 400, variantId: null, stockQuantity: null },
      { name: "Sea salt cream", priceDelta: 3500, costDelta: 1100, variantId: null, stockQuantity: null },
    ],
  });
  const sweetness = await ModifierService.create(modifierViewer, {
    name: "Sweetness",
    minSelect: 0,
    maxSelect: 1,
    modifiers: ["Regular sweet", "Less sweet", "Half sweet", "No sugar"].map((name) => ({
      name,
      priceDelta: 0,
      costDelta: null,
      variantId: null,
      stockQuantity: null,
    })),
  });
  // Last summer's add-on: no longer offered, kept because old sales name it.
  const toppings = await ModifierService.create(modifierViewer, {
    name: "Toppings",
    minSelect: 0,
    maxSelect: 1,
    modifiers: [{ name: "Brown sugar pearls", priceDelta: 2000, costDelta: 500, variantId: null, stockQuantity: null }],
  });
  await ModifierService.setStatus(modifierViewer, toppings.id, "ARCHIVED");

  const groupIds: Record<GroupKey, string> = { milk: milk.id, extras: extras.id, sweetness: sweetness.id };
  for (const def of ITEMS.filter((i) => i.category !== "Supplies")) {
    await create(def, (def.groups ?? []).map((g) => groupIds[g]));
  }

  const pinned = ITEMS.filter((i) => i.pinned !== undefined).sort((a, b) => a.pinned! - b.pinned!);
  await ProductService.setPinned(viewer, pinned.map((i) => items[i.key].id));

  const mod = (group: { modifiers: { id: string; name: string; priceDelta: number }[] }, name: string) => {
    const m = group.modifiers.find((x) => x.name === name)!;
    return { id: m.id, name: m.name, priceDelta: m.priceDelta };
  };
  return {
    items,
    groups: {
      milk: { whole: mod(milk, "Whole milk"), oat: mod(milk, "Oat milk") },
      extras: { shot: mod(extras, "Extra shot"), vanilla: mod(extras, "Vanilla syrup"), seaSalt: mod(extras, "Sea salt cream") },
      sweetness: sweetness.modifiers.map((m) => ({ id: m.id, name: m.name, priceDelta: m.priceDelta })),
    },
    variant: (key, name) => {
      const item = items[key];
      return name ? item.variants.find((v) => v.name === name)! : item.variants[0];
    },
  };
}

/** A seasonal product goes off the menu. */
export async function archiveSeasonal(people: People, catalog: Catalog) {
  const viewer = { id: people.owner.id, canViewCost: true };
  for (const item of Object.values(catalog.items).filter((i) => i.seasonal)) {
    await ProductService.setStatus(viewer, item.id, "ARCHIVED");
  }
}
