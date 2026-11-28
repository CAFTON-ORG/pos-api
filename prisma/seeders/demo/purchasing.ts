import prisma from "../../../src/utils/prisma";
import TenantContext from "../../../src/utils/tenant-context";
import SupplierService from "../../../src/services/supplier.service";
import PurchaseOrderService from "../../../src/services/purchase-order.service";
import GoodsReceiptService from "../../../src/services/goods-receipt.service";
import SupplierInvoiceService from "../../../src/services/supplier-invoice.service";
import SupplierPaymentService from "../../../src/services/supplier-payment.service";
import PurchaseReturnService from "../../../src/services/purchase-return.service";
import TransferService from "../../../src/services/transfer.service";
import InventoryService from "../../../src/services/inventory.service";
import type { SupplierPaymentMethod } from "../../../src/generated/prisma/client";
import { calendarDate, hhmm, weekday } from "./clock";
import type { Item, Where } from "./catalog.seeder";
import { ownerViewer, stockViewer } from "./people.seeder";
import {
  dailyDemand,
  dailySupplyUse,
  openStores,
  qty,
  storeId,
  type Event,
  type SupplierKey,
  type World,
} from "./world";

type SupplierDef = {
  key: SupplierKey;
  name: string;
  code: string;
  contactName: string;
  phone: string;
  email: string;
  address: string;
  tin: string | null;
  paymentTermsDays: number;
  /** VAT on their invoices, as a share of the subtotal (0: not VAT-registered). */
  vat: number;
  invoicePrefix: string;
  pays: SupplierPaymentMethod;
};

/** Kusina Supply Co. is the landing page's supplier (pos-web `sample-cafe.ts`). */
const SUPPLIERS: SupplierDef[] = [
  { key: "kusina", name: "Kusina Supply Co.", code: "KSC", contactName: "Rowena Tan", phone: "02 8712 4400", email: "orders@kusinasupply.example.com", address: "45 Banawe St., Quezon City", tin: "009-876-543-00000", paymentTermsDays: 30, vat: 0.12, invoicePrefix: "KSC-", pays: "BANK_TRANSFER" },
  { key: "bakery", name: "Dos Hermanas Bakeshop", code: "DHB", contactName: "Luz Hermosa", phone: "0918 220 3141", email: "doshermanas@example.com", address: "7 Kamuning Rd., Quezon City", tin: null, paymentTermsDays: 7, vat: 0, invoicePrefix: "DH-", pays: "CASH" },
  { key: "roaster", name: "Benguet Highland Roasters", code: "BHR", contactName: "Arnel Bagtang", phone: "0920 555 7781", email: "wholesale@benguetroasters.example.com", address: "Km. 5, La Trinidad, Benguet", tin: "212-334-556-00000", paymentTermsDays: 15, vat: 0, invoicePrefix: "BHR-", pays: "CHECK" },
  { key: "metro", name: "Metro Retail Distributors", code: "MRD", contactName: "Jun Villaflor", phone: "02 8634 9000", email: "ar@metroretail.example.com", address: "1200 EDSA, Mandaluyong", tin: "005-443-221-00000", paymentTermsDays: 30, vat: 0.12, invoicePrefix: "MRD-", pays: "BANK_TRANSFER" },
  { key: "dairy", name: "Island Dairy Farms", code: "IDF", contactName: "Tess Robles", phone: "0917 300 1188", email: "sales@islanddairy.example.com", address: "Brgy. San Isidro, Batangas", tin: null, paymentTermsDays: 15, vat: 0, invoicePrefix: "IDF-", pays: "CASH" },
];
const SUPPLIER = Object.fromEntries(SUPPLIERS.map((s) => [s.key, s])) as Record<SupplierKey, SupplierDef>;

/** Who supplies what, at what cost (centavos), in what packs. */
const SOURCING: Record<string, { supplier: SupplierKey; cost: number; pack: number }> = {
  beans: { supplier: "kusina", cost: 85000, pack: 1 },
  "whole-milk": { supplier: "kusina", cost: 9500, pack: 12 },
  "oat-milk": { supplier: "kusina", cost: 19000, pack: 6 },
  "matcha-powder": { supplier: "kusina", cost: 180000, pack: 0.5 },
  ensaymada: { supplier: "bakery", cost: 4500, pack: 1 },
  "ube-pandesal": { supplier: "bakery", cost: 2200, pack: 1 },
  "banana-bread": { supplier: "bakery", cost: 4800, pack: 1 },
  cookie: { supplier: "bakery", cost: 3200, pack: 1 },
  croissant: { supplier: "bakery", cost: 5500, pack: 1 },
  "drip-bags": { supplier: "roaster", cost: 21000, pack: 1 },
  "sagada-beans": { supplier: "roaster", cost: 30000, pack: 1 },
  tumbler: { supplier: "metro", cost: 32000, pack: 1 },
  tote: { supplier: "metro", cost: 15000, pack: 1 },
  water: { supplier: "metro", cost: 1500, pack: 24 },
  "banana-chips": { supplier: "metro", cost: 3000, pack: 12 },
};
/** Oat milk goes up partway through: later orders pay more, and the moving average follows. */
const OAT_MILK_NEW_COST = 21000;

const packs = (need: number, pack: number) => (need <= 0 ? 0 : Math.ceil(need / pack - 1e-9) * pack);

type Receipt = Awaited<ReturnType<typeof GoodsReceiptService.get>>;

/**
 * The store's buying and stock-keeping, played day by day alongside its sales
 * (#49). Everything goes through the purchasing and inventory services as the
 * staff would use them, so stock, movements and the moving-average cost come
 * out as they would from the app:
 *
 * - Kusina Supply Co. (milk, beans, matcha): ordered Monday per store, delivered Wednesday.
 * - Dos Hermanas Bakeshop: delivers pastries Monday, Wednesday and Friday, without an order;
 *   what's left from before is thrown out first. Invoiced weekly.
 * - The roaster and Metro: ordered for the commissary on alternate Tuesdays, delivered Thursday,
 *   and sent on to the stores by transfer every Friday.
 * - Invoices on delivery, paid on Fridays when due within the week (Metro's last ones left overdue).
 * - Supplies counted every Sunday night (the app has no recipes, so that's where the beans used go);
 *   the commissary counted every four weeks.
 * - One-offs at fixed points: price rise, returns, cancelled and draft documents, damages,
 *   and the open documents of the last few days (PO-0042 among them).
 */
export class Purchasing {
  private clerk: ReturnType<typeof stockViewer>;
  private owner: ReturnType<typeof ownerViewer>;
  private lead: { id: string; isAdmin: boolean; canViewCost: boolean };
  private bakeryItems: { receiptItemId: string; quantity: string; unitCost: number }[] = [];
  private kusinaDeliveries = 0;
  private metroDeliveries = 0;
  private transfersToMain = 0;
  private bakeryInvoices = 0;
  private invoiceOf = new Map<string, string>();
  private pendingOrders: { orderId: string; supplier: SupplierKey; short: boolean; damaged: boolean }[] = [];
  private flags = { duplicateInvoice: false, voidedPayment: false, credit: false };

  constructor(private world: World) {
    this.clerk = stockViewer(world.people);
    this.owner = ownerViewer(world.people);
    this.lead = { id: world.people.lead.id, isAdmin: false, canViewCost: false };
  }

  private get d() {
    return this.world.days;
  }

  /** A day's purchasing and stock events. */
  events(daysAgo: number): Event[] {
    const w = this.world;
    const day = weekday(daysAgo);
    const out: Event[] = [];
    const add = (time: string, run: () => Promise<void>) => out.push({ time: hhmm(time), run });
    const first = daysAgo === this.d - 1;
    const fraction = (share: number) => Math.round((this.d - 1) * share);

    if (first) {
      add("06:00", () => this.openCommissary(daysAgo));
      add("06:10", () => this.stockUp("main", daysAgo));
      add("09:00", () => this.dairyOrder(daysAgo));
    }
    if (daysAgo === w.milestones.kioskOpens) add("06:15", () => this.stockUp("kiosk", daysAgo));
    if (daysAgo === this.d - 2) add("10:00", () => this.cancelDairyOrder());
    if (daysAgo === this.d - 3) add("15:00", () => SupplierService.setStatus(w.suppliers.dairy, "ARCHIVED").then(() => undefined));

    // Bakeshop: Monday, Wednesday, Friday mornings.
    if (!first && (day === 1 || day === 3 || day === 5)) {
      for (const where of openStores(w, daysAgo)) {
        if (where === "kiosk" && daysAgo === w.milestones.kioskOpens) continue;
        add("06:20", () => this.throwOutStale(where));
        add("06:30", () => this.bakeryDelivery(where, day === 5 ? 3 : 2));
      }
    }
    if (day === 5) add("15:00", () => this.bakeryInvoice(daysAgo));

    // Kusina: order Monday, delivered Wednesday, invoiced that afternoon.
    if (day === 1 && daysAgo >= 2) {
      for (const where of openStores(w, daysAgo)) add("10:00", () => this.kusinaOrder(where, daysAgo));
    }
    if (day === 3) add("07:00", () => this.receiveOrders(daysAgo, "kusina"));
    if (day === 4) add("10:00", () => this.closeShortOrders());

    // Commissary: alternate Tuesdays, delivered Thursday; transfers out on Friday.
    const week = Math.floor((this.d - 1 - daysAgo) / 7);
    if (day === 2 && daysAgo >= 2) add("10:00", () => this.commissaryOrder(week % 2 === 0 ? "roaster" : "metro", daysAgo));
    if (day === 4) {
      add("09:00", () => this.receiveOrders(daysAgo, "roaster"));
      add("09:05", () => this.receiveOrders(daysAgo, "metro"));
    }
    if (day === 5 && !first) {
      for (const where of openStores(w, daysAgo)) {
        if (where === "kiosk" && daysAgo === w.milestones.kioskOpens) continue;
        add("08:00", () => this.restockStore(where));
      }
    }

    // Supplier payments, Friday afternoon.
    if (day === 5) add("16:00", () => this.payDue(daysAgo));

    // Counts: supplies every Sunday night, the commissary every four weeks.
    if (day === 0 && !first) for (const where of openStores(w, daysAgo)) add("21:15", () => this.countSupplies(where));
    if ((this.d - 1 - daysAgo) % 28 === 20) add("18:00", () => this.countCommissary());

    // One-offs at fixed points of the history.
    if (daysAgo === fraction(0.75)) add("10:00", () => this.cancelledReturn());
    if (daysAgo === fraction(0.7)) add("15:30", () => this.dropTumbler());
    if (daysAgo === fraction(0.55)) add("13:00", () => this.cancelledTransfer());
    if (daysAgo === fraction(0.5)) {
      add("11:00", () => this.cancelledReceipt());
      add("17:00", () => this.foundTotes());
    }
    if (daysAgo === fraction(0.4)) add("15:00", () => this.expiredOatMilkRefund());
    if (daysAgo === fraction(0.3)) add("12:00", () => this.waterCorrection());
    if (daysAgo === fraction(0.25)) add("11:00", () => this.wrongChipsReplaced(daysAgo));

    // The open documents of the last few days.
    if (daysAgo === 4) add("10:00", () => this.openMetroOrder());
    if (daysAgo === 2) {
      add("09:30", () => this.receiveOpenMetroOrder());
      add("15:00", () => this.leakingWaterReturn());
    }
    if (daysAgo === 1) {
      add("10:30", () => this.landingPageOrder());
      add("11:00", () => this.orderedRoasterOrder());
    }
    if (daysAgo === 0) {
      add("07:15", () => this.receiveLandingPageOrder());
      add("08:30", () => this.inTransitTransfer());
      add("09:00", () => this.draftTransfer());
      add("09:30", () => this.draftRoasterReceipt());
      add("10:15", () => this.draftMetroOrder());
      add("11:00", () => this.draftSquashedReturn());
    }
    return out;
  }

  // ─── Setup ────────────────────────────────────────────────────────────────

  /** The suppliers, as they were set up before the history starts. */
  static async seedSuppliers(): Promise<Record<SupplierKey, string>> {
    const ids: Partial<Record<SupplierKey, string>> = {};
    for (const s of SUPPLIERS) {
      const created = await SupplierService.create({
        name: s.name,
        code: s.code,
        contactName: s.contactName,
        phone: s.phone,
        email: s.email,
        address: s.address,
        tin: s.tin,
        paymentTermsDays: s.paymentTermsDays,
        notes: null,
      });
      ids[s.key] = created.id;
    }
    return ids as Record<SupplierKey, string>;
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────

  private item(key: string) {
    return this.world.catalog.items[key];
  }

  private itemsFrom(supplier: SupplierKey) {
    return Object.keys(SOURCING)
      .filter((key) => SOURCING[key].supplier === supplier)
      .map((key) => this.item(key));
  }

  private onHand(locationId: string, item: Item) {
    return this.world.stock.get(locationId, item.variants[0].id);
  }

  private cost(key: string, daysAgo: number) {
    // Kusina raised oat milk partway through; the store finds out from the next invoice, and orders after it pay the new price.
    if (key === "oat-milk" && this.oatPriceBilled) return OAT_MILK_NEW_COST;
    return SOURCING[key].cost;
  }

  private nextInvoiceNo(supplier: SupplierKey) {
    const n = this.world.invoiceNo[supplier]++;
    return `${SUPPLIER[supplier].invoicePrefix}${n}`;
  }

  private ref = () => `DR ${this.world.random.digits(6)}`;

  private async refresh(...locationIds: (string | null)[]) {
    for (const id of locationIds) if (id) await this.world.stock.refresh(id);
  }

  /** Puts a delivery in stock: the draft and its confirmation, as the clerk does at the door. */
  private async receive(input: Parameters<typeof GoodsReceiptService.create>[1]) {
    const draft = await GoodsReceiptService.create(this.clerk, input);
    await GoodsReceiptService.confirm(this.clerk, draft.id);
    const receipt = await GoodsReceiptService.get(this.clerk, draft.id);
    await this.refresh(receipt.location.id);
    return receipt;
  }

  /** The supplier's invoice for a delivery, entered by the bookkeeper: what was accepted, at the agreed price. */
  private async invoice(supplier: SupplierKey, receipts: Receipt[], daysAgo: number, bill?: (line: { variantId: string; unitCost: number; quantity: string }) => { unitCost: number; quantity: string }) {
    const lines = receipts.flatMap((r) =>
      r.items
        .filter((i) => Number(i.quantityAccepted) > 0)
        .map((i) => {
          const base = { variantId: i.variantId, unitCost: i.unitCost ?? 0, quantity: i.quantityAccepted };
          const billed = bill ? bill(base) : base;
          return {
            purchaseOrderItemId: i.purchaseOrderItemId,
            goodsReceiptItemId: i.id,
            quantity: billed.quantity,
            unitCost: billed.unitCost,
          };
        }),
    );
    if (lines.length === 0) return null;
    const subtotal = lines.reduce((sum, l) => sum + Math.round(Number(l.quantity) * l.unitCost), 0);
    const invoice = await SupplierInvoiceService.create(this.world.people.books.id, {
      supplierId: this.world.suppliers[supplier],
      invoiceNo: this.nextInvoiceNo(supplier),
      invoiceDate: calendarDate(daysAgo),
      vat: Math.round(subtotal * SUPPLIER[supplier].vat),
      notes: null,
      lines,
    });
    for (const r of receipts) this.invoiceOf.set(r.id, invoice.id);
    return invoice;
  }

  // ─── Opening stock ────────────────────────────────────────────────────────

  /** What the commissary had on the first day: one delivery from each of its suppliers. */
  private async openCommissary(daysAgo: number) {
    const com = this.world.people.locations.commissary;
    for (const supplier of ["roaster", "metro"] as const) {
      const lines = this.itemsFrom(supplier).map((item) => ({
        variantId: item.variants[0].id,
        quantityReceived: qty(packs(this.commissaryPar(item), SOURCING[item.key].pack), item.variants[0].unit),
        unitCost: this.cost(item.key, daysAgo),
      }));
      const receipt = await this.receive({ supplierId: this.world.suppliers[supplier], locationId: com, deliveryRef: this.ref(), notes: "Opening stock", lines });
      await this.invoice(supplier, [receipt], daysAgo);
    }
  }

  /** A store's first day: supplies and pastries delivered, retail sent over from the commissary. */
  private async stockUp(where: Where, daysAgo: number) {
    const at = storeId(this.world, where)!;
    const supplies = this.itemsFrom("kusina").map((item) => ({
      variantId: item.variants[0].id,
      quantityReceived: qty(packs(this.supplyPar(item, where), SOURCING[item.key].pack), item.variants[0].unit),
      unitCost: this.cost(item.key, daysAgo),
    }));
    const kusina = await this.receive({ supplierId: this.world.suppliers.kusina, locationId: at, deliveryRef: this.ref(), notes: "Opening stock", lines: supplies });
    await this.invoice("kusina", [kusina], daysAgo);
    await this.bakeryDelivery(where, 2);
    await this.restockStore(where);
  }

  // ─── Pars ─────────────────────────────────────────────────────────────────

  /** Supplies to have after a Kusina delivery: ten days' use, so a week's order always arrives in time. */
  private supplyPar(item: Item, where: Where) {
    return dailySupplyUse(this.world, where)[item.key] * 10;
  }

  /** Retail a store keeps: ten days of sales, and at least a few of the slow sellers on display. */
  private storePar(item: Item, where: Where) {
    return item.where.includes(where) ? Math.max(4, Math.ceil(dailyDemand(this.world, item, where) * 10)) : 0;
  }

  /** Retail the commissary keeps: four weeks for both stores (it's bought every other week), and enough to fill both shelves twice. */
  private commissaryPar(item: Item) {
    const weeks = (dailyDemand(this.world, item, "main") + dailyDemand(this.world, item, "kiosk")) * 28;
    return Math.max(weeks, 2 * (this.storePar(item, "main") + this.storePar(item, "kiosk")));
  }

  // ─── Bakeshop ─────────────────────────────────────────────────────────────

  /** Before the delivery: pastries from the last one that are past their best go in the bin. */
  private async throwOutStale(where: Where) {
    const at = storeId(this.world, where)!;
    for (const item of this.itemsFrom("bakery").filter((i) => i.where.includes(where))) {
      const left = this.onHand(at, item);
      const stale = Math.floor(left * 0.4);
      if (stale < 1) continue;
      await InventoryService.adjust(this.lead, at, item.variants[0].id, {
        type: "WASTE",
        quantity: String(stale),
        reason: "Day-old, not sold",
        reasonCode: "EXPIRED",
        override: false,
      });
    }
    await this.refresh(at);
  }

  /** Enough of each pastry for `days` days of sales. */
  private async bakeryDelivery(where: Where, days: number) {
    const at = storeId(this.world, where)!;
    const lines = this.itemsFrom("bakery")
      .filter((item) => item.where.includes(where))
      .map((item) => {
        // A busy day sells well over the average: bake for it, and some sell out late on the busiest.
        const need = Math.ceil(dailyDemand(this.world, item, where) * days * 1.5 - this.onHand(at, item));
        return { item, need };
      })
      .filter(({ need }) => need > 0)
      .map(({ item, need }) => ({ variantId: item.variants[0].id, quantityReceived: String(need), unitCost: SOURCING[item.key].cost }));
    if (lines.length === 0) return;
    const receipt = await this.receive({ supplierId: this.world.suppliers.bakery, locationId: at, deliveryRef: this.ref(), notes: null, lines });
    for (const i of receipt.items) {
      this.bakeryItems.push({ receiptItemId: i.id, quantity: i.quantityAccepted, unitCost: i.unitCost ?? 0 });
    }
  }

  /** The bakeshop bills the week's deliveries on Friday. The third one bills an extra Ensaymada (a quantity mismatch). */
  private async bakeryInvoice(daysAgo: number) {
    if (this.bakeryItems.length === 0) return;
    const items = this.bakeryItems;
    this.bakeryItems = [];
    this.bakeryInvoices++;
    const ensaymada = this.item("ensaymada").variants[0].id;
    const receiptItems = await prisma.goodsReceiptItem.findMany({
      where: { id: { in: items.map((i) => i.receiptItemId) } },
      select: { id: true, variantId: true },
    });
    let overbilled = this.bakeryInvoices !== 3;
    const lines = items.map((i) => {
      const extra = !overbilled && receiptItems.find((r) => r.id === i.receiptItemId)?.variantId === ensaymada;
      if (extra) overbilled = true;
      return { goodsReceiptItemId: i.receiptItemId, quantity: String(Number(i.quantity) + (extra ? 1 : 0)), unitCost: i.unitCost };
    });
    await SupplierInvoiceService.create(this.world.people.books.id, {
      supplierId: this.world.suppliers.bakery,
      invoiceNo: this.nextInvoiceNo("bakery"),
      invoiceDate: calendarDate(daysAgo),
      vat: 0,
      notes: "Week's deliveries",
      lines,
    });
  }

  // ─── Orders ───────────────────────────────────────────────────────────────

  private async placeOrder(supplier: SupplierKey, locationId: string, daysAgo: number, lines: { variantId: string; quantity: string; unitCost: number }[], expectedIn = 2, notes: string | null = null) {
    const order = await PurchaseOrderService.create(this.clerk, {
      supplierId: this.world.suppliers[supplier],
      locationId,
      expectedDate: calendarDate(daysAgo - expectedIn),
      notes,
      lines,
    });
    await PurchaseOrderService.order(this.clerk, order.id);
    return order;
  }

  /** Monday: a store's supplies, topped up to ten days' use. Every fifth delivery comes a case of milk short; every seventh with milk damaged. */
  private async kusinaOrder(where: Where, daysAgo: number) {
    const at = storeId(this.world, where)!;
    const lines = this.itemsFrom("kusina")
      .map((item) => ({ item, quantity: packs(this.supplyPar(item, where) - this.onHand(at, item), SOURCING[item.key].pack) }))
      .filter((l) => l.quantity > 0)
      .map(({ item, quantity }) => ({ variantId: item.variants[0].id, quantity: qty(quantity, item.variants[0].unit), unitCost: this.cost(item.key, daysAgo) }));
    if (lines.length === 0) return;
    const order = await this.placeOrder("kusina", at, daysAgo, lines);
    this.kusinaDeliveries++;
    this.pendingOrders.push({
      orderId: order.id,
      supplier: "kusina",
      short: this.kusinaDeliveries % 5 === 3,
      damaged: this.kusinaDeliveries % 7 === 5,
    });
  }

  /** Tuesday: the commissary's retail from one supplier, up to four weeks for both stores. */
  private async commissaryOrder(supplier: "roaster" | "metro", daysAgo: number) {
    const com = this.world.people.locations.commissary;
    const lines = this.itemsFrom(supplier)
      .map((item) => ({ item, quantity: packs(this.commissaryPar(item) - this.onHand(com, item), SOURCING[item.key].pack) }))
      .filter((l) => l.quantity > 0)
      .map(({ item, quantity }) => ({ variantId: item.variants[0].id, quantity: qty(quantity, "pc"), unitCost: this.cost(item.key, daysAgo) }));
    if (lines.length === 0) return;
    const order = await this.placeOrder(supplier, com, daysAgo, lines);
    if (supplier === "metro") this.metroDeliveries++;
    this.pendingOrders.push({ orderId: order.id, supplier, short: false, damaged: false });
  }

  /**
   * Delivery day: each order from the supplier arrives, is counted in and
   * invoiced. The second Metro delivery has dented water sent
   * back with the driver; the first Kusina invoice after oat milk's price rise
   * bills the new price on an order made at the old one.
   */
  private async receiveOrders(daysAgo: number, supplier: SupplierKey) {
    const due = this.pendingOrders.filter((o) => o.supplier === supplier);
    this.pendingOrders = this.pendingOrders.filter((o) => o.supplier !== supplier);
    for (const pending of due) {
      const order = await PurchaseOrderService.get(this.clerk, pending.orderId);
      const lines = order.items.map((line) => {
        const item = Object.values(this.world.catalog.items).find((i) => i.variants[0].id === line.variantId)!;
        let received = Number(line.quantityOrdered);
        let damaged = 0;
        let rejected = 0;
        if (pending.short && item.key === "whole-milk" && received > 12) received -= 12;
        if (pending.damaged && item.key === "whole-milk") damaged = 2;
        if (supplier === "metro" && this.metroDeliveries === 2 && item.key === "water" && received >= 24) rejected = 6;
        const unit = item.variants[0].unit;
        return {
          variantId: line.variantId,
          quantityReceived: qty(received, unit),
          ...(damaged > 0 && { quantityDamaged: qty(damaged, unit), rejectionReason: "Two cartons leaking" }),
          ...(rejected > 0 && { quantityRejected: qty(rejected, unit), rejectionReason: "Dented, sent back with the driver" }),
          unitCost: line.unitCost ?? null,
        };
      });
      const receipt = await this.receive({ purchaseOrderId: order.id, deliveryRef: this.ref(), notes: null, lines });
      // Whatever arrived short, damaged or turned away isn't coming again: the order is closed short.
      this.shortOrders.push(order.id);
      await this.invoiceDelivery(supplier, receipt, daysAgo);
      if (supplier === "roaster") this.afterRoasterDelivery(receipt, daysAgo);
    }
  }

  private shortOrders: string[] = [];
  private oatPriceBilled = false;

  private async invoiceDelivery(supplier: SupplierKey, receipt: Receipt, daysAgo: number) {
    const oat = this.item("oat-milk").variants[0].id;
    const raised = daysAgo <= Math.round((this.d - 1) * 0.45);
    const invoice = await this.invoice(supplier, [receipt], daysAgo, (line) => {
      if (supplier === "kusina" && raised && !this.oatPriceBilled && line.variantId === oat) {
        this.oatPriceBilled = true;
        return { ...line, unitCost: OAT_MILK_NEW_COST };
      }
      return line;
    });
    // Once, the same invoice is typed in twice with a slip in the number: the copy is voided.
    if (invoice && supplier === "kusina" && !this.flags.duplicateInvoice && daysAgo <= Math.round((this.d - 1) * 0.6)) {
      this.flags.duplicateInvoice = true;
      const copy = await SupplierInvoiceService.create(this.world.people.books.id, {
        supplierId: this.world.suppliers.kusina,
        invoiceNo: `${invoice.invoiceNo}0`,
        invoiceDate: calendarDate(daysAgo),
        vat: invoice.vat,
        subtotal: invoice.subtotal,
        notes: null,
        lines: [],
      });
      await SupplierInvoiceService.void(this.world.people.books.id, copy.id, `Entered twice: same as ${invoice.invoiceNo}.`);
    }
  }

  /** Thursday: any order that arrived short (milk short or damaged, water turned away) is closed short; the rest is not coming. */
  private async closeShortOrders() {
    for (const id of this.shortOrders) {
      const order = await PurchaseOrderService.get(this.clerk, id);
      if (order.status === "PARTIALLY_RECEIVED") await PurchaseOrderService.close(this.clerk, id);
    }
    this.shortOrders = [];
  }

  /** Friday: the stores' retail shelves topped up from the commissary, sent in the morning and checked in on arrival. */
  private async restockStore(where: Where) {
    const at = storeId(this.world, where)!;
    const com = this.world.people.locations.commissary;
    const lines = [...this.itemsFrom("roaster"), ...this.itemsFrom("metro")]
      .filter((item) => item.where.includes(where))
      .map((item) => ({ item, quantity: Math.min(this.storePar(item, where) - this.onHand(at, item), this.onHand(com, item)) }))
      .filter((l) => l.quantity > 0)
      .map(({ item, quantity }) => ({ variantId: item.variants[0].id, quantity: String(Math.floor(quantity)) }));
    if (lines.length === 0) return;
    const transfer = await TransferService.create(this.clerk, { fromLocationId: com, toLocationId: at, note: "Weekly retail restock", lines });
    await TransferService.dispatch(this.clerk, transfer.id);
    if (where === "main") this.transfersToMain++;
    // The third one to Main store arrives with a bottle of water broken on the way.
    const water = this.item("water").variants[0].id;
    const broken = where === "main" && this.transfersToMain === 3;
    await TransferService.receive(this.clerk, transfer.id, {
      lines: transfer.items.map((i) => {
        const short = broken && i.variantId === water && Number(i.quantitySent) > 1;
        return {
          itemId: i.id,
          quantityReceived: short ? String(Number(i.quantitySent) - 1) : i.quantitySent,
          discrepancyReason: short ? "Broken in transit" : null,
        };
      }),
    });
    await this.refresh(at, com);
  }

  // ─── Payments ─────────────────────────────────────────────────────────────

  /**
   * Friday: everything due within the week is paid, one payment per supplier.
   * Metro's last six weeks are held back (a disputed delivery), so some go
   * overdue. On the last Friday, half of Kusina's newest invoice is paid early.
   */
  private async payDue(daysAgo: number) {
    const open = await prisma.supplierInvoice.findMany({
      where: { status: { in: ["UNPAID", "PARTIALLY_PAID"] } },
      orderBy: { invoiceDate: "asc" },
    });
    const dueBy = calendarDate(daysAgo - 7);
    const heldFrom = calendarDate(45);
    for (const s of SUPPLIERS) {
      const id = this.world.suppliers[s.key];
      const due = open.filter(
        (inv) => inv.supplierId === id && inv.dueDate <= dueBy && !(s.key === "metro" && inv.invoiceDate >= heldFrom),
      );
      const allocations = due.map((inv) => ({ invoiceId: inv.id, amount: inv.total - inv.amountPaid - inv.amountCredited })).filter((a) => a.amount > 0);
      if (s.key === "kusina" && daysAgo <= 6) {
        const newest = open.filter((inv) => inv.supplierId === id && !due.includes(inv)).pop();
        if (newest) allocations.push({ invoiceId: newest.id, amount: Math.round((newest.total - newest.amountPaid) / 2) });
      }
      if (allocations.length === 0) continue;
      const input = {
        supplierId: id,
        method: s.pays,
        reference: s.pays === "CHECK" ? `Check ${this.world.random.digits(7)}` : s.pays === "BANK_TRANSFER" ? `BDO ${this.world.random.digits(10)}` : null,
        amount: allocations.reduce((sum, a) => sum + a.amount, 0),
        notes: null,
        allocations,
      };
      const payment = await SupplierPaymentService.create(this.world.people.books.id, input);
      // Once, a bakeshop payment is recorded twice; the second is voided.
      if (s.key === "bakery" && !this.flags.voidedPayment && daysAgo <= Math.round((this.d - 1) * 0.5)) {
        this.flags.voidedPayment = true;
        await SupplierPaymentService.void(this.world.people.books.id, payment.id, "Recorded twice: the receipt was already entered.");
        await SupplierPaymentService.create(this.world.people.books.id, input);
      }
    }
  }

  // ─── Counts ───────────────────────────────────────────────────────────────

  /**
   * Sunday night: the beans and matcha powder are counted. The app has no
   * recipes, so the shots and matcha lattes made this week show up here, as
   * the count's difference, with the usual few grams either way.
   */
  private async countSupplies(where: Where) {
    const at = storeId(this.world, where)!;
    const used = this.world.usage.get(at) ?? { shots: 0, matcha: 0 };
    this.world.usage.set(at, { shots: 0, matcha: 0 });
    const r = this.world.random;
    const lines = [
      { item: this.item("beans"), used: used.shots * 0.018 * (0.97 + r.next() * 0.1) },
      { item: this.item("matcha-powder"), used: used.matcha * 0.02 * (0.97 + r.next() * 0.1) },
    ].map(({ item, used: u }) => ({
      variantId: item.variants[0].id,
      countedQty: Math.max(0, this.onHand(at, item) - u).toFixed(3),
    }));
    await InventoryService.count(this.lead, at, { reason: "Weekly supplies count", reasonCode: null, lines });
    await this.refresh(at);
  }

  /** Every four weeks the commissary is counted in full; a canvas tote is never found. */
  private async countCommissary() {
    const com = this.world.people.locations.commissary;
    const tote = this.item("tote").variants[0].id;
    const items = [...this.itemsFrom("roaster"), ...this.itemsFrom("metro")];
    const lines = items.map((item) => {
      const onHand = this.onHand(com, item);
      const counted = item.variants[0].id === tote && onHand > 0 ? onHand - 1 : onHand;
      return { variantId: item.variants[0].id, countedQty: String(counted) };
    });
    await InventoryService.count(this.clerk, com, { reason: "Monthly count", reasonCode: "MISSING", lines });
    await this.refresh(com);
  }

  // ─── One-offs ─────────────────────────────────────────────────────────────

  /** The old milk supplier: one order, cancelled the next day when the café switched to Kusina. */
  private dairyOrderId: string | null = null;
  private async dairyOrder(daysAgo: number) {
    const milk = this.item("whole-milk").variants[0].id;
    const order = await this.placeOrder("dairy", this.world.people.locations.main, daysAgo, [{ variantId: milk, quantity: "24.000", unitCost: 9000 }]);
    this.dairyOrderId = order.id;
  }

  private async cancelDairyOrder() {
    if (this.dairyOrderId) await PurchaseOrderService.cancel(this.clerk, this.dairyOrderId);
  }

  private async dropTumbler() {
    const main = this.world.people.locations.main;
    const tumbler = this.item("tumbler");
    if (this.onHand(main, tumbler) < 1) return;
    await InventoryService.adjust(this.lead, main, tumbler.variants[0].id, {
      type: "WASTE",
      quantity: "1",
      reason: "Dropped while restocking the shelf",
      reasonCode: "DAMAGED",
      override: false,
    });
    await this.refresh(main);
  }

  private async foundTotes() {
    const com = this.world.people.locations.commissary;
    await InventoryService.adjust(this.clerk, com, this.item("tote").variants[0].id, {
      type: "ADJUSTMENT",
      quantity: "2",
      reason: "Found behind the merch shelf",
      reasonCode: "FOUND",
      override: false,
    });
    await this.refresh(com);
  }

  private async waterCorrection() {
    const main = this.world.people.locations.main;
    const water = this.item("water");
    if (this.onHand(main, water) < 3) return;
    await InventoryService.adjust(this.lead, main, water.variants[0].id, {
      type: "ADJUSTMENT",
      quantity: "-3",
      reason: "Last transfer was counted wrong",
      reasonCode: "CORRECTION",
      override: false,
    });
    await this.refresh(main);
  }

  private async cancelledTransfer() {
    const { commissary, main } = this.world.people.locations;
    const transfer = await TransferService.create(this.clerk, {
      fromLocationId: commissary,
      toLocationId: main,
      note: "Totes for the weekend",
      lines: [{ variantId: this.item("tote").variants[0].id, quantity: "2" }],
    });
    await TransferService.cancel(this.clerk, transfer.id);
  }

  private async cancelledReceipt() {
    const draft = await GoodsReceiptService.create(this.clerk, {
      supplierId: this.world.suppliers.metro,
      locationId: this.world.people.locations.commissary,
      deliveryRef: this.ref(),
      notes: "Not ours: meant for the shop next door",
      lines: [{ variantId: this.item("banana-chips").variants[0].id, quantityReceived: "24", unitCost: 3000 }],
    });
    await GoodsReceiptService.cancel(this.clerk, draft.id);
  }

  private async cancelledReturn() {
    const com = this.world.people.locations.commissary;
    const draft = await PurchaseReturnService.create(this.clerk, {
      supplierId: this.world.suppliers.roaster,
      locationId: com,
      notes: null,
      lines: [{ variantId: this.item("drip-bags").variants[0].id, fromStock: true, quantity: "1", reason: "DEFECTIVE", note: "Box crushed" }],
    });
    await PurchaseReturnService.cancel(this.clerk, draft.id);
  }

  /** Two liters of oat milk past their date go back to Kusina, who refund them. */
  private async expiredOatMilkRefund() {
    const main = this.world.people.locations.main;
    const oat = this.item("oat-milk");
    if (this.onHand(main, oat) < 2) return;
    const ret = await PurchaseReturnService.create(this.clerk, {
      supplierId: this.world.suppliers.kusina,
      locationId: main,
      notes: "Picked up by their driver",
      lines: [{ variantId: oat.variants[0].id, fromStock: true, quantity: "2.000", reason: "EXPIRED", note: "Best before last week" }],
    });
    await PurchaseReturnService.send(this.clerk, ret.id);
    await PurchaseReturnService.settle(this.owner, ret.id, { settlement: "REFUND" });
    await this.refresh(main);
  }

  /** Metro sent the wrong flavor of chips; they go back and are replaced, the replacement checked in two days later. */
  private async wrongChipsReplaced(daysAgo: number) {
    const com = this.world.people.locations.commissary;
    const chips = this.item("banana-chips");
    if (this.onHand(com, chips) < 6) return;
    const ret = await PurchaseReturnService.create(this.clerk, {
      supplierId: this.world.suppliers.metro,
      locationId: com,
      notes: null,
      lines: [{ variantId: chips.variants[0].id, fromStock: true, quantity: "6", reason: "WRONG_ITEM", note: "Sweet chili, not plain" }],
    });
    await PurchaseReturnService.send(this.clerk, ret.id);
    await PurchaseReturnService.settle(this.clerk, ret.id, { settlement: "REPLACEMENT" });
    await this.refresh(com);
    const { replacementReceiptId } = await prisma.purchaseReturn.findUniqueOrThrow({ where: { id: ret.id } });
    if (replacementReceiptId && daysAgo >= 2) {
      this.world.later.set(daysAgo - 2, [
        ...(this.world.later.get(daysAgo - 2) ?? []),
        {
          time: hhmm("09:15"),
          run: async () => {
            await GoodsReceiptService.confirm(this.clerk, replacementReceiptId);
            await this.refresh(com);
          },
        },
      ]);
    }
  }

  /**
   * The first roaster delivery after the history's midpoint has two torn bags
   * of Sagada beans: returned the next day, and credited against that
   * delivery's invoice.
   */
  private async creditTornBags(receipt: Receipt) {
    const com = this.world.people.locations.commissary;
    const sagada = receipt.items.find((i) => i.variantId === this.item("sagada-beans").variants[0].id);
    if (!sagada || this.onHand(com, this.item("sagada-beans")) < 2) return;
    const ret = await PurchaseReturnService.create(this.clerk, {
      goodsReceiptId: receipt.id,
      notes: null,
      lines: [{ variantId: sagada.variantId, goodsReceiptItemId: sagada.id, fromStock: true, quantity: "2", reason: "DEFECTIVE", note: "Torn valve" }],
    });
    await PurchaseReturnService.send(this.clerk, ret.id);
    await PurchaseReturnService.settle(this.owner, ret.id, { settlement: "CREDIT", invoiceId: this.invoiceOf.get(receipt.id) ?? null });
    await this.refresh(com);
  }

  /** Called after each roaster delivery: the first one past the midpoint gets the torn-bags return the next day. */
  private afterRoasterDelivery(receipt: Receipt, daysAgo: number) {
    if (this.flags.credit || daysAgo > Math.round((this.d - 1) * 0.6) || daysAgo < 1) return;
    this.flags.credit = true;
    this.world.later.set(daysAgo - 1, [
      ...(this.world.later.get(daysAgo - 1) ?? []),
      { time: hhmm("10:00"), run: () => this.creditTornBags(receipt) },
    ]);
  }

  // ─── The last few days ────────────────────────────────────────────────────

  private openMetroOrderId: string | null = null;

  /** Four days ago: water and chips ordered for the commissary... */
  private async openMetroOrder() {
    const com = this.world.people.locations.commissary;
    const order = await this.placeOrder("metro", com, 4, [
      { variantId: this.item("water").variants[0].id, quantity: "48", unitCost: 1500 },
      { variantId: this.item("banana-chips").variants[0].id, quantity: "24", unitCost: 3000 },
    ]);
    this.openMetroOrderId = order.id;
  }

  /** ...two days ago, half the water arrived: the order stays open, partially received. */
  private async receiveOpenMetroOrder() {
    if (!this.openMetroOrderId) return;
    const receipt = await this.receive({
      purchaseOrderId: this.openMetroOrderId,
      deliveryRef: this.ref(),
      notes: "Rest of the water to follow",
      lines: [
        { variantId: this.item("water").variants[0].id, quantityReceived: "24", unitCost: 1500 },
        { variantId: this.item("banana-chips").variants[0].id, quantityReceived: "24", unitCost: 3000 },
      ],
    });
    await this.invoice("metro", [receipt], 2);
  }

  /** Leaking water bottles, sent back two days ago: Metro hasn't settled it yet. */
  private async leakingWaterReturn() {
    const com = this.world.people.locations.commissary;
    if (this.onHand(com, this.item("water")) < 6) return;
    const ret = await PurchaseReturnService.create(this.clerk, {
      supplierId: this.world.suppliers.metro,
      locationId: com,
      notes: null,
      lines: [{ variantId: this.item("water").variants[0].id, fromStock: true, quantity: "6", reason: "DEFECTIVE", note: "Leaking caps" }],
    });
    await PurchaseReturnService.send(this.clerk, ret.id);
    await this.refresh(com);
  }

  private landingOrderId: string | null = null;

  /**
   * The landing page's PO-0042 (pos-web `sample-cafe.ts`): 10 kg of beans,
   * 24 L of milk and 24 Ensaymada from Kusina Supply Co., ₱11,860, ordered
   * yesterday and received in full this morning. Numbered 42 when the history
   * has fewer orders than that.
   */
  private async landingPageOrder() {
    const max = await prisma.purchaseOrder.aggregate({ _max: { number: true } });
    if ((max._max.number ?? 0) < 41) {
      await prisma.businessCounter.update({
        where: { businessId_kind: { businessId: TenantContext.businessId(), kind: "PURCHASE_ORDER" } },
        data: { next: 42 },
      });
    }
    const order = await this.placeOrder(
      "kusina",
      this.world.people.locations.main,
      1,
      [
        { variantId: this.item("beans").variants[0].id, quantity: "10.000", unitCost: 85000 },
        { variantId: this.item("whole-milk").variants[0].id, quantity: "24.000", unitCost: 9500 },
        { variantId: this.item("ensaymada").variants[0].id, quantity: "24", unitCost: 4500 },
      ],
      1,
      "Extra for the weekend",
    );
    this.landingOrderId = order.id;
  }

  private async receiveLandingPageOrder() {
    if (!this.landingOrderId) return;
    const order = await PurchaseOrderService.get(this.clerk, this.landingOrderId);
    const receipt = await this.receive({
      purchaseOrderId: order.id,
      deliveryRef: this.ref(),
      notes: null,
      lines: order.items.map((i) => ({ variantId: i.variantId, quantityReceived: i.quantityOrdered, unitCost: i.unitCost ?? null })),
    });
    await this.invoice("kusina", [receipt], 0);
  }

  private roasterOrderId: string | null = null;

  /** Ordered from the roaster yesterday, expected the day after tomorrow... */
  private async orderedRoasterOrder() {
    const order = await this.placeOrder(
      "roaster",
      this.world.people.locations.commissary,
      1,
      [
        { variantId: this.item("drip-bags").variants[0].id, quantity: "6", unitCost: 21000 },
        { variantId: this.item("sagada-beans").variants[0].id, quantity: "6", unitCost: 30000 },
      ],
      3,
    );
    this.roasterOrderId = order.id;
  }

  /** ...and a driver turned up early this morning: counted, not confirmed yet (a draft). */
  private async draftRoasterReceipt() {
    if (!this.roasterOrderId) return;
    await GoodsReceiptService.create(this.clerk, {
      purchaseOrderId: this.roasterOrderId,
      deliveryRef: this.ref(),
      notes: "Checking the bags before confirming",
      lines: [{ variantId: this.item("drip-bags").variants[0].id, quantityReceived: "6", unitCost: 21000 }],
    });
  }

  /** Being put together for next week: a draft order. */
  private async draftMetroOrder() {
    await PurchaseOrderService.create(this.clerk, {
      supplierId: this.world.suppliers.metro,
      locationId: this.world.people.locations.commissary,
      expectedDate: null,
      notes: "Christmas merch: confirm quantities with Bea",
      lines: [
        { variantId: this.item("tumbler").variants[0].id, quantity: "12", unitCost: 32000 },
        { variantId: this.item("tote").variants[0].id, quantity: "12", unitCost: 15000 },
      ],
    });
  }

  /** Water on its way to the kiosk right now. */
  private async inTransitTransfer() {
    const { commissary, kiosk } = this.world.people.locations;
    if (!kiosk || this.onHand(commissary, this.item("water")) < 12) return;
    const transfer = await TransferService.create(this.clerk, {
      fromLocationId: commissary,
      toLocationId: kiosk,
      note: "Extra water for the weekend",
      lines: [{ variantId: this.item("water").variants[0].id, quantity: "12" }],
    });
    await TransferService.dispatch(this.clerk, transfer.id);
    await this.refresh(commissary);
  }

  private async draftTransfer() {
    const { commissary, main } = this.world.people.locations;
    await TransferService.create(this.clerk, {
      fromLocationId: commissary,
      toLocationId: main,
      note: "Tumblers for the display",
      lines: [{ variantId: this.item("tumbler").variants[0].id, quantity: "2" }],
    });
  }

  /** Two Ensaymada came in squashed this morning: a return being written up. */
  private async draftSquashedReturn() {
    const main = this.world.people.locations.main;
    if (this.onHand(main, this.item("ensaymada")) < 2) return;
    await PurchaseReturnService.create(this.clerk, {
      supplierId: this.world.suppliers.bakery,
      locationId: main,
      notes: null,
      lines: [{ variantId: this.item("ensaymada").variants[0].id, fromStock: true, quantity: "2", reason: "DEFECTIVE", note: "Squashed in the box" }],
    });
  }
}
