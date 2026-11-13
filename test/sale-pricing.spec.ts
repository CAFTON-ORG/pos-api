import { expect } from "chai";
import { describe, it } from "mocha";
import { Prisma } from "../src/generated/prisma/client";
import {
  chooseModifiers,
  priceSale,
  settlePayments,
  unitPriceWithModifiers,
  type LineToPrice,
  type PricedSale,
} from "../src/utils/sale-pricing.util";

const line = (unitPrice: number, quantity = "1", extra: Partial<LineToPrice> = {}): LineToPrice => ({
  label: "Item",
  unitPrice,
  quantity: new Prisma.Decimal(quantity),
  lineDiscount: 0,
  special: false,
  ...extra,
});

/** Every sale must add up to the centavo, however it was priced. */
function expectBalanced(sale: PricedSale, vatRegistered: boolean) {
  expect(sale.subtotal - sale.lessVat - sale.discountTotal).to.equal(sale.total);
  expect(sale.lines.reduce((s, l) => s + l.lineTotal, 0)).to.equal(sale.total);
  if (vatRegistered) expect(sale.vatableSales + sale.vatAmount + sale.vatExemptSales).to.equal(sale.total);
}

describe("Sale pricing", () => {
  it("adds up plain lines, including by weight", () => {
    // 2 × ₱45.00, and 1.25 kg × ₱80.00/kg
    const sale = priceSale([line(4500, "2"), line(8000, "1.25")], null, false);
    expect(sale.lines.map((l) => l.lineTotal)).to.deep.equal([9000, 10000]);
    expect(sale).to.include({ subtotal: 19000, discountTotal: 0, total: 19000, vatableSales: 0, vatAmount: 0 });
    expectBalanced(sale, false);
  });

  it("rounds a weighed line to the nearest centavo, half up", () => {
    // 0.333 kg × ₱1.50/kg = 49.95 centavos → 50
    expect(priceSale([line(150, "0.333")], null, false).total).to.equal(50);
  });

  it("splits a VAT-inclusive total into VATable sales and 12% VAT", () => {
    const sale = priceSale([line(11200)], null, true);
    expect(sale).to.include({ total: 11200, vatableSales: 10000, vatAmount: 1200, vatExemptSales: 0 });
    expectBalanced(sale, true);
  });

  it("takes VAT off a Senior/PWD item and then 20% (VAT-registered store)", () => {
    // ₱112.00 → VAT-exclusive ₱100.00 → 20% off → ₱80.00, VAT-exempt
    const sale = priceSale([line(11200, "1", { special: true })], null, true);
    expect(sale.lines[0]).to.include({ vatRemoved: 1200, specialDiscount: 2000, lineTotal: 8000, vatExempt: true });
    expect(sale).to.include({ subtotal: 11200, lessVat: 1200, discountTotal: 2000, total: 8000, vatExemptSales: 8000, vatAmount: 0 });
    expectBalanced(sale, true);
  });

  it("gives 20% off a Senior/PWD item at a non-VAT store", () => {
    const sale = priceSale([line(11200, "1", { special: true })], null, false);
    expect(sale.lines[0]).to.include({ vatRemoved: 0, specialDiscount: 2240, lineTotal: 8960 });
    expect(sale).to.include({ lessVat: 0, total: 8960, vatExemptSales: 0 });
  });

  it("mixes Senior/PWD and regular items on one VAT-registered sale", () => {
    const sale = priceSale([line(11200, "1", { special: true }), line(5600)], null, true);
    expect(sale).to.include({ total: 13600, vatExemptSales: 8000, vatableSales: 5000, vatAmount: 600 });
    expectBalanced(sale, true);
  });

  it("shares an order discount across the lines so it adds up exactly", () => {
    // ₱10.00 off ₱100.00 + ₱33.33 + ₱33.33, which can't split evenly
    const sale = priceSale([line(10000), line(3333), line(3333)], { type: "AMOUNT", value: 1000 }, true);
    expect(sale.orderDiscount).to.equal(1000);
    expect(sale.lines.reduce((s, l) => s + l.orderDiscount, 0)).to.equal(1000);
    expect(sale.total).to.equal(15666);
    expectBalanced(sale, true);
  });

  it("takes a percentage order discount", () => {
    const sale = priceSale([line(4500, "2"), line(1000)], { type: "PERCENT", value: 10 }, false);
    expect(sale).to.include({ orderDiscount: 1000, total: 9000 });
  });

  it("applies a line discount before the order discount", () => {
    const sale = priceSale([line(5000, "1", { lineDiscount: 500 }), line(5000)], { type: "AMOUNT", value: 950 }, false);
    expect(sale).to.include({ subtotal: 10000, discountTotal: 1450, total: 8550 });
    expectBalanced(sale, false);
  });

  it("refuses discounts that stack or exceed the amount", () => {
    expect(() => priceSale([line(1000, "1", { special: true })], { type: "PERCENT", value: 5 }, true)).to.throw(
      "A Senior/PWD discount can't be combined with an order discount.",
    );
    expect(() => priceSale([line(1000, "1", { special: true, lineDiscount: 100 })], null, true)).to.throw(
      "can't have another discount",
    );
    expect(() => priceSale([line(1000, "1", { lineDiscount: 1001 })], null, false)).to.throw("more than the item");
    expect(() => priceSale([line(1000)], { type: "AMOUNT", value: 1001 }, false)).to.throw("more than the sale");
  });

  describe("modifiers", () => {
    // "Iced Coffee 16 oz" ₱120.00 + extra shot ₱30.00 + oat milk ₱25.00 = ₱175.00 per cup.
    const milk = {
      id: "g-milk",
      name: "Milk",
      minSelect: 1,
      maxSelect: 1,
      active: true,
      modifiers: [
        { id: "m-whole", priceDelta: 0 },
        { id: "m-oat", priceDelta: 2500 },
      ],
    };
    const extras = {
      id: "g-extras",
      name: "Extras",
      minSelect: 0,
      maxSelect: 2,
      active: true,
      modifiers: [
        { id: "m-shot", priceDelta: 3000 },
        { id: "m-syrup", priceDelta: 1500 },
        { id: "m-cream", priceDelta: 2000 },
      ],
    };
    const cup = (ids: string[]) =>
      unitPriceWithModifiers(
        12000,
        chooseModifiers("Iced Coffee 16 oz", [milk, extras], ids).map((c) => c.modifier),
      );

    it("adds the chosen modifiers to the item's price, in the product's order", () => {
      expect(cup(["m-shot", "m-oat"])).to.equal(17500);
      const chosen = chooseModifiers("Iced Coffee", [milk, extras], ["m-shot", "m-oat"]);
      expect(chosen.map((c) => c.modifier.id)).to.deep.equal(["m-oat", "m-shot"]);
      expect(cup(["m-whole"])).to.equal(12000);
    });

    it("enforces each group's minimum and maximum, and only what's offered", () => {
      expect(() => cup([])).to.throw("choose 1 for Milk");
      expect(() => cup(["m-whole", "m-oat"])).to.throw("choose at most 1 for Milk");
      expect(() => cup(["m-oat", "m-shot", "m-syrup", "m-cream"])).to.throw("choose at most 2 for Extras");
      expect(() => cup(["m-oat", "m-oat"])).to.throw("choose each option once");
      expect(() => cup(["m-oat", "m-gone"])).to.throw("isn't offered anymore");
      // An archived group is neither required nor choosable.
      const archived = { ...milk, active: false };
      expect(chooseModifiers("Tea", [archived], [])).to.deep.equal([]);
      expect(() => chooseModifiers("Tea", [archived], ["m-oat"])).to.throw("isn't offered anymore");
    });

    it("prices modifier lines with a line discount and an order discount", () => {
      // 2 cups at ₱175.00, ₱10.00 off the line, then 10% off the order.
      const sale = priceSale(
        [line(cup(["m-oat", "m-shot"]), "2", { lineDiscount: 1000 })],
        { type: "PERCENT", value: 10 },
        true,
      );
      expect(sale).to.include({
        subtotal: 35000,
        orderDiscount: 3400,
        total: 30600,
        vatableSales: 27321,
        vatAmount: 3279,
      });
      expectBalanced(sale, true);
    });

    it("gives the Senior/PWD discount on the full line, modifiers included", () => {
      // ₱175.00 → VAT-exclusive ₱156.25 → 20% off → ₱125.00
      const vat = priceSale([line(cup(["m-oat", "m-shot"]), "1", { special: true })], null, true);
      expect(vat.lines[0]).to.include({ vatRemoved: 1875, specialDiscount: 3125, lineTotal: 12500, vatExempt: true });
      expectBalanced(vat, true);
      // Non-VAT store: 20% of ₱175.00
      const plain = priceSale([line(cup(["m-oat", "m-shot"]), "1", { special: true })], null, false);
      expect(plain).to.include({ discountTotal: 3500, total: 14000 });
    });

    it("splits VAT on a modifier line like any other", () => {
      const sale = priceSale(
        [line(cup(["m-whole", "m-syrup"]), "3"), line(5600)],
        { type: "AMOUNT", value: 500 },
        true,
      );
      expect(sale.total).to.equal(3 * 13500 + 5600 - 500);
      expectBalanced(sale, true);
    });
  });

  describe("payments", () => {
    it("gives change from cash", () => {
      expect(settlePayments(8550, [{ method: "CASH", amount: 10000 }])).to.deep.equal({ amountPaid: 10000, change: 1450 });
    });

    it("accepts a split between GCash and cash", () => {
      expect(
        settlePayments(8550, [
          { method: "GCASH", amount: 5000 },
          { method: "CASH", amount: 4000 },
        ]),
      ).to.deep.equal({ amountPaid: 9000, change: 450 });
    });

    it("says how much is still owed", () => {
      expect(() => settlePayments(8550, [{ method: "CASH", amount: 8000 }])).to.throw("₱5.50 is still owed.");
    });

    it("won't give change on GCash or card", () => {
      expect(() => settlePayments(8550, [{ method: "CARD", amount: 9000 }])).to.throw("can't be more than what's owed");
    });
  });
});
