import { expect } from "chai";
import request from "supertest";
import { describe, it, before, after } from "mocha";
import app from "../src/app";
import prisma from "../src/utils/prisma";
import RedisUtil from "../src/utils/redis.util";
import JwtUtil from "../src/utils/jwt.util";
import { periodStarts } from "../src/services/sales-report.service";
import { hasTestDatabase, resetCatalog, resetDatabase, TEST_TENANT } from "./db";
import type { Permission, Role } from "../src/generated/prisma/client";

describe("Sales reports", () => {
  const originalUseConnection = RedisUtil.useConnection;
  before(() => {
    RedisUtil.useConnection = (() => ({ get: async () => null })) as any;
  });
  after(() => {
    RedisUtil.useConnection = originalUseConnection;
  });

  const bearer = (userId: string, role: Role, permissions: Permission[] = []) =>
    `Bearer ${JwtUtil.signAccessToken({ ...TEST_TENANT, userId, role, permissions })}`;
  const admin = () => bearer("admin-1", "ADMIN");
  const cashier = () => bearer("emp-1", "EMPLOYEE");
  const reporter = () => bearer("emp-2", "EMPLOYEE", ["REPORTS_VIEW"]);

  describe("periods", () => {
    const w = (from: string, to: string) => ({ from: new Date(from), to: new Date(to), timezone: "Asia/Manila" });

    it("lists every day, Monday-started week or month in the window, in store time", () => {
      // 2026-11-01 00:00 to 2026-11-04 00:00 Manila time (UTC+8).
      expect(periodStarts(w("2026-10-31T16:00:00Z", "2026-11-03T16:00:00Z"), "day")).to.deep.equal([
        "2026-11-01",
        "2026-11-02",
        "2026-11-03",
      ]);
      // 2026-11-01 is a Sunday: its week started Monday 2026-10-26.
      expect(periodStarts(w("2026-10-31T16:00:00Z", "2026-11-10T16:00:00Z"), "week")).to.deep.equal([
        "2026-10-26",
        "2026-11-02",
        "2026-11-09",
      ]);
      expect(periodStarts(w("2026-09-15T00:00:00Z", "2026-11-02T00:00:00Z"), "month")).to.deep.equal([
        "2026-09-01",
        "2026-10-01",
        "2026-11-01",
      ]);
    });
  });

  describe("with a database", function () {
    before(async function () {
      if (!hasTestDatabase()) return this.skip();
      this.timeout(30_000);
      await resetDatabase([
        { id: "admin-1", role: "ADMIN" },
        { id: "emp-1", role: "EMPLOYEE" },
        { id: "emp-2", role: "EMPLOYEE" },
      ]);
      await resetCatalog();
    });

    const from = () => new Date(Date.now() - 2 * 86_400_000).toISOString();
    const to = () => new Date(Date.now() + 60_000).toISOString();
    const get = async (path: string, token = admin(), query = "") => {
      const res = await request(app).get(`/api${path}?from=${from()}&to=${to()}${query}`).set("Authorization", token);
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      return res.body.message;
    };

    let drinks: string;
    before(async function () {
      if (!hasTestDatabase()) return this.skip();
      this.timeout(30_000);
      drinks = (await request(app).post("/api/categories").set("Authorization", admin()).send({ name: "Drinks" })).body
        .message.id;
      const product = async (name: string, price: number, cost: number | null, categoryId: string | null = null) => {
        const res = await request(app)
          .post("/api/products")
          .set("Authorization", admin())
          .send({
            name,
            categoryId,
            variants: [{ name: "Regular", unitId: "unit-pc", price, cost, trackStock: false }],
          });
        expect(res.status, JSON.stringify(res.body)).to.equal(201);
        return res.body.message.variants[0].id as string;
      };
      const coffee = await product("Coffee", 4500, 1500, drinks);
      const cake = await product("Cake", 10000, null);
      const sell = async (body: object, token = cashier()) => {
        const res = await request(app).post("/api/sales").set("Authorization", token).send(body);
        expect(res.status, JSON.stringify(res.body)).to.equal(201);
        return res.body.message;
      };

      // emp-1: 2 coffees with ₱5.00 off the line, cash.
      await sell({
        items: [{ variantId: coffee, quantity: "2", lineDiscount: 500 }],
        payments: [{ method: "CASH", amount: 10000 }],
      });
      // emp-1: a coffee and a cake, 10% off the order, GCash; then the cake comes back.
      const mixed = await sell({
        items: [
          { variantId: coffee, quantity: "1" },
          { variantId: cake, quantity: "1" },
        ],
        orderDiscount: { type: "PERCENT", value: 10, reason: "Promo" },
        payments: [{ method: "GCASH", amount: 13050, reference: "GC-1" }],
      });
      await request(app)
        .post(`/api/sales/${mixed.id}/refunds`)
        .set("Authorization", admin())
        .send({
          items: [{ saleItemId: mixed.items[1].id, quantity: "1" }],
          reasonCode: "CHANGED_MIND",
          method: "CASH",
        });
      // admin: a Senior's coffee.
      await sell(
        {
          items: [{ variantId: coffee, quantity: "1", special: true }],
          specialDiscount: { type: "SENIOR", idNumber: "SC-1", name: "Lola" },
          payments: [{ method: "CASH", amount: 3600 }],
        },
        admin(),
      );
      // A voided sale never counts.
      const voided = await sell({
        items: [{ variantId: cake, quantity: "1" }],
        payments: [{ method: "CASH", amount: 10000 }],
      });
      await request(app).post(`/api/sales/${voided.id}/void`).set("Authorization", admin()).send({ reason: "Mistake" });
    });

    it("needs REPORTS_VIEW, and gross profit needs COST_VIEW", async () => {
      const status = async (path: string, token: string) =>
        (await request(app).get(`/api/reports/sales/${path}`).set("Authorization", token)).status;
      expect(await status("summary", cashier())).to.equal(403);
      expect(await status("summary", reporter())).to.equal(200);
      expect(await status("by-cashier", reporter())).to.equal(200);
      expect(await status("gross-profit", reporter())).to.equal(403);
      expect(await status("gross-profit", bearer("emp-2", "EMPLOYEE", ["REPORTS_VIEW", "COST_VIEW"]))).to.equal(200);
      expect(await status("by-period?groupBy=year", admin())).to.equal(400);
    });

    it("reconciles with the Sales page's totals for the same window", async () => {
      const page = await get("/sales/summary");
      const report = (await get("/reports/sales/summary")).totals;
      expect(report.transactions).to.equal(page.sales);
      expect(report.sales).to.equal(page.gross);
      expect(report.refunded).to.equal(page.refunded);
      expect(report.net).to.equal(page.net);
      expect(report.averageSale).to.equal(page.average);
      // 2×₱45 + (₱45 + ₱100) + ₱45 before discounts; ₱5.00 line + ₱14.50 order + ₱9.00 Senior off.
      expect(report).to.include({
        grossSales: 28000,
        discounts: 500 + 1450 + 900,
        sales: 25150,
        refunded: 9000,
        net: 16150,
      });

      const days = await get("/reports/sales/by-period", admin(), "&groupBy=day");
      expect(days.rows).to.have.length(3);
      expect(days.totals).to.include({ net: page.net, transactions: page.sales });
    });

    it("breaks sales down by product, category, cashier and payment method", async () => {
      const products = await get("/reports/sales/by-product");
      expect(products.rows.map((r: any) => [r.item, r.quantity, r.net])).to.deep.equal([
        ["Coffee", "4", 8500 + 4050 + 3600],
      ]);

      const categories = await get("/reports/sales/by-category");
      expect(categories.rows.map((r: any) => [r.category, r.unitsSold, r.share])).to.deep.equal([["Drinks", 4, 100]]);

      // The category filter narrows items; the cake (uncategorized, refunded anyway) never shows.
      const inDrinks = await get("/reports/sales/summary", admin(), `&categoryId=${drinks}`);
      expect(inDrinks.totals).to.include({ transactions: 3, refunded: 0 });

      const cashiers = await get("/reports/sales/by-cashier");
      expect(cashiers.rows.map((r: any) => [r.cashierId, r.transactions, r.net])).to.deep.equal([
        ["emp-1", 2, 8500 + 4050],
        ["admin-1", 1, 3600],
      ]);
      expect((await get("/reports/sales/by-cashier", admin(), "&cashierId=admin-1")).rows).to.have.length(1);

      const payments = await get("/reports/sales/by-payment-method");
      expect(payments.rows.map((r: any) => [r.method, r.collected, r.refunded])).to.deep.equal([
        ["CASH", 8500 + 3600, 9000],
        ["GCASH", 13050, 0],
      ]);
    });

    it("reports discounts by kind and refunds by reason", async () => {
      const report = await get("/reports/sales/discounts-refunds");
      const amounts = Object.fromEntries(report.rows.map((r: any) => [r.kind, [r.amount, r.sales]]));
      expect(amounts).to.deep.equal({ LINE: [500, 1], ORDER: [1450, 1], SENIOR: [900, 1], PWD: [0, 0] });
      expect(report.refunds).to.have.length(1);
      expect(report.refunds[0]).to.include({
        reasonCode: "CHANGED_MIND",
        label: "Changed mind",
        refunds: 1,
        amount: 9000,
      });
    });

    it("works out gross profit over items with a cost, and lists the rest separately", async () => {
      const report = await get("/reports/sales/gross-profit");
      // Coffee kept: ₱161.50 for 4 cups at ₱15.00 each.
      expect(report.rows).to.have.length(1);
      expect(report.rows[0]).to.include({ item: "Coffee", net: 16150, cost: 6000, profit: 10150 });
      expect(report.totals).to.include({ profit: 10150, withoutCostItems: 0 });
      expect(report.byCategory[0]).to.include({ category: "Drinks", profit: 10150 });

      // Nothing kept of the cake (refunded), so nothing sold without a cost.
      const items = await prisma.saleItem.count({ where: { unitCost: null } });
      expect(items).to.equal(2);
    });
  });
});
