import { expect } from "chai";
import request from "supertest";
import { describe, it, before, after } from "mocha";
import app from "../src/app";
import prisma from "../src/utils/prisma";
import RedisUtil from "../src/utils/redis.util";
import JwtUtil from "../src/utils/jwt.util";
import { STORE_TIMEZONE } from "../src/config";
import { addDays, bucketStarts, localDate, resolveWindow, startOfLocalDay } from "../src/utils/report-window.util";
import { hasTestDatabase, resetDatabase, TEST_TENANT } from "./db";
import type { Permission, Role } from "../src/generated/prisma/client";

describe("Analytics overview", () => {
  describe("the period", () => {
    const tz = "Asia/Manila";
    // Friday 13 November 2026, 11:30 PM in Manila.
    const friday = new Date("2026-11-13T15:30:00Z");

    it("starts presets on the store's today, Monday and the 1st, up to the end of today", () => {
      const today = resolveWindow({ preset: "today" }, tz, friday);
      expect([today.firstDay, today.lastDay, today.days]).to.deep.equal(["2026-11-13", "2026-11-13", 1]);
      expect(today.from.toISOString()).to.equal("2026-11-12T16:00:00.000Z");
      expect(today.to.toISOString()).to.equal("2026-11-13T16:00:00.000Z");
      expect([today.previous.firstDay, today.previous.lastDay]).to.deep.equal(["2026-11-12", "2026-11-12"]);

      const week = resolveWindow({ preset: "week" }, tz, friday);
      expect([week.firstDay, week.lastDay, week.days]).to.deep.equal(["2026-11-09", "2026-11-13", 5]);
      // The same number of days just before.
      expect([week.previous.firstDay, week.previous.lastDay]).to.deep.equal(["2026-11-04", "2026-11-08"]);

      const month = resolveWindow({}, tz, friday);
      expect(month.preset).to.equal("month");
      expect([month.firstDay, month.lastDay, month.days]).to.deep.equal(["2026-11-01", "2026-11-13", 13]);
      expect([month.previous.firstDay, month.previous.lastDay]).to.deep.equal(["2026-10-19", "2026-10-31"]);
      expect(month.groupBy).to.equal("day");
    });

    it("turns the day over at the store's midnight, not UTC's", () => {
      // 12:30 AM Saturday in Manila is still Friday in UTC.
      const justAfter = resolveWindow({ preset: "today" }, tz, new Date("2026-11-13T16:30:00Z"));
      expect(justAfter.firstDay).to.equal("2026-11-14");
      expect(justAfter.from.toISOString()).to.equal("2026-11-13T16:00:00.000Z");
      // Saturday's week still starts on Monday the 9th.
      expect(resolveWindow({ preset: "week" }, tz, new Date("2026-11-13T16:30:00Z")).firstDay).to.equal("2026-11-09");
      // Across a daylight-saving change, each day starts at its own midnight.
      expect(startOfLocalDay("2026-03-08", "America/New_York").toISOString()).to.equal("2026-03-08T05:00:00.000Z");
      expect(startOfLocalDay("2026-03-09", "America/New_York").toISOString()).to.equal("2026-03-09T04:00:00.000Z");
    });

    it("takes custom first and last days, up to a year, bucketed by week past two months", () => {
      const custom = resolveWindow({ from: "2026-10-04", to: "2026-10-10" }, tz, friday);
      expect([custom.days, custom.preset]).to.deep.equal([7, null]);
      expect([custom.previous.firstDay, custom.previous.lastDay]).to.deep.equal(["2026-09-27", "2026-10-03"]);
      expect(resolveWindow({ from: "2026-10-04" }, tz, friday).days).to.equal(1);

      const year = resolveWindow({ from: "2025-11-14", to: "2026-11-13" }, tz, friday);
      expect([year.days, year.groupBy]).to.deep.equal([365, "week"]);

      const refused = (q: object) => expect(() => resolveWindow(q, tz, friday)).to.throw();
      refused({ from: "2025-01-01", to: "2026-01-02" });
      refused({ from: "2026-02-30", to: "2026-03-01" });
      refused({ from: "2026-10-10", to: "2026-10-04" });
    });

    it("still answers the older last-N-days ranges", () => {
      const sevenDays = resolveWindow({ range: "7d" }, tz, friday);
      expect([sevenDays.firstDay, sevenDays.lastDay, sevenDays.preset]).to.deep.equal([
        "2026-11-07",
        "2026-11-13",
        null,
      ]);
    });

    it("lists every day, or the Monday of every week, so charts have no gaps", () => {
      expect(bucketStarts({ firstDay: "2026-11-11", lastDay: "2026-11-13" }, "day")).to.deep.equal([
        "2026-11-11",
        "2026-11-12",
        "2026-11-13",
      ]);
      expect(bucketStarts({ firstDay: "2026-11-11", lastDay: "2026-11-23" }, "week")).to.deep.equal([
        "2026-11-09",
        "2026-11-16",
        "2026-11-23",
      ]);
    });
  });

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
  // Sees stock and orders, but no costs.
  const ben = bearer("emp-2", "EMPLOYEE", ["INVENTORY_VIEW", "PURCHASING_VIEW"]);
  const overview = (token: string, query = "preset=today") =>
    request(app).get(`/api/analytics/overview?${query}`).set("Authorization", token);

  it("needs a session and a period it understands", async () => {
    expect((await request(app).get("/api/analytics/overview")).status).to.equal(401);
    expect((await overview(admin, "preset=year")).status).to.equal(400);
    expect((await overview(admin, "from=2026-13-01")).status).to.equal(400);
    expect((await overview(admin, "from=2025-01-01&to=2026-06-01")).status).to.equal(400);
  });

  describe("with a database", function () {
    const today = () => localDate(new Date(), STORE_TIMEZONE);

    before(async function () {
      if (!hasTestDatabase()) return this.skip();
      this.timeout(20000);
      await resetDatabase([
        { id: "admin-1", role: "ADMIN" },
        { id: "emp-1", role: "EMPLOYEE" },
        { id: "emp-2", role: "EMPLOYEE" },
      ]);
      const api = async (path: string, body: object, status = 201, token = admin) => {
        const res = await request(app).post(`/api${path}`).set("Authorization", token).send(body);
        expect(res.status, JSON.stringify(res.body)).to.equal(status);
        return res.body.message;
      };
      const product = async (name: string, variant: object) =>
        (await api("/products", { name, variants: [{ name: "Regular", unitId: "unit-pc", ...variant }] })).variants[0]
          .id as string;

      const coffee = await product("Coffee", { price: 4500, cost: 3000, trackStock: false });
      // Low (3 of 5), out, and plenty.
      await product("Beans", {
        price: 30000,
        cost: 20000,
        trackStock: true,
        initialStock: "3",
        lowStockThreshold: "5",
      });
      await product("Milk", { price: 9000, cost: 5000, trackStock: true, initialStock: "0" });
      const sugar = await product("Sugar", {
        price: 2000,
        cost: 1000,
        trackStock: true,
        initialStock: "50",
        lowStockThreshold: "5",
      });

      const sell = (token: string, quantity: string) =>
        api(
          "/sales",
          { items: [{ variantId: coffee, quantity }], payments: [{ method: "CASH", amount: 100000 }] },
          201,
          token,
        );
      await sell(ana, "2"); // ₱90
      await sell(bearer("emp-2", "EMPLOYEE"), "1"); // ₱45
      // ₱45 rung up a moment before today began on the store's clock: yesterday's.
      const late = await sell(admin, "1");
      await prisma.sale.update({
        where: { id: late.id },
        data: { createdAt: new Date(startOfLocalDay(today(), STORE_TIMEZONE).getTime() - 1000) },
      });

      // 10 sugar at ₱10.00 ordered and accepted today.
      const supplier = await api("/suppliers", { name: "Acme Trading", paymentTermsDays: 30 });
      const draft = await api("/purchase-orders", {
        supplierId: supplier.id,
        lines: [{ variantId: sugar, quantity: "10", unitCost: 1000 }],
      });
      const order = await api(`/purchase-orders/${draft.id}/order`, {}, 200);
      const receipt = await api("/goods-receipts", {
        purchaseOrderId: order.id,
        lines: [{ variantId: sugar, quantityReceived: "10" }],
      });
      await api(`/goods-receipts/${receipt.id}/confirm`, {}, 200);
    });

    it("gives an admin everything, today next to yesterday", async () => {
      const res = await overview(admin);
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      const o = res.body.message;
      expect(o.window).to.include({ preset: "today", from: today(), to: today(), days: 1, groupBy: "day" });
      expect(o.scope).to.equal("store");
      expect(o.totalSales).to.deep.equal({ value: 13500, previous: 4500 });
      expect(o.transactions).to.deep.equal({ value: 2, previous: 1 });
      // (₱90 − ₱60) + (₱45 − ₱30), and yesterday's ₱15
      expect(o.grossProfit).to.deep.equal({ value: 4500, previous: 1500, itemsWithoutCost: 0 });
      expect(o.totalPurchases).to.deep.equal({ value: 10000, previous: 0, receipts: 1 });
      // Beans 3 × ₱200 + sugar 60 × ₱10
      expect(o.inventoryValue).to.equal(120000);
      expect([o.lowStock, o.outOfStock, o.trackedItems]).to.deep.equal([1, 1, 3]);
      expect(o.reorder.map((r: any) => [r.product.name, r.isOut, r.isLow])).to.deep.equal([
        ["Milk", true, false],
        ["Beans", false, true],
      ]);
      expect(o.salesTrend).to.deep.equal([{ period: today(), value: 13500, transactions: 2, previous: 4500 }]);
      expect(o.purchasesTrend).to.deep.equal([{ period: today(), value: 10000, receipts: 1 }]);
      expect(o.recentSales).to.have.length(2);
      expect(o.recentSales[0]).to.include.keys("receiptNo", "status", "total", "itemCount", "cashier", "createdAt");
      expect(o.recentPurchaseOrders).to.have.length(1);
      expect(o.recentPurchaseOrders[0]).to.include({ status: "RECEIVED", percentReceived: 100, total: 10000 });
    });

    it("covers custom days, counting the sale on the day it was rung up in store time", async () => {
      const yesterday = addDays(today(), -1);
      const o = (await overview(admin, `from=${yesterday}&to=${today()}`)).body.message;
      expect(o.window).to.include({ preset: null, from: yesterday, to: today(), days: 2 });
      expect(o.totalSales.value).to.equal(18000);
      expect(o.salesTrend.map((p: any) => [p.period, p.value])).to.deep.equal([
        [yesterday, 4500],
        [today(), 13500],
      ]);
    });

    it("leaves out what an employee may not see, and shows them only their own sales", async () => {
      const o = (await overview(ana)).body.message;
      expect(o.scope).to.equal("mine");
      expect(o.totalSales).to.deep.equal({ value: 9000, previous: 0 });
      expect(o.recentSales).to.have.length(1);
      for (const hidden of [
        "grossProfit",
        "totalPurchases",
        "purchasesTrend",
        "inventoryValue",
        "lowStock",
        "outOfStock",
        "reorder",
        "recentPurchaseOrders",
      ]) {
        expect(o, hidden).to.not.have.property(hidden);
      }
    });

    it("shows stock and orders to whoever may see them, without what things cost", async () => {
      const o = (await overview(ben)).body.message;
      expect(o.totalSales.value).to.equal(4500);
      expect([o.lowStock, o.outOfStock]).to.deep.equal([1, 1]);
      expect(o.reorder[0]).to.not.have.property("stockValue");
      expect(o.recentPurchaseOrders).to.have.length(1);
      expect(o.recentPurchaseOrders[0]).to.not.have.property("total");
      for (const hidden of ["grossProfit", "totalPurchases", "purchasesTrend", "inventoryValue"]) {
        expect(o, hidden).to.not.have.property(hidden);
      }
    });

    it("narrows to one location the viewer may read", async () => {
      const main = await prisma.stockLocation.findFirstOrThrow({ where: { isDefault: true } });
      const o = (await overview(admin, `preset=today&locationId=${main.id}`)).body.message;
      expect(o.inventoryLocation).to.deep.equal({ id: main.id, name: main.name });
      expect(o.totalSales.value).to.equal(13500);
      expect((await overview(admin, "preset=today&locationId=nowhere")).status).to.equal(404);
    });

    it("gives the sales breakdown the same periods", async () => {
      const res = await request(app)
        .get(`/api/analytics/sales?from=${addDays(today(), -1)}&to=${today()}`)
        .set("Authorization", admin);
      expect(res.status).to.equal(200);
      const { range, window, summary, daily } = res.body.message;
      expect(range).to.equal(null);
      expect(window.days).to.equal(2);
      expect(summary.revenue).to.deep.equal({ value: 18000, previous: 0 });
      expect(daily.map((d: any) => d.revenue)).to.deep.equal([4500, 13500]);
    });
  });
});
