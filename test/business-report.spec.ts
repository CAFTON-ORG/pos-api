import { expect } from "chai";
import request from "supertest";
import { describe, it, before, after } from "mocha";
import app from "../src/app";
import prisma from "../src/utils/prisma";
import RedisUtil from "../src/utils/redis.util";
import JwtUtil from "../src/utils/jwt.util";
import { hasTestDatabase, resetCatalog, resetDatabase, TEST_TENANT } from "./db";
import type { Permission, Role } from "../src/generated/prisma/client";

// Business Reports only add up what the module reports work out, so every
// figure here is checked against the module report for the same filters.
describe("Business reports", () => {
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
  /** Reports, but no costs. */
  const reporter = () => bearer("emp-2", "EMPLOYEE", ["REPORTS_VIEW"]);
  /** Reports and costs, but doesn't pay suppliers. */
  const analyst = () => bearer("emp-2", "EMPLOYEE", ["REPORTS_VIEW", "COST_VIEW", "INVENTORY_VIEW", "PURCHASING_VIEW"]);

  describe("with a database", function () {
    let from: string;
    let mark: string;
    const to = () => new Date(Date.now() + 60_000).toISOString();
    const get = async (path: string, token = admin(), start = from) => {
      const res = await request(app).get(`/api/reports${path}?from=${start}&to=${to()}`).set("Authorization", token);
      expect(res.status, `${path}: ${JSON.stringify(res.body)}`).to.equal(200);
      return res.body.message;
    };
    const api = async (method: "post" | "patch", path: string, body: object, token = admin(), status = 201) => {
      const res = await request(app)[method](`/api${path}`).set("Authorization", token).send(body);
      expect(res.status, `${path}: ${JSON.stringify(res.body)}`).to.equal(status);
      return res.body.message;
    };

    let coffee: string;
    before(async function () {
      if (!hasTestDatabase()) return this.skip();
      this.timeout(30_000);
      await resetDatabase([
        { id: "admin-1", role: "ADMIN" },
        { id: "emp-1", role: "EMPLOYEE" },
        { id: "emp-2", role: "EMPLOYEE" },
      ]);
      await resetCatalog();
      from = new Date(Date.now() - 2 * 86_400_000).toISOString();

      const drinks = (await api("post", "/categories", { name: "Drinks" })).id;
      const product = async (body: object) => (await api("post", "/products", body)).variants[0].id as string;
      coffee = await product({
        name: "Coffee",
        categoryId: drinks,
        variants: [
          { name: "Regular", unitId: "unit-pc", price: 4500, cost: 1500, trackStock: true, initialStock: "10" },
        ],
      });
      const cake = await product({
        name: "Cake",
        variants: [{ name: "Regular", unitId: "unit-pc", price: 10000, cost: null, trackStock: false }],
      });

      // Bought: 10 coffees from Acme, invoiced and partly paid.
      const acme = (await api("post", "/suppliers", { name: "Acme", paymentTermsDays: 30 })).id;
      const delivery = await api("post", "/goods-receipts", {
        supplierId: acme,
        lines: [{ variantId: coffee, quantityReceived: "10", unitCost: 1600 }],
      });
      await api("post", `/goods-receipts/${delivery.id}/confirm`, {}, admin(), 200);
      const today = new Date().toISOString().slice(0, 10);
      const invoice = await api("post", "/supplier-invoices", {
        supplierId: acme,
        invoiceNo: "INV-1",
        invoiceDate: today,
        subtotal: 16000,
      });
      await api("post", "/supplier-payments", {
        supplierId: acme,
        method: "CASH",
        amount: 5000,
        allocations: [{ invoiceId: invoice.id, amount: 5000 }],
      });

      // Everything after this is sold: the inventory report measures stock from here.
      await new Promise((resolve) => setTimeout(resolve, 20));
      mark = new Date().toISOString();
      await new Promise((resolve) => setTimeout(resolve, 20));

      const sell = (body: object) => api("post", "/sales", body, cashier());
      await sell({ items: [{ variantId: coffee, quantity: "2" }], payments: [{ method: "CASH", amount: 10000 }] });
      const mixed = await sell({
        items: [
          { variantId: coffee, quantity: "1" },
          { variantId: cake, quantity: "1" },
        ],
        orderDiscount: { type: "PERCENT", value: 10, reason: "Promo" },
        payments: [{ method: "GCASH", amount: 13050, reference: "GC-1" }],
      });
      await api("post", `/sales/${mixed.id}/refunds`, {
        items: [{ saleItemId: mixed.items[0].id, quantity: "1" }],
        reasonCode: "CHANGED_MIND",
        method: "CASH",
      });
    });

    it("needs permission to see costs, and to see supplier payments for what's owed and paid", async () => {
      for (const path of ["sales-performance", "profit-and-loss", "cash-flow"]) {
        const res = await request(app).get(`/api/reports/business/${path}`).set("Authorization", reporter());
        expect(res.status).to.equal(403);
      }
      const analysis = await get("/business/purchasing-analysis", analyst());
      expect(analysis.payables).to.equal(null);
      expect(analysis.totals).not.to.have.property("invoiced");
      const cash = await request(app).get("/api/reports/business/cash-flow").set("Authorization", analyst());
      expect(cash.status).to.equal(403);
      expect(cash.body.message).to.equal("Cash flow needs permission for supplier payments.");
    });

    it("compares sales performance with the period before, matching Sales Reports", async () => {
      const report = await get("/business/sales-performance");
      const sales = (await get("/sales/summary")).totals;
      expect(report.totals).to.include({
        net: sales.net,
        transactions: sales.transactions,
        averageSale: sales.averageSale,
        previousNet: 0,
        netChange: null,
      });
      expect(report.rows.reduce((t: number, r: any) => t + r.net, 0)).to.equal(sales.net);
      expect(new Date(report.previous.to).toISOString()).to.equal(from);
    });

    it("goes from gross sales to gross profit, matching Sales Reports", async () => {
      const pnl = await get("/business/profit-and-loss");
      const sales = (await get("/sales/summary")).totals;
      const profit = (await get("/sales/gross-profit")).totals;
      expect(pnl.totals).to.include({
        net: sales.net,
        refunded: sales.refunded,
        cogs: profit.cost,
        grossProfit: profit.profit,
        withoutCostNet: profit.withoutCostNet,
      });
      // The statement adds up: each subtotal is the lines above it.
      const amount = (key: string) => pnl.rows.find((r: any) => r.key === key)?.amount ?? 0;
      expect(amount("grossSales") + amount("discounts") + amount("lessVat") + amount("refunded")).to.equal(
        amount("net"),
      );
      expect(amount("net") + amount("withoutCost") + amount("cogs")).to.equal(amount("grossProfit"));
      // The cake had no cost: it's taken out rather than counted as pure profit.
      expect(pnl.totals.withoutCostNet).to.be.greaterThan(0);
      expect(pnl.byCategory.map((c: any) => c.category)).to.deep.equal(["Drinks"]);
    });

    it("analyses purchasing, matching Purchase Reports", async () => {
      const analysis = await get("/business/purchasing-analysis");
      const summary = (await get("/purchasing/summary")).totals;
      const balances = (await get("/purchasing/balances")).totals;
      expect(analysis.totals).to.include({
        received: summary.received,
        returned: summary.returned,
        netPurchases: summary.received - summary.returned,
        invoiced: summary.invoiced,
        paid: summary.paid,
        suppliers: 1,
        topSupplierShare: 100,
      });
      expect(analysis.rows).to.have.length(1);
      expect(analysis.rows[0]).to.include({ supplier: "Acme", received: 16000, share: 100 });
      expect(analysis.payables).to.include({ owed: balances.owed, net: balances.net, overdue: 0 });
    });

    it("values stock at both ends of the period, matching Stock valuation, with turnover", async () => {
      const report = await get("/business/inventory-valuation", admin(), mark);
      const valuation = (await get("/inventory/valuation")).totals;
      const profit = (await get("/sales/gross-profit", admin(), mark)).totals;
      const cost = (await prisma.productVariant.findUniqueOrThrow({ where: { id: coffee } })).cost!;

      expect(report.totals.end).to.equal(valuation.value);
      // Two coffees went and stayed gone (the third came back): 20 on hand at the mark, 18 now.
      expect(report.totals.start).to.equal(20 * cost);
      expect(report.totals.end).to.equal(18 * cost);
      expect(report.totals.change).to.equal(-2 * cost);
      expect(report.totals.cogs).to.equal(profit.cost);
      expect(report.totals.turnover).to.equal(Math.round((profit.cost / report.totals.averageInventory) * 100) / 100);
      expect(report.rows).to.deep.equal([
        {
          categoryId: report.rows[0].categoryId,
          category: "Drinks",
          start: 20 * cost,
          end: 18 * cost,
          change: -2 * cost,
          changePct: -10,
        },
      ]);

      // Over the whole window stock started at nothing: it was all added inside it.
      expect((await get("/business/inventory-valuation")).totals.start).to.equal(0);
    });

    it("sets revenue beside the cost of goods sold, purchases and invoices month by month", async () => {
      const report = await get("/business/revenue-vs-expenses");
      const sales = (await get("/sales/summary")).totals;
      const profit = (await get("/sales/gross-profit")).totals;
      const purchasing = (await get("/purchasing/summary")).totals;
      expect(report.totals).to.include({
        revenue: sales.net,
        cogs: profit.cost,
        grossProfit: profit.profit,
        purchases: purchasing.received,
        invoiced: purchasing.invoiced,
      });
      expect(report.rows.every((r: any) => /^\d{4}-\d{2}$/.test(r.month))).to.equal(true);
    });

    it("sets money in against money out, matching payments in Sales and Purchase Reports", async () => {
      const report = await get("/business/cash-flow");
      const methods = (await get("/sales/by-payment-method")).totals;
      const purchasing = (await get("/purchasing/summary")).totals;
      expect(report.totals).to.include({
        collected: methods.collected,
        refunded: methods.refunded,
        cashIn: methods.net,
        cashOut: purchasing.paid,
        net: methods.net - purchasing.paid,
      });
      expect(report.rows.at(-1).cumulative).to.equal(report.totals.net);
      expect(report.byMethod.out).to.deep.equal([{ method: "CASH", amount: 5000, payments: 1 }]);
    });

    it("looks back the store's slow-mover window when slow movers are asked for without dates", async () => {
      await api("patch", "/settings/preferences", { slowMoverDays: 7 }, admin(), 200);
      try {
        const res = await request(app).get("/api/reports/inventory/movers?order=slow").set("Authorization", admin());
        expect(res.status).to.equal(200);
        const { from: start, to: end } = res.body.message;
        expect(new Date(end).getTime() - new Date(start).getTime()).to.equal(7 * 86_400_000);
      } finally {
        await api("patch", "/settings/preferences", { slowMoverDays: 30 }, admin(), 200);
      }
    });
  });
});
