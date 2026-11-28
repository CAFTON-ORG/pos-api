import { expect } from "chai";
import request from "supertest";
import { describe, it, before, beforeEach, after } from "mocha";
import app from "../src/app";
import prisma from "../src/utils/prisma";
import RedisUtil from "../src/utils/redis.util";
import JwtUtil from "../src/utils/jwt.util";
import { hasTestDatabase, resetCatalog, resetDatabase, TEST_TENANT } from "./db";
import type { Permission, Role } from "../src/generated/prisma/client";

describe("Receiving deliveries and counting stock", () => {
  const originalUseConnection = RedisUtil.useConnection;
  const bearer = (userId: string, role: Role, permissions: Permission[] = []) =>
    `Bearer ${JwtUtil.signAccessToken({ ...TEST_TENANT, userId, role, permissions })}`;
  const admin = bearer("admin-1", "ADMIN");
  const receiver = bearer("emp-1", "EMPLOYEE", ["INVENTORY_VIEW", "INVENTORY_RESTOCK"]);
  const counter = bearer("emp-1", "EMPLOYEE", ["INVENTORY_VIEW", "INVENTORY_ADJUST"]);
  const receive = (body: object, token = admin) =>
    request(app).post("/api/inventory/receipts").set("Authorization", token).send(body);
  const count = (body: object, token = admin) =>
    request(app).post("/api/inventory/counts").set("Authorization", token).send(body);

  before(() => {
    RedisUtil.useConnection = (() => ({ get: async () => null })) as any;
  });

  after(() => {
    RedisUtil.useConnection = originalUseConnection;
  });

  it("need the matching permission and at least one line", async () => {
    expect((await receive({ lines: [{ variantId: "x", quantity: "1" }] }, counter)).status).to.equal(403);
    expect((await count({ reason: "Shelf", lines: [{ variantId: "x", countedQty: "1" }] }, receiver)).status).to.equal(403);
    expect((await receive({ lines: [] })).status).to.equal(400);
    expect((await count({ lines: [{ variantId: "x", countedQty: "1" }] })).status).to.equal(400);
  });

  describe("with a database", function () {
    before(async function () {
      if (!hasTestDatabase()) return this.skip();
      this.timeout(20000);
      await resetDatabase([
        { id: "admin-1", role: "ADMIN" },
        { id: "emp-1", role: "EMPLOYEE" },
      ]);
    });

    beforeEach(resetCatalog);

    async function item(name: string, stock: string, unitId = "unit-pc") {
      const res = await request(app)
        .post("/api/products")
        .set("Authorization", admin)
        .send({
          name,
          variants: [{ name: "Regular", unitId, price: 5000, cost: 3000, trackStock: true, initialStock: stock }],
        });
      expect(res.status, JSON.stringify(res.body)).to.equal(201);
      return res.body.message.variants[0].id as string;
    }
    const onHand = async (variantId: string) =>
      (await prisma.stockLevel.findFirstOrThrow({ where: { variantId } })).quantity.toString();
    const costOf = async (id: string) => (await prisma.productVariant.findUniqueOrThrow({ where: { id } })).cost;

    describe("receiving a delivery", () => {
      it("restocks every line in one save, with the reference on each", async () => {
        const milk = await item("Milk", "4");
        const rice = await item("Rice", "2.5", "unit-kg");

        const res = await receive({
          reference: "DR-001",
          note: "Morning truck",
          lines: [
            { variantId: milk, quantity: "12", unitCost: 3200 },
            { variantId: rice, quantity: "25", unitCost: null },
          ],
        });
        expect(res.status, JSON.stringify(res.body)).to.equal(201);
        expect(res.body.message.lines).to.deep.equal([
          { variantId: milk, quantity: "12", balance: "16" },
          { variantId: rice, quantity: "25.000", balance: "27.500" },
        ]);

        const movement = await prisma.stockMovement.findFirstOrThrow({ where: { variantId: milk, type: "RESTOCK" } });
        expect(movement.reason).to.equal("Delivery DR-001 · Morning truck");
        // Moving average: 4 on hand at ₱30.00 and 12 more at ₱32.00 → ₱31.50.
        expect(await costOf(milk)).to.equal(3150);
        expect(await costOf(rice)).to.equal(3000);
      });

      it("ignores unit costs from someone who can't see costs", async () => {
        const eggs = await item("Eggs", "0");
        await receive({ lines: [{ variantId: eggs, quantity: "30", unitCost: 1 }] }, receiver);
        expect(await onHand(eggs)).to.equal("30");
        expect(await costOf(eggs)).to.equal(3000);
      });

      it("saves nothing when a line is bad, and says which", async () => {
        const good = await item("Good", "1");
        const old = await item("Old", "1");
        const variant = await prisma.productVariant.findUniqueOrThrow({ where: { id: old } });
        await request(app).post(`/api/products/${variant.productId}/archive`).set("Authorization", admin);

        const res = await receive({
          lines: [
            { variantId: good, quantity: "5" },
            { variantId: old, quantity: "5" },
          ],
        });
        expect(res.status).to.equal(400);
        expect(res.body.message).to.equal("Line 2 (Old): this item is archived.");
        expect(await onHand(good)).to.equal("1");

        const twice = await receive({
          lines: [
            { variantId: good, quantity: "1" },
            { variantId: good, quantity: "1" },
          ],
        });
        expect(twice.body.message).to.equal("Line 2 (Good): listed more than once.");

        const half = await receive({ lines: [{ variantId: good, quantity: "1.5" }] });
        expect(half.status).to.equal(400);
        expect(half.body.message).to.include("Line 1 (Good)");
      });

      it("keeps the balance right when a delivery and sales hit the same item at once", async () => {
        const water = await item("Water", "10");
        const sale = () =>
          request(app)
            .post("/api/sales")
            .set("Authorization", admin)
            .send({ items: [{ variantId: water, quantity: "2" }], payments: [{ method: "CASH", amount: 10000 }] });

        const results = await Promise.all([sale(), receive({ lines: [{ variantId: water, quantity: "5" }] }), sale(), sale()]);
        for (const r of results) expect(r.status, JSON.stringify(r.body)).to.equal(201);
        // 10 + 5 − 3 × 2
        expect(await onHand(water)).to.equal("9");
      });
    });

    describe("counting stock", () => {
      it("records only the differences", async () => {
        const apples = await item("Apples", "10");
        const bananas = await item("Bananas", "5");
        const cherries = await item("Cherries", "0");

        const res = await count(
          {
            reason: "Monthly count",
            lines: [
              { variantId: apples, countedQty: "8" },
              { variantId: bananas, countedQty: "5" },
              { variantId: cherries, countedQty: "3" },
            ],
          },
          counter,
        );
        expect(res.status, JSON.stringify(res.body)).to.equal(201);
        expect(res.body.message.adjusted).to.equal(2);
        expect(res.body.message.lines).to.deep.equal([
          { variantId: apples, before: "10", counted: "8", difference: "-2" },
          { variantId: bananas, before: "5", counted: "5", difference: "0" },
          { variantId: cherries, before: "0", counted: "3", difference: "3" },
        ]);

        const counts = await prisma.stockMovement.findMany({ where: { type: "COUNT" }, select: { variantId: true, reason: true } });
        expect(counts.map((c) => c.variantId)).to.have.members([apples, cherries]);
        expect(counts.every((c) => c.reason === "Monthly count")).to.equal(true);
      });

      it("counts against what's on hand when saved, so a sale during the count isn't lost", async () => {
        const soap = await item("Soap", "10");
        // The counter opened the sheet seeing 10; meanwhile 4 were sold.
        await request(app)
          .post("/api/sales")
          .set("Authorization", admin)
          .send({ items: [{ variantId: soap, quantity: "4" }], payments: [{ method: "CASH", amount: 20000 }] });

        const res = await count({ reason: "Shelf", lines: [{ variantId: soap, countedQty: "7" }] });
        expect(res.body.message.lines[0]).to.include({ before: "6", counted: "7", difference: "1" });
        expect(await onHand(soap)).to.equal("7");
      });

      it("saves nothing when a line is bad", async () => {
        const salt = await item("Salt", "4");
        const res = await count({
          reason: "Shelf",
          lines: [
            { variantId: salt, countedQty: "2" },
            { variantId: "gone", countedQty: "1" },
          ],
        });
        expect(res.status).to.equal(400);
        expect(res.body.message).to.equal("Line 2: that item no longer exists.");
        expect(await onHand(salt)).to.equal("4");
      });
    });
  });
});
