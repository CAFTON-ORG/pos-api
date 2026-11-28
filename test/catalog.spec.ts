import { expect } from "chai";
import request from "supertest";
import { describe, it, before, beforeEach, after } from "mocha";
import app from "../src/app";
import prisma from "../src/utils/prisma";
import RedisUtil from "../src/utils/redis.util";
import JwtUtil from "../src/utils/jwt.util";
import { hasTestDatabase, resetCatalog, resetDatabase, TEST_TENANT } from "./db";
import type { Permission, Role } from "../src/generated/prisma/client";

describe("Catalog", () => {
  const originalUseConnection = RedisUtil.useConnection;

  before(() => {
    RedisUtil.useConnection = (() => ({ get: async () => null })) as any;
  });

  after(() => {
    RedisUtil.useConnection = originalUseConnection;
  });

  const bearer = (role: Role, permissions: Permission[] = [], userId = "admin-1") =>
    `Bearer ${JwtUtil.signAccessToken({ ...TEST_TENANT, userId, role, permissions })}`;
  const admin = () => bearer("ADMIN");

  const variant = (overrides: Record<string, unknown> = {}) => ({
    name: "Regular",
    unitId: "unit-pc",
    sku: null,
    barcode: null,
    price: 14500,
    cost: 9000,
    trackStock: true,
    initialStock: null,
    lowStockThreshold: null,
    ...overrides,
  });

  // Guards and validation run before any database work.
  describe("access and validation", () => {
    it("needs a session to read the catalog", async () => {
      const res = await request(app).get("/api/products");
      expect(res.status).to.equal(401);
    });

    it("keeps catalog changes admin-only", async () => {
      const token = bearer("EMPLOYEE", ["INVENTORY_VIEW", "INVENTORY_RESTOCK", "INVENTORY_ADJUST", "COST_VIEW"]);
      const checks = [
        request(app).post("/api/products").set("Authorization", token).send({}),
        request(app).put("/api/products/x").set("Authorization", token).send({}),
        request(app).post("/api/products/x/archive").set("Authorization", token),
        request(app).post("/api/products/x/restore").set("Authorization", token),
        request(app).post("/api/categories").set("Authorization", token).send({ name: "Drinks" }),
        request(app).patch("/api/categories/x").set("Authorization", token).send({ name: "Drinks" }),
      ];
      for (const res of await Promise.all(checks)) expect(res.status).to.equal(403);
    });

    it("requires at least one variant", async () => {
      const res = await request(app).post("/api/products").set("Authorization", admin()).send({ name: "Coffee", variants: [] });
      expect(res.status).to.equal(400);
    });

    it("rejects a price in pesos instead of centavos", async () => {
      const res = await request(app)
        .post("/api/products")
        .set("Authorization", admin())
        .send({ name: "Coffee", variants: [variant({ price: 145.5 })] });
      expect(res.status).to.equal(400);
    });

    it("doesn't let a new product claim existing variants", async () => {
      const res = await request(app)
        .post("/api/products")
        .set("Authorization", admin())
        .send({ name: "Coffee", variants: [variant({ id: "someone-elses" })] });
      expect(res.status).to.equal(400);
    });
  });

  // These need Postgres: set TEST_DATABASE_URL to a throwaway database with
  // migrations applied (see README). Every table they use is wiped first.
  describe("with a database", function () {
    before(async function () {
      if (!hasTestDatabase()) return this.skip();
      await resetDatabase([{ id: "admin-1", role: "ADMIN" }]);
    });

    beforeEach(resetCatalog);

    const create = (body: Record<string, unknown>) =>
      request(app).post("/api/products").set("Authorization", admin()).send(body);

    it("creates a product with opening stock and records it in the ledger", async () => {
      const res = await create({
        name: "Iced Coffee",
        variants: [variant({ name: "12 oz", sku: "ic-12", initialStock: "24", lowStockThreshold: "5" })],
      });
      expect(res.status).to.equal(201);

      const [v] = res.body.message.variants;
      expect(v.sku).to.equal("IC-12");
      expect(v.cost).to.equal(9000);
      expect(v.stock).to.deep.equal({ quantity: "24", lowStockThreshold: "5" });

      const movements = await prisma.stockMovement.findMany({ where: { variantId: v.id } });
      expect(movements).to.have.length(1);
      expect(movements[0].type).to.equal("INITIAL");
      expect(movements[0].balance.toString()).to.equal("24");
      expect(movements[0].createdById).to.equal("admin-1");
    });

    it("formats quantities to the unit's precision and rejects extra decimals", async () => {
      const ok = await create({ name: "Rice", variants: [variant({ unitId: "unit-kg", initialStock: "1.5" })] });
      expect(ok.body.message.variants[0].stock.quantity).to.equal("1.500");

      const tooPrecise = await create({ name: "Sugar", variants: [variant({ unitId: "unit-kg", initialStock: "1.2345" })] });
      expect(tooPrecise.status).to.equal(400);

      const halfPiece = await create({ name: "Bread", variants: [variant({ initialStock: "1.5" })] });
      expect(halfPiece.status).to.equal(400);
      expect(halfPiece.body.message).to.include("whole numbers");
    });

    it("rejects a SKU already used by another product, ignoring case", async () => {
      await create({ name: "Latte", variants: [variant({ sku: "LAT-1" })] });
      const res = await create({ name: "Mocha", variants: [variant({ sku: "lat-1" })] });
      expect(res.status).to.equal(409);
      expect(res.body.message).to.equal("SKU LAT-1 is already used by another item.");
    });

    it("rejects the same barcode on two variants of one product", async () => {
      const res = await create({
        name: "Water",
        variants: [variant({ name: "500 mL", barcode: "480001" }), variant({ name: "1 L", barcode: "480001" })],
      });
      expect(res.status).to.equal(409);
    });

    it("archives variants left out of an update and frees their codes", async () => {
      const created = await create({
        name: "Tea",
        variants: [variant({ name: "Hot", sku: "TEA-H" }), variant({ name: "Iced", sku: "TEA-I" })],
      });
      const [hot, iced] = created.body.message.variants;

      const res = await request(app)
        .put(`/api/products/${created.body.message.id}`)
        .set("Authorization", admin())
        .send({ name: "Tea", variants: [variant({ id: hot.id, name: "Hot", sku: "TEA-I" })] });
      expect(res.status).to.equal(200);

      const byId = Object.fromEntries(res.body.message.variants.map((v: any) => [v.id, v]));
      expect(byId[hot.id]).to.include({ status: "ACTIVE", sku: "TEA-I" });
      expect(byId[iced.id]).to.include({ status: "ARCHIVED", sku: null });
    });

    it("won't change the unit of a variant that has stock history", async () => {
      const created = await create({ name: "Flour", variants: [variant({ initialStock: "10" })] });
      const [v] = created.body.message.variants;

      const res = await request(app)
        .put(`/api/products/${created.body.message.id}`)
        .set("Authorization", admin())
        .send({ name: "Flour", variants: [variant({ id: v.id, unitId: "unit-kg" })] });
      expect(res.status).to.equal(400);
    });

    it("hides cost from anyone without COST_VIEW", async () => {
      const created = await create({ name: "Cookie", variants: [variant()] });
      const path = `/api/products/${created.body.message.id}`;

      const cashier = await request(app).get(path).set("Authorization", bearer("EMPLOYEE", ["INVENTORY_VIEW"], "e-1"));
      expect(cashier.body.message.variants[0]).to.not.have.property("cost");

      const trusted = await request(app).get(path).set("Authorization", bearer("EMPLOYEE", ["COST_VIEW"], "e-2"));
      expect(trusted.body.message.variants[0].cost).to.equal(9000);
    });

    it("lists by status and finds products by barcode", async () => {
      await create({ name: "Banana", variants: [variant({ barcode: "999123" })] });
      const archived = await create({ name: "Apple", variants: [variant()] });
      await request(app).post(`/api/products/${archived.body.message.id}/archive`).set("Authorization", admin());

      const active = await request(app).get("/api/products?search=99912").set("Authorization", admin());
      expect(active.body.message.items.map((p: any) => p.name)).to.deep.equal(["Banana"]);

      const list = await request(app).get("/api/products?status=ARCHIVED").set("Authorization", admin());
      expect(list.body.message.items.map((p: any) => p.name)).to.deep.equal(["Apple"]);
    });

    it("won't archive a category that still has active products", async () => {
      const category = await request(app).post("/api/categories").set("Authorization", admin()).send({ name: "Drinks" });
      const id = category.body.message.id;
      await create({ name: "Soda", categoryId: id, variants: [variant()] });

      const dup = await request(app).post("/api/categories").set("Authorization", admin()).send({ name: "drinks" });
      expect(dup.status).to.equal(409);

      const list = await request(app).get("/api/categories").set("Authorization", admin());
      expect(list.body.message.items[0]).to.include({ name: "Drinks", productCount: 1 });

      const archive = await request(app).patch(`/api/categories/${id}`).set("Authorization", admin()).send({ status: "ARCHIVED" });
      expect(archive.status).to.equal(409);
    });

    it("archives an empty category, lists it under archived, and restores it", async () => {
      const created = await request(app).post("/api/categories").set("Authorization", admin()).send({ name: "Seasonal" });
      const path = `/api/categories/${created.body.message.id}`;

      const archived = await request(app).patch(path).set("Authorization", admin()).send({ status: "ARCHIVED" });
      expect(archived.body.message).to.include({ name: "Seasonal", status: "ARCHIVED" });

      const names = async (query: string) =>
        (await request(app).get(`/api/categories${query}`).set("Authorization", admin())).body.message.items.map((c: any) => c.name);
      expect(await names("")).to.not.include("Seasonal");
      expect(await names("?status=ARCHIVED")).to.deep.equal(["Seasonal"]);

      const restored = await request(app).patch(path).set("Authorization", admin()).send({ status: "ACTIVE" });
      expect(restored.body.message.status).to.equal("ACTIVE");
      expect(await names("")).to.include("Seasonal");
    });
  });
});
