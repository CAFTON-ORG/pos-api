import { expect } from "chai";
import request from "supertest";
import { describe, it, before, beforeEach, after } from "mocha";
import app from "../src/app";
import prisma from "../src/utils/prisma";
import RedisUtil from "../src/utils/redis.util";
import JwtUtil from "../src/utils/jwt.util";
import { hasTestDatabase, resetCatalog, resetDatabase, TEST_TENANT } from "./db";
import type { Permission, Role } from "../src/generated/prisma/client";

describe("Inventory", () => {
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
  // Can do everything with stock but not see costs.
  const stocker = () => bearer("emp-1", "EMPLOYEE", ["INVENTORY_VIEW", "INVENTORY_RESTOCK", "INVENTORY_ADJUST"]);

  describe("access and validation", () => {
    it("needs the matching permission for each action", async () => {
      const viewOnly = bearer("emp-1", "EMPLOYEE", ["INVENTORY_VIEW"]);
      const none = bearer("emp-1", "EMPLOYEE");
      const checks = [
        request(app).get("/api/inventory").set("Authorization", none),
        request(app).get("/api/inventory/summary").set("Authorization", none),
        request(app).get("/api/inventory/variants/x/movements").set("Authorization", none),
        request(app).post("/api/inventory/variants/x/restock").set("Authorization", viewOnly).send({ quantity: "1" }),
        request(app)
          .post("/api/inventory/variants/x/adjust")
          .set("Authorization", viewOnly)
          .send({ type: "WASTE", quantity: "1", reason: "Spilled" }),
      ];
      for (const res of await Promise.all(checks)) expect(res.status).to.equal(403);
    });

    it("asks for a counted quantity on a count, and a reason on every adjustment", async () => {
      const send = (body: object) =>
        request(app).post("/api/inventory/variants/x/adjust").set("Authorization", admin()).send(body);
      expect((await send({ type: "COUNT", quantity: "4", reason: "Shelf count" })).status).to.equal(400);
      expect((await send({ type: "WASTE", quantity: "1" })).status).to.equal(400);
      expect((await send({ type: "TELEPORT", quantity: "1", reason: "?" })).status).to.equal(400);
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

    /** Creates a one-variant product through the API and returns the variant id. */
    async function item(name: string, stock: string | null, extra: Record<string, unknown> = {}) {
      const res = await request(app)
        .post("/api/products")
        .set("Authorization", admin())
        .send({
          name,
          variants: [
            {
              name: "Regular",
              unitId: "unit-pc",
              price: 5000,
              cost: 3000,
              trackStock: true,
              initialStock: stock,
              lowStockThreshold: null,
              ...extra,
            },
          ],
        });
      expect(res.status, JSON.stringify(res.body)).to.equal(201);
      return res.body.message.variants[0].id as string;
    }

    const onHand = async (variantId: string) =>
      (await prisma.stockLevel.findFirstOrThrow({ where: { variantId } })).quantity.toString();

    const restock = (variantId: string, body: object, token = stocker()) =>
      request(app).post(`/api/inventory/variants/${variantId}/restock`).set("Authorization", token).send(body);

    const adjust = (variantId: string, body: object, token = stocker()) =>
      request(app).post(`/api/inventory/variants/${variantId}/adjust`).set("Authorization", token).send(body);

    it("restocks, and only someone who sees costs moves the item's (average) cost", async () => {
      const id = await item("Milk", "10");

      const res = await restock(id, { quantity: "5", unitCost: 9999, reason: "Delivery" });
      expect(res.status).to.equal(201);
      expect(res.body.message).to.include({ type: "RESTOCK", quantity: "5", balance: "15" });
      expect((await prisma.productVariant.findUniqueOrThrow({ where: { id } })).cost).to.equal(3000);

      // Moving average: 15 on hand at ₱30.00 and 5 more at ₱32.00 → ₱30.50.
      await restock(id, { quantity: "5", unitCost: 3200 }, admin());
      expect((await prisma.productVariant.findUniqueOrThrow({ where: { id } })).cost).to.equal(3050);
      expect(await onHand(id)).to.equal("20");
    });

    it("records waste as negative and a count as the difference", async () => {
      const id = await item("Eggs", "30");

      const waste = await adjust(id, { type: "WASTE", quantity: "2", reason: "Cracked" });
      expect(waste.body.message).to.include({ quantity: "-2", balance: "28" });

      const count = await adjust(id, { type: "COUNT", countedQty: "25", reason: "Shelf count" });
      expect(count.body.message).to.include({ type: "COUNT", quantity: "-3", balance: "25" });

      const same = await adjust(id, { type: "COUNT", countedQty: "25", reason: "Recount" });
      expect(same.status).to.equal(400);
    });

    it("won't go below zero unless an admin overrides it", async () => {
      const id = await item("Bread", "3");

      const blocked = await adjust(id, { type: "WASTE", quantity: "5", reason: "Moldy" });
      expect(blocked.status).to.equal(409);
      expect(blocked.body.message).to.equal("Only 3 pc left.");

      const employeeOverride = await adjust(id, { type: "WASTE", quantity: "5", reason: "Moldy", override: true });
      expect(employeeOverride.status).to.equal(409);

      const adminOverride = await adjust(id, { type: "ADJUSTMENT", quantity: "-5", reason: "Miscount", override: true }, admin());
      expect(adminOverride.status).to.equal(201);
      expect(adminOverride.body.message.balance).to.equal("-2");

      const [latest] = (await request(app).get(`/api/inventory/variants/${id}/movements`).set("Authorization", admin())).body
        .message.items;
      expect(latest).to.include({ type: "ADJUSTMENT", createdBy: "admin-1", approvedBy: "admin-1" });
    });

    it("keeps the balance right when many changes hit the same item at once", async () => {
      const id = await item("Water", "10");

      const changes = [
        ...Array.from({ length: 15 }, () => restock(id, { quantity: "2" })),
        ...Array.from({ length: 10 }, () => adjust(id, { type: "WASTE", quantity: "1", reason: "Leak" })),
      ];
      for (const res of await Promise.all(changes)) expect(res.status).to.equal(201);

      // 10 + 15×2 − 10×1
      expect(await onHand(id)).to.equal("30");

      // Each movement's balance follows from the one before it: no lost updates.
      const ledger = await prisma.stockMovement.findMany({ where: { variantId: id }, orderBy: { balance: "asc" } });
      expect(ledger).to.have.length(26);
      const balances = new Set(ledger.map((m) => m.balance.toString()));
      for (const m of ledger) {
        if (m.type !== "INITIAL") expect(balances.has(m.balance.minus(m.quantity).toString())).to.equal(true);
      }
    });

    it("lists out of stock first, then low, and hides costs without COST_VIEW", async () => {
      await item("Apples", "50", { lowStockThreshold: "10" });
      await item("Bananas", "4", { lowStockThreshold: "10" });
      await item("Cherries", null);

      const list = await request(app).get("/api/inventory").set("Authorization", admin());
      expect(list.body.message.items.map((r: any) => [r.product.name, r.isOut, r.isLow])).to.deep.equal([
        ["Cherries", true, false],
        ["Bananas", false, true],
        ["Apples", false, false],
      ]);
      expect(list.body.message.items[2].stockValue).to.equal(150000);

      const low = await request(app).get("/api/inventory?filter=low").set("Authorization", stocker());
      expect(low.body.message.items).to.have.length(1);
      expect(low.body.message.items[0]).to.not.have.property("cost");

      const summary = await request(app).get("/api/inventory/summary").set("Authorization", admin());
      expect(summary.body.message).to.deep.include({ trackedItems: 3, lowStock: 1, outOfStock: 1, stockValue: 162000 });
      // Everything on hand added up, and value by category (none set here).
      expect(summary.body.message.unitsOnHand).to.equal(54);
      expect(summary.body.message.byCategory).to.deep.equal([{ category: null, items: 2, value: 162000 }]);

      const summaryNoCost = await request(app).get("/api/inventory/summary").set("Authorization", stocker());
      expect(summaryNoCost.body.message).to.not.have.property("stockValue");
    });

    it("hides unit cost in history without COST_VIEW", async () => {
      const id = await item("Rice", "8");
      const history = await request(app).get(`/api/inventory/variants/${id}/movements`).set("Authorization", stocker());
      expect(history.body.message.items[0]).to.include({ type: "INITIAL", quantity: "8", unitCost: null });
    });

    it("refuses untracked and archived items", async () => {
      const untracked = await item("Haircut", null, { trackStock: false });
      expect((await restock(untracked, { quantity: "1" })).status).to.equal(400);

      const id = await item("Old stock", "5");
      const product = await prisma.productVariant.findUniqueOrThrow({ where: { id } });
      await request(app).post(`/api/products/${product.productId}/archive`).set("Authorization", admin());
      expect((await restock(id, { quantity: "1" })).status).to.equal(400);
    });
  });
});
