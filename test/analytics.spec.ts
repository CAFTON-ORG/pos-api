import { expect } from "chai";
import request from "supertest";
import { describe, it, before, after } from "mocha";
import app from "../src/app";
import RedisUtil from "../src/utils/redis.util";
import JwtUtil from "../src/utils/jwt.util";
import { STORE_TIMEZONE } from "../src/config";
import { hasTestDatabase, resetDatabase, TEST_TENANT } from "./db";
import type { Permission, Role } from "../src/generated/prisma/client";

describe("Analytics", () => {
  const originalUseConnection = RedisUtil.useConnection;

  before(() => {
    RedisUtil.useConnection = (() => ({ get: async () => null })) as any;
  });

  after(() => {
    RedisUtil.useConnection = originalUseConnection;
  });

  const bearer = (userId: string, role: Role, permissions: Permission[] = []) =>
    `Bearer ${JwtUtil.signAccessToken({ ...TEST_TENANT, userId, role, permissions })}`;
  const admin = bearer("admin-1", "ADMIN");
  const ana = bearer("emp-1", "EMPLOYEE");
  const ben = bearer("emp-2", "EMPLOYEE");
  const report = (token: string, query = "range=7d") =>
    request(app).get(`/api/analytics/sales?${query}`).set("Authorization", token);

  it("needs a session and a known range", async () => {
    expect((await request(app).get("/api/analytics/sales")).status).to.equal(401);
    expect((await report(admin, "range=1y")).status).to.equal(400);
  });

  describe("with a database", function () {
    before(async function () {
      if (!hasTestDatabase()) return this.skip();
      // A day's worth of sales through the API takes a few seconds.
      this.timeout(20000);
      await resetDatabase([
        { id: "admin-1", role: "ADMIN" },
        { id: "emp-1", role: "EMPLOYEE" },
        { id: "emp-2", role: "EMPLOYEE" },
      ]);

      const drinks = (await request(app).post("/api/categories").set("Authorization", admin).send({ name: "Drinks" }))
        .body.message.id;
      const product = async (body: object) =>
        (await request(app).post("/api/products").set("Authorization", admin).send(body)).body.message.variants[0].id;
      const coffee = await product({
        name: "Coffee",
        categoryId: drinks,
        variants: [{ name: "Regular", unitId: "unit-pc", price: 4500, cost: 3000, trackStock: false }],
      });
      const rice = await product({
        name: "Rice",
        variants: [{ name: "Regular", unitId: "unit-kg", price: 8000, cost: 5000, trackStock: false }],
      });

      const sell = async (token: string, items: object[], payments: object[]) => {
        const res = await request(app).post("/api/sales").set("Authorization", token).send({ items, payments });
        expect(res.status, JSON.stringify(res.body)).to.equal(201);
        return res.body.message;
      };

      // Ana: 2 coffee, ₱100 cash → ₱10 change
      await sell(ana, [{ variantId: coffee, quantity: "2" }], [{ method: "CASH", amount: 10000 }]);
      // Ben: 1.25 kg rice + 1 coffee by GCash
      await sell(
        ben,
        [
          { variantId: rice, quantity: "1.25" },
          { variantId: coffee, quantity: "1" },
        ],
        [{ method: "GCASH", amount: 14500, reference: "GC1" }],
      );
      // Ana: 1 coffee, then voided — counts nowhere
      const voided = await sell(ana, [{ variantId: coffee, quantity: "1" }], [{ method: "CASH", amount: 4500 }]);
      await request(app).post(`/api/sales/${voided.id}/void`).set("Authorization", admin).send({ reason: "Test" });
      // Ben: 3 coffee by card, then 1 refunded
      const refunded = await sell(ben, [{ variantId: coffee, quantity: "3" }], [{ method: "CARD", amount: 13500 }]);
      await request(app)
        .post(`/api/sales/${refunded.id}/refunds`)
        .set("Authorization", admin)
        .send({ items: [{ saleItemId: refunded.items[0].id, quantity: "1" }], reason: "Cold" });
    });

    it("adds up the store's sales: refunds off, voids out", async () => {
      const res = await report(admin);
      expect(res.status).to.equal(200);
      const { summary, scope } = res.body.message;
      expect(scope).to.equal("store");
      // ₱90 + ₱145 + (₱135 − ₱45)
      expect(summary.revenue).to.deep.equal({ value: 32500, previous: 0 });
      expect(summary.transactions).to.deep.equal({ value: 3, previous: 0 });
      expect(summary.averageSale.value).to.be.closeTo(32500 / 3, 0.001);
      // Coffee 2 + (rice line 1 + coffee 1) + coffee 2 kept
      expect(summary.itemsSold.value).to.equal(6);
      // Admins see profit: (90−60) + (45−30) + (100−62.50) + (90−60)
      expect(summary.grossProfit).to.deep.equal({ value: 11250, previous: 0 });
      expect(summary.itemsWithoutCost).to.equal(0);
    });

    it("fills every day of the range and puts today's sales on today", async () => {
      const { daily } = (await report(admin)).body.message;
      expect(daily).to.have.length(7);
      const today = new Intl.DateTimeFormat("en-CA", { timeZone: STORE_TIMEZONE }).format(new Date());
      expect(daily[6]).to.deep.equal({ date: today, revenue: 32500, transactions: 3 });
      expect(daily.slice(0, 6).every((d: any) => d.revenue === 0 && d.transactions === 0)).to.equal(true);
      expect((await report(admin, "range=30d")).body.message.daily).to.have.length(30);
    });

    it("reports today alone, next to yesterday", async () => {
      const { range, daily, summary } = (await report(admin, "range=1d")).body.message;
      expect(range).to.equal("1d");
      const today = new Intl.DateTimeFormat("en-CA", { timeZone: STORE_TIMEZONE }).format(new Date());
      expect(daily).to.deep.equal([{ date: today, revenue: 32500, transactions: 3 }]);
      expect(summary.revenue).to.deep.equal({ value: 32500, previous: 0 });
    });

    it("averages each hour over the days of the range", async () => {
      const { hourly } = (await report(admin)).body.message;
      const hour = Number(
        new Intl.DateTimeFormat("en-US", { timeZone: STORE_TIMEZONE, hour: "numeric", hourCycle: "h23" }).format(new Date()),
      );
      expect(hourly).to.deep.equal([{ hour, revenue: Math.round(32500 / 7) }]);
    });

    it("splits sales by category, best sellers and payment method", async () => {
      const { byCategory, topProducts, paymentMix } = (await report(admin)).body.message;
      expect(byCategory).to.deep.equal([
        { category: "Drinks", revenue: 22500 },
        { category: "Uncategorized", revenue: 10000 },
      ]);
      expect(topProducts).to.deep.equal([
        { name: "Coffee", category: "Drinks", quantity: 5, revenue: 22500 },
        { name: "Rice", category: "Uncategorized", quantity: 1.25, revenue: 10000 },
      ]);
      // Cash keeps ₱100 − ₱10 change; the voided cash sale is out.
      expect(paymentMix).to.deep.equal([
        { method: "cash", revenue: 9000, transactions: 1 },
        { method: "gcash", revenue: 14500, transactions: 1 },
        { method: "card", revenue: 13500, transactions: 1 },
      ]);
    });

    it("shows employees only their own sales, without profit", async () => {
      const res = await report(ana, "range=7d&scope=store");
      const { scope, summary } = res.body.message;
      expect(scope).to.equal("mine");
      expect(summary.revenue.value).to.equal(9000);
      expect(summary.transactions.value).to.equal(1);
      expect(summary).to.not.have.property("grossProfit");

      const withCost = await report(bearer("emp-2", "EMPLOYEE", ["COST_VIEW"]));
      expect(withCost.body.message.summary.revenue.value).to.equal(23500);
      expect(withCost.body.message.summary).to.have.property("grossProfit");
    });

    it("lets an admin look at just their own sales", async () => {
      const { scope, summary } = (await report(admin, "range=7d&scope=mine")).body.message;
      expect(scope).to.equal("mine");
      expect(summary.transactions.value).to.equal(0);
    });
  });
});
