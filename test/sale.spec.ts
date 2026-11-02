import { expect } from "chai";
import request from "supertest";
import crypto from "crypto";
import { describe, it, before, beforeEach, after } from "mocha";
import app from "../src/app";
import prisma from "../src/utils/prisma";
import RedisUtil from "../src/utils/redis.util";
import JwtUtil from "../src/utils/jwt.util";
import { hasTestDatabase, resetCatalog, resetDatabase } from "./db";
import type { Permission, Role } from "../src/generated/prisma/client";

describe("Sales", () => {
  const originalUseConnection = RedisUtil.useConnection;

  before(() => {
    RedisUtil.useConnection = (() => ({ get: async () => null })) as any;
  });

  after(() => {
    RedisUtil.useConnection = originalUseConnection;
  });

  const bearer = (userId: string, role: Role, permissions: Permission[] = []) =>
    `Bearer ${JwtUtil.signAccessToken({ userId, role, permissions })}`;
  const admin = () => bearer("admin-1", "ADMIN");
  const cashier = () => bearer("emp-1", "EMPLOYEE");
  const otherCashier = () => bearer("emp-2", "EMPLOYEE");

  describe("access and validation", () => {
    it("needs a session, and only admins void or refund", async () => {
      expect((await request(app).post("/api/sales").send({})).status).to.equal(401);
      const checks = [
        request(app).post("/api/sales/x/void").set("Authorization", cashier()).send({ reason: "Oops" }),
        request(app).post("/api/sales/x/refunds").set("Authorization", cashier()).send({}),
      ];
      for (const res of await Promise.all(checks)) expect(res.status).to.equal(403);
    });

    it("needs at least one item, and a reason for an order discount", async () => {
      const send = (body: object) => request(app).post("/api/sales").set("Authorization", cashier()).send(body);
      expect((await send({ items: [], payments: [] })).status).to.equal(400);
      const noReason = await send({
        items: [{ variantId: "v", quantity: "1" }],
        orderDiscount: { type: "PERCENT", value: 10 },
        payments: [],
      });
      expect(noReason.status).to.equal(400);
    });
  });

  describe("with a database", function () {
    before(async function () {
      if (!hasTestDatabase()) return this.skip();
      await resetDatabase([
        { id: "admin-1", role: "ADMIN" },
        { id: "emp-1", role: "EMPLOYEE" },
        { id: "emp-2", role: "EMPLOYEE" },
      ]);
    });

    beforeEach(resetCatalog);

    /** A one-variant product, through the API. Returns the variant id. */
    async function item(name: string, price: number, stock: string | null, unitId = "unit-pc") {
      const res = await request(app)
        .post("/api/products")
        .set("Authorization", admin())
        .send({
          name,
          variants: [
            { name: "Regular", unitId, price, cost: 3000, trackStock: stock !== null, initialStock: stock },
          ],
        });
      expect(res.status, JSON.stringify(res.body)).to.equal(201);
      return res.body.message.variants[0].id as string;
    }

    const checkout = (body: object, token = cashier()) =>
      request(app).post("/api/sales").set("Authorization", token).send(body);
    const cash = (amount: number) => [{ method: "CASH", amount }];
    const onHand = async (variantId: string) =>
      (await prisma.stockLevel.findFirstOrThrow({ where: { variantId } })).quantity.toString();

    it("rings up a cash sale at catalog prices, gives change and takes the stock", async () => {
      const coffee = await item("Coffee", 4500, "10");
      const rice = await item("Rice", 8000, "5", "unit-kg");

      const res = await checkout({
        items: [
          // A price sent by the register is ignored: prices come from the catalog.
          { variantId: coffee, quantity: "2", unitPrice: 1 },
          { variantId: rice, quantity: "1.25" },
        ],
        payments: cash(20000),
      });
      expect(res.status, JSON.stringify(res.body)).to.equal(201);
      const sale = res.body.message;
      expect(sale).to.include({ status: "COMPLETED", subtotal: 19000, total: 19000, amountPaid: 20000, change: 1000 });
      expect(sale.cashier.id).to.equal("emp-1");
      expect(sale.items.map((i: any) => [i.productName, i.quantity, i.unitPrice, i.lineTotal])).to.deep.equal([
        ["Coffee", "2", 4500, 9000],
        ["Rice", "1.250", 8000, 10000],
      ]);
      expect(sale.items[0]).to.not.have.property("unitCost");

      expect(await onHand(coffee)).to.equal("8");
      expect(await onHand(rice)).to.equal("3.75");
      const movement = await prisma.stockMovement.findFirstOrThrow({ where: { variantId: coffee, type: "SALE" } });
      expect(movement.saleId).to.equal(sale.id);
      expect(movement.quantity.toString()).to.equal("-2");
    });

    it("numbers receipts in order", async () => {
      const tea = await item("Tea", 2000, null);
      const first = await checkout({ items: [{ variantId: tea, quantity: "1" }], payments: cash(2000) });
      const second = await checkout({ items: [{ variantId: tea, quantity: "1" }], payments: cash(2000) });
      expect(second.body.message.receiptNo).to.equal(first.body.message.receiptNo + 1);
    });

    it("refuses to sell more than is on hand, and writes nothing", async () => {
      const bread = await item("Bread", 5000, "2");
      const res = await checkout({ items: [{ variantId: bread, quantity: "3" }], payments: cash(15000) });
      expect(res.status).to.equal(409);
      expect(res.body.message).to.equal("Only 2 pc of Bread left.");
      expect(await onHand(bread)).to.equal("2");
      expect(await prisma.sale.count()).to.equal(0);
    });

    it("counts the same item on two lines against its stock once", async () => {
      const soda = await item("Soda", 3000, "3");
      const res = await checkout({
        items: [
          { variantId: soda, quantity: "2" },
          { variantId: soda, quantity: "2" },
        ],
        payments: cash(12000),
      });
      expect(res.status).to.equal(409);
    });

    it("charges once when the same checkout is sent twice", async () => {
      const juice = await item("Juice", 6000, "10");
      const body = {
        clientRequestId: crypto.randomUUID(),
        items: [{ variantId: juice, quantity: "1" }],
        payments: cash(6000),
      };
      const [a, b] = await Promise.all([checkout(body), checkout(body)]);
      expect(a.body.message.id).to.equal(b.body.message.id);
      expect(await prisma.sale.count()).to.equal(1);
      expect(await onHand(juice)).to.equal("9");
    });

    it("sells the last items to exactly as many checkouts as there is stock", async () => {
      const cake = await item("Cake", 10000, "3");
      const results = await Promise.all(
        Array.from({ length: 6 }, () => checkout({ items: [{ variantId: cake, quantity: "1" }], payments: cash(10000) })),
      );
      expect(results.filter((r) => r.status === 201)).to.have.length(3);
      expect(results.filter((r) => r.status === 409)).to.have.length(3);
      expect(await onHand(cake)).to.equal("0");
    });

    it("applies the Senior/PWD discount only with an ID, and never with an order discount", async () => {
      const meal = await item("Meal", 11200, null);
      const noId = await checkout({ items: [{ variantId: meal, quantity: "1", special: true }], payments: cash(11200) });
      expect(noId.status).to.equal(400);

      const ok = await checkout({
        items: [{ variantId: meal, quantity: "1", special: true }],
        specialDiscount: { type: "SENIOR", idNumber: "SC-12345", name: "Juan dela Cruz" },
        payments: cash(10000),
      });
      expect(ok.status, JSON.stringify(ok.body)).to.equal(201);
      // Non-VAT store (as in test setup): 20% of ₱112.00
      expect(ok.body.message).to.include({ total: 8960, discountTotal: 2240, change: 1040 });
      expect(ok.body.message.specialDiscount).to.deep.equal({ type: "SENIOR", idNumber: "SC-12345", name: "Juan dela Cruz" });

      const stacked = await checkout({
        items: [{ variantId: meal, quantity: "1", special: true }],
        specialDiscount: { type: "PWD", idNumber: "PWD-1", name: "Ana" },
        orderDiscount: { type: "PERCENT", value: 5, reason: "Promo" },
        payments: cash(10000),
      });
      expect(stacked.status).to.equal(400);
    });

    it("takes split payments and says what's still owed", async () => {
      const shirt = await item("Shirt", 50000, null);
      const short = await checkout({
        items: [{ variantId: shirt, quantity: "1" }],
        payments: [
          { method: "GCASH", amount: 20000, reference: "GC-1" },
          { method: "CASH", amount: 20000 },
        ],
      });
      expect(short.status).to.equal(400);
      expect(short.body.message).to.equal("₱100.00 is still owed.");

      const ok = await checkout({
        items: [{ variantId: shirt, quantity: "1" }],
        orderDiscount: { type: "AMOUNT", value: 5000, reason: "Loyal customer" },
        payments: [
          { method: "GCASH", amount: 20000, reference: "GC-1" },
          { method: "CASH", amount: 30000 },
        ],
      });
      expect(ok.body.message).to.include({ total: 45000, change: 5000, orderDiscountReason: "Loyal customer" });
      expect(ok.body.message.payments).to.have.length(2);
    });

    it("refuses items that aren't for sale anymore", async () => {
      const old = await item("Old stock", 1000, "5");
      const variant = await prisma.productVariant.findUniqueOrThrow({ where: { id: old } });
      await request(app).post(`/api/products/${variant.productId}/archive`).set("Authorization", admin());
      const res = await checkout({ items: [{ variantId: old, quantity: "1" }], payments: cash(1000) });
      expect(res.status).to.equal(400);
      expect(res.body.message).to.equal("Old stock isn't for sale anymore.");
    });

    it("shows employees only their own sales", async () => {
      const gum = await item("Gum", 500, null);
      const mine = await checkout({ items: [{ variantId: gum, quantity: "1" }], payments: cash(500) });
      await checkout({ items: [{ variantId: gum, quantity: "1" }], payments: cash(500) }, otherCashier());

      const list = await request(app).get("/api/sales").set("Authorization", cashier());
      expect(list.body.message.items.map((s: any) => s.id)).to.deep.equal([mine.body.message.id]);
      const all = await request(app).get("/api/sales").set("Authorization", admin());
      expect(all.body.message.total).to.equal(2);

      const theirs = await request(app).get(`/api/sales/${mine.body.message.id}`).set("Authorization", otherCashier());
      expect(theirs.status).to.equal(404);

      // By receipt number (as scanned off the receipt), with the same visibility.
      const printed = String(mine.body.message.receiptNo).padStart(6, "0");
      const byNumber = await request(app).get(`/api/sales/receipt/${printed}`).set("Authorization", cashier());
      expect(byNumber.status).to.equal(200);
      expect(byNumber.body.message.id).to.equal(mine.body.message.id);
      expect((await request(app).get(`/api/sales/receipt/${printed}`).set("Authorization", otherCashier())).status).to.equal(404);
      expect((await request(app).get("/api/sales/receipt/abc").set("Authorization", cashier())).status).to.equal(400);
    });

    it("sums, filters and exports the same sales the list shows", async () => {
      const gum = await item("Gum", 500, null);
      await checkout({ items: [{ variantId: gum, quantity: "2" }], payments: cash(1000) });
      await checkout({ items: [{ variantId: gum, quantity: "1" }], payments: cash(500) }, otherCashier());
      const voided = await checkout({ items: [{ variantId: gum, quantity: "1" }], payments: cash(500) });
      await request(app)
        .post(`/api/sales/${voided.body.message.id}/void`)
        .set("Authorization", admin())
        .send({ reason: "Wrong items" });

      const summary = (await request(app).get("/api/sales/summary").set("Authorization", admin())).body.message;
      expect(summary).to.include({ sales: 2, gross: 1500, refunded: 0, net: 1500, average: 750, voided: 1, voidedTotal: 500 });

      // An employee's totals are only their own, whatever cashier they ask for.
      const mine = await request(app).get("/api/sales/summary?cashierId=emp-2").set("Authorization", cashier());
      expect(mine.body.message).to.include({ sales: 1, net: 1000, voided: 1 });

      const byMethod = await request(app).get("/api/sales?method=GCASH").set("Authorization", admin());
      expect(byMethod.body.message.total).to.equal(0);
      expect((await request(app).get("/api/sales?method=BITCOIN").set("Authorization", admin())).status).to.equal(400);

      const exported = (await request(app).get("/api/sales/export").set("Authorization", admin())).body.message;
      expect(exported.truncated).to.equal(false);
      expect(exported.rows).to.have.length(3);
      expect(exported.rows[0]).to.include({ status: "VOIDED", total: 500, refunded: 0, items: 1 });
    });

    it("voids a sale and puts the stock back, once", async () => {
      const milk = await item("Milk", 9000, "10");
      const sale = (await checkout({ items: [{ variantId: milk, quantity: "4" }], payments: cash(36000) })).body.message;
      expect(await onHand(milk)).to.equal("6");

      const voided = await request(app).post(`/api/sales/${sale.id}/void`).set("Authorization", admin()).send({ reason: "Wrong item" });
      expect(voided.status).to.equal(200);
      expect(voided.body.message.status).to.equal("VOIDED");
      expect(voided.body.message.voided).to.include({ by: "admin-1", reason: "Wrong item" });
      expect(await onHand(milk)).to.equal("10");

      const again = await request(app).post(`/api/sales/${sale.id}/void`).set("Authorization", admin()).send({ reason: "Again" });
      expect(again.status).to.equal(409);
    });

    it("refunds part of a line, then the rest, to the exact centavo", async () => {
      const eggs = await item("Eggs", 1000, "30");
      // 3 × ₱10.00 with ₱1.00 off the order: ₱29.00 doesn't split evenly by 3.
      const sale = (
        await checkout({
          items: [{ variantId: eggs, quantity: "3" }],
          orderDiscount: { type: "AMOUNT", value: 100, reason: "Promo" },
          payments: cash(2900),
        })
      ).body.message;
      const line = sale.items[0];
      const refund = (quantity: string) =>
        request(app)
          .post(`/api/sales/${sale.id}/refunds`)
          .set("Authorization", admin())
          .send({ items: [{ saleItemId: line.id, quantity }], reason: "Cracked" });

      const first = await refund("1");
      expect(first.status, JSON.stringify(first.body)).to.equal(201);
      expect(first.body.message.status).to.equal("PARTIALLY_REFUNDED");
      expect(first.body.message.refunds[0].amount).to.equal(967);

      expect((await refund("3")).status).to.equal(400);

      const rest = await refund("2");
      expect(rest.body.message.status).to.equal("REFUNDED");
      expect(rest.body.message.refunds.map((r: any) => r.amount)).to.deep.equal([967, 1933]);
      expect(rest.body.message.items[0]).to.include({ refundedQuantity: "3", refundedAmount: 2900 });
      expect(await onHand(eggs)).to.equal("30");

      const voidAfter = await request(app).post(`/api/sales/${sale.id}/void`).set("Authorization", admin()).send({ reason: "x" });
      expect(voidAfter.status).to.equal(409);
    });
  });
});
