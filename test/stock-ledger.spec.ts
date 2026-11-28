import { expect } from "chai";
import request from "supertest";
import { describe, it, before, beforeEach, after } from "mocha";
import app from "../src/app";
import prisma from "../src/utils/prisma";
import RedisUtil from "../src/utils/redis.util";
import JwtUtil from "../src/utils/jwt.util";
import { hasTestDatabase, resetCatalog, resetDatabase, TEST_TENANT } from "./db";
import type { Permission, Role } from "../src/generated/prisma/client";

describe("Stock ledger, transfers and inventory reports", () => {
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
  const mover = () => bearer("emp-1", "EMPLOYEE", ["INVENTORY_VIEW", "INVENTORY_TRANSFER"]);
  const viewer = () => bearer("emp-1", "EMPLOYEE", ["INVENTORY_VIEW", "REPORTS_VIEW"]);

  describe("access and validation", () => {
    it("needs the right permissions", async () => {
      const none = bearer("emp-1", "EMPLOYEE");
      const checks = [
        request(app).get("/api/inventory/movements").set("Authorization", none),
        request(app).get("/api/inventory/adjustments").set("Authorization", none),
        request(app).get("/api/transfers").set("Authorization", bearer("emp-1", "EMPLOYEE", ["INVENTORY_VIEW"])),
        request(app).get("/api/reports/inventory/movers").set("Authorization", bearer("emp-1", "EMPLOYEE", ["INVENTORY_VIEW"])),
        request(app).get("/api/reports/inventory/movers").set("Authorization", bearer("emp-1", "EMPLOYEE", ["REPORTS_VIEW"])),
        // Valuation is nothing but costs.
        request(app).get("/api/reports/inventory/valuation").set("Authorization", viewer()),
      ];
      for (const res of await Promise.all(checks)) expect(res.status).to.equal(403);
    });

    it("validates filters", async () => {
      const get = (q: string) => request(app).get(`/api/inventory/movements?${q}`).set("Authorization", admin());
      expect((await get("type=TELEPORT")).status).to.equal(400);
      expect((await get("source=MAGIC")).status).to.equal(400);
      const res = await request(app)
        .get("/api/reports/inventory/movers?from=2026-02-01T00:00:00Z&to=2026-01-01T00:00:00Z")
        .set("Authorization", admin());
      expect(res.status).to.equal(400);
    });
  });

  describe("with a database", function () {
    before(async function () {
      if (!hasTestDatabase()) return this.skip();
      await resetDatabase([
        { id: "admin-1", role: "ADMIN" },
        { id: "emp-1", role: "EMPLOYEE" },
      ]);
    });

    beforeEach(resetCatalog);

    async function item(name: string, stock: string, extra: object = {}) {
      const res = await request(app)
        .post("/api/products")
        .set("Authorization", admin())
        .send({
          name,
          variants: [
            { name: "Regular", unitId: "unit-pc", price: 5000, cost: 2000, trackStock: true, initialStock: stock, ...extra },
          ],
        });
      expect(res.status, JSON.stringify(res.body)).to.equal(201);
      return res.body.message.variants[0].id as string;
    }
    const main = () => prisma.stockLocation.findFirstOrThrow({ where: { isDefault: true } });
    const warehouse = async () =>
      (await request(app).post("/api/locations").set("Authorization", admin()).send({ name: "Warehouse", type: "WAREHOUSE" }))
        .body.message as { id: string };
    const level = async (variantId: string, locationId: string) =>
      (await prisma.stockLevel.findUnique({ where: { variantId_locationId: { variantId, locationId } } }))?.quantity.toString();

    describe("ledger", () => {
      it("records reason codes on adjustments and counts, and lists only those as adjustments", async () => {
        const id = await item("Milk", "10");
        const adjust = await request(app)
          .post(`/api/inventory/variants/${id}/adjust`)
          .set("Authorization", admin())
          .send({ type: "WASTE", quantity: "2", reason: "Dropped a crate", reasonCode: "DAMAGED" });
        expect(adjust.status, JSON.stringify(adjust.body)).to.equal(201);
        await request(app)
          .post("/api/inventory/counts")
          .set("Authorization", admin())
          .send({ reason: "Shelf count", reasonCode: "MISSING", lines: [{ variantId: id, countedQty: "7" }] });

        const adjustments = (await request(app).get("/api/inventory/adjustments").set("Authorization", admin())).body.message;
        expect(adjustments.items.map((m: any) => [m.type, m.reasonCode, m.quantity])).to.deep.equal([
          ["COUNT", "MISSING", "-1"],
          ["WASTE", "DAMAGED", "-2"],
        ]);
        // Worth at the item's cost (₱20.00).
        expect(adjustments.items[1].value).to.equal(-4000);

        const all = (await request(app).get("/api/inventory/movements").set("Authorization", admin())).body.message;
        expect(all.total).to.equal(3); // + the opening stock
        const byReason = await request(app).get("/api/inventory/movements?reasonCode=DAMAGED").set("Authorization", admin());
        expect(byReason.body.message.total).to.equal(1);
      });

      it("links a refund's stock back to the refund, and finds movements by source", async () => {
        const id = await item("Bread", "5");
        const sale = (
          await request(app)
            .post("/api/sales")
            .set("Authorization", admin())
            .send({ items: [{ variantId: id, quantity: "2" }], payments: [{ method: "CASH", amount: 10000 }] })
        ).body.message;
        await request(app)
          .post(`/api/sales/${sale.id}/refunds`)
          .set("Authorization", admin())
          .send({ items: [{ saleItemId: sale.items[0].id, quantity: "1" }], reason: "Stale", method: "CASH" });

        const refunds = (await request(app).get("/api/inventory/movements?source=REFUND").set("Authorization", admin())).body
          .message.items;
        expect(refunds).to.have.length(1);
        expect(refunds[0]).to.include({ type: "RETURN", quantity: "1" });
        expect(refunds[0].source).to.deep.include({ type: "REFUND", id: sale.id, label: `Refund on receipt #${sale.receiptNo}` });

        const sales = (await request(app).get("/api/inventory/movements?source=SALE").set("Authorization", admin())).body.message
          .items;
        expect(sales.map((m: any) => m.type)).to.deep.equal(["SALE"]);
        const manual = (await request(app).get("/api/inventory/movements?source=MANUAL").set("Authorization", admin())).body
          .message.items;
        expect(manual.map((m: any) => m.type)).to.deep.equal(["INITIAL"]);
      });

      it("hides costs without COST_VIEW, and keeps an employee to where they work", async () => {
        const id = await item("Salt", "4");
        const wh = await warehouse();
        await request(app)
          .post(`/api/inventory/variants/${id}/restock`)
          .set("Authorization", admin())
          .send({ quantity: "3", unitCost: 1500, locationId: wh.id });

        const seen = (await request(app).get("/api/inventory/movements").set("Authorization", viewer())).body.message;
        // Not assigned anywhere: the default location only, so not the warehouse restock.
        expect(seen.items.map((m: any) => m.type)).to.deep.equal(["INITIAL"]);
        expect(seen.items[0]).not.to.have.property("value");
        expect(seen.items[0]).not.to.have.property("unitCost");
        const there = await request(app).get(`/api/inventory/movements?locationId=${wh.id}`).set("Authorization", viewer());
        expect(there.status).to.equal(403);
      });
    });

    describe("transfers", () => {
      const create = (body: object, token = admin()) =>
        request(app).post("/api/transfers").set("Authorization", token).send(body);

      it("moves stock only on dispatch and receipt, and records a short delivery", async () => {
        const rice = await item("Rice", "10");
        const oil = await item("Oil", "6");
        const mainId = (await main()).id;
        const wh = await warehouse();

        const draft = await create({
          fromLocationId: mainId,
          toLocationId: wh.id,
          note: "Weekly top-up",
          lines: [
            { variantId: rice, quantity: "4" },
            { variantId: oil, quantity: "2" },
          ],
        });
        expect(draft.status, JSON.stringify(draft.body)).to.equal(201);
        expect(draft.body.message.status).to.equal("DRAFT");
        expect(draft.body.message.label).to.match(/^TR-\d{6}$/);
        expect(await level(rice, mainId)).to.equal("10");

        const dispatched = await request(app).post(`/api/transfers/${draft.body.message.id}/dispatch`).set("Authorization", admin());
        expect(dispatched.body.message.status).to.equal("DISPATCHED");
        expect(await level(rice, mainId)).to.equal("6");
        expect(await level(rice, wh.id)).to.equal(undefined);

        const oilLine = dispatched.body.message.items.find((i: any) => i.variantId === oil);
        const noReason = await request(app)
          .post(`/api/transfers/${draft.body.message.id}/receive`)
          .set("Authorization", admin())
          .send({ lines: [{ itemId: oilLine.id, quantityReceived: "1" }] });
        expect(noReason.status).to.equal(400);

        const received = await request(app)
          .post(`/api/transfers/${draft.body.message.id}/receive`)
          .set("Authorization", admin())
          .send({ lines: [{ itemId: oilLine.id, quantityReceived: "1", discrepancyReason: "One bottle broke" }] });
        expect(received.body.message.status).to.equal("PARTIALLY_RECEIVED");
        expect(await level(rice, wh.id)).to.equal("4");
        expect(await level(oil, wh.id)).to.equal("1");
        expect(await level(oil, mainId)).to.equal("4");

        const types = (await request(app).get("/api/inventory/movements?source=TRANSFER").set("Authorization", admin())).body
          .message.items.map((m: any) => m.type)
          .sort();
        expect(types).to.deep.equal(["TRANSFER_IN", "TRANSFER_IN", "TRANSFER_OUT", "TRANSFER_OUT"]);

        const again = await request(app).post(`/api/transfers/${draft.body.message.id}/dispatch`).set("Authorization", admin());
        expect(again.status).to.equal(409);
      });

      it("refuses to send more than is on hand, or to the same place", async () => {
        const rice = await item("Rice", "2");
        const mainId = (await main()).id;
        const wh = await warehouse();
        expect((await create({ fromLocationId: mainId, toLocationId: mainId, lines: [{ variantId: rice, quantity: "1" }] })).status).to.equal(400);

        const draft = (await create({ fromLocationId: mainId, toLocationId: wh.id, lines: [{ variantId: rice, quantity: "5" }] }))
          .body.message;
        const res = await request(app).post(`/api/transfers/${draft.id}/dispatch`).set("Authorization", admin());
        expect(res.status).to.equal(409);
        expect(res.body.message).to.equal("Only 2 pc of Rice at Main store.");
        expect(await level(rice, mainId)).to.equal("2");
      });

      it("only lets employees send from where they work, and cancels drafts only", async () => {
        const rice = await item("Rice", "5");
        const mainId = (await main()).id;
        const wh = await warehouse();
        expect((await create({ fromLocationId: wh.id, toLocationId: mainId, lines: [{ variantId: rice, quantity: "1" }] }, mover())).status).to.equal(403);

        const draft = (await create({ fromLocationId: mainId, toLocationId: wh.id, lines: [{ variantId: rice, quantity: "1" }] }, mover()))
          .body.message;
        const cancelled = await request(app).post(`/api/transfers/${draft.id}/cancel`).set("Authorization", mover());
        expect(cancelled.body.message.status).to.equal("CANCELLED");
        expect((await request(app).post(`/api/transfers/${draft.id}/dispatch`).set("Authorization", mover())).status).to.equal(409);
      });
    });

    describe("inventory reports", () => {
      it("values stock, lists what's low or out, and ranks movers", async () => {
        const fast = await item("Coffee", "20", { lowStockThreshold: "5" });
        await item("Tea", "3", { lowStockThreshold: "5" });
        await item("Sugar", "0");
        await request(app)
          .post("/api/sales")
          .set("Authorization", admin())
          .send({ items: [{ variantId: fast, quantity: "6" }], payments: [{ method: "CASH", amount: 30000 }] });

        const valuation = (await request(app).get("/api/reports/inventory/valuation").set("Authorization", admin())).body.message;
        expect(valuation.rows.map((r: any) => [r.item, r.onHand, r.value])).to.deep.equal([
          ["Coffee", "14", 28000],
          ["Tea", "3", 6000],
          ["Sugar", "0", 0],
        ]);
        expect(valuation.totals).to.include({ value: 34000, inStock: 2 });

        const status = (await request(app).get("/api/reports/inventory/stock-status").set("Authorization", viewer())).body.message;
        expect(status.rows.map((r: any) => [r.item, r.status])).to.deep.equal([
          ["Sugar", "OUT"],
          ["Tea", "LOW"],
        ]);

        const movers = (await request(app).get("/api/reports/inventory/movers?order=fast").set("Authorization", viewer())).body
          .message;
        expect(movers.rows[0]).to.include({ item: "Coffee", unitsSold: "6", revenue: 30000 });
        expect(movers.totals).to.include({ items: 3, notSold: 2 });
        const slow = (await request(app).get("/api/reports/inventory/movers?order=slow&limit=1").set("Authorization", viewer())).body
          .message;
        expect(slow.rows).to.have.length(1);
        expect(slow.rows[0].unitsSold).to.equal("0");
      });

      it("adds up movements and adjustments, with money only for COST_VIEW", async () => {
        const id = await item("Eggs", "12");
        await request(app)
          .post(`/api/inventory/variants/${id}/adjust`)
          .set("Authorization", admin())
          .send({ type: "WASTE", quantity: "3", reason: "Cracked", reasonCode: "DAMAGED" });

        const adjustments = (await request(app).get("/api/reports/inventory/adjustments").set("Authorization", admin())).body.message;
        expect(adjustments.rows).to.deep.equal([{ reasonCode: "DAMAGED", count: 1, lost: -6000, gained: 0 }]);
        const noCost = (await request(app).get("/api/reports/inventory/adjustments").set("Authorization", viewer())).body.message;
        expect(noCost.rows).to.deep.equal([{ reasonCode: "DAMAGED", count: 1 }]);

        const movements = (await request(app).get("/api/reports/inventory/movements").set("Authorization", admin())).body.message;
        expect(movements.rows.map((r: any) => r.type).sort()).to.deep.equal(["INITIAL", "WASTE"]);
        expect(movements.totals.count).to.equal(2);
      });
    });
  });
});
