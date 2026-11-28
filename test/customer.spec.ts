import { expect } from "chai";
import request from "supertest";
import { describe, it, before, beforeEach, after } from "mocha";
import app from "../src/app";
import prisma from "../src/utils/prisma";
import RedisUtil from "../src/utils/redis.util";
import JwtUtil from "../src/utils/jwt.util";
import { hasTestDatabase, resetCatalog, resetDatabase, TEST_TENANT } from "./db";
import type { Permission, Role } from "../src/generated/prisma/client";

describe("Customers", () => {
  const originalUseConnection = RedisUtil.useConnection;

  before(() => {
    RedisUtil.useConnection = (() => ({ get: async () => null })) as any;
  });

  after(() => {
    RedisUtil.useConnection = originalUseConnection;
  });

  const bearer = (role: Role, permissions: Permission[] = []) =>
    `Bearer ${JwtUtil.signAccessToken({ ...TEST_TENANT, userId: role === "ADMIN" ? "admin-1" : "emp-1", role, permissions })}`;
  const admin = () => bearer("ADMIN");
  const cashier = () => bearer("EMPLOYEE");
  const manager = () => bearer("EMPLOYEE", ["CUSTOMERS_MANAGE"]);

  describe("access and validation", () => {
    it("needs CUSTOMERS_MANAGE to edit or archive", async () => {
      const checks = [
        request(app).patch("/api/customers/x").set("Authorization", cashier()).send({ name: "A" }),
        request(app).post("/api/customers/x/archive").set("Authorization", cashier()),
        request(app).post("/api/customers/x/restore").set("Authorization", cashier()),
      ];
      for (const res of await Promise.all(checks)) expect(res.status).to.equal(403);
      expect((await request(app).get("/api/customers")).status).to.equal(401);
    });

    it("validates the fields", async () => {
      const send = (body: object) => request(app).post("/api/customers").set("Authorization", admin()).send(body);
      expect((await send({})).status).to.equal(400);
      expect((await send({ name: "Ana", phone: "call me" })).status).to.equal(400);
      expect((await send({ name: "Ana", email: "nope" })).status).to.equal(400);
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

    const create = (body: object, token = manager()) =>
      request(app).post("/api/customers").set("Authorization", token).send(body);

    it("lets a cashier quick-add a name and phone, but nothing more", async () => {
      const quick = await create({ name: "Ana Cruz", phone: "0917 123-4567" }, cashier());
      expect(quick.status, JSON.stringify(quick.body)).to.equal(201);
      expect(quick.body.message).to.include({ name: "Ana Cruz", phone: "09171234567" });
      expect(quick.body.message).not.to.have.property("visits");

      const more = await create({ name: "Ben", email: "ben@example.com" }, cashier());
      expect(more.status).to.equal(403);
    });

    it("keeps phone numbers and emails unique, ignoring formatting and case", async () => {
      await create({ name: "Ana", phone: "0917-123-4567", email: "Ana@Example.com" });
      expect((await create({ name: "Other", phone: "0917 123 4567" })).status).to.equal(409);
      expect((await create({ name: "Other", email: "ana@example.com" })).status).to.equal(409);
    });

    it("finds customers by name, phone or email", async () => {
      await create({ name: "Ana Cruz", phone: "09171234567" });
      await create({ name: "Ben Reyes", email: "ben@example.com" });
      const find = async (search: string) =>
        (await request(app).get(`/api/customers?search=${encodeURIComponent(search)}`).set("Authorization", cashier())).body
          .message.items.map((c: any) => c.name);
      expect(await find("cruz")).to.deep.equal(["Ana Cruz"]);
      expect(await find("0917 123")).to.deep.equal(["Ana Cruz"]);
      expect(await find("ben@")).to.deep.equal(["Ben Reyes"]);
    });

    it("attaches a customer at checkout and adds up what they bought", async () => {
      const ana = (await create({ name: "Ana", phone: "0917" })).body.message;
      const product = await request(app)
        .post("/api/products")
        .set("Authorization", admin())
        .send({ name: "Tea", variants: [{ name: "Regular", unitId: "unit-pc", price: 5000, trackStock: false }] });
      const variantId = product.body.message.variants[0].id;
      const sell = (customerId: string | null) =>
        request(app)
          .post("/api/sales")
          .set("Authorization", cashier())
          .send({ items: [{ variantId, quantity: "2" }], payments: [{ method: "CASH", amount: 10000 }], customerId });

      const sale = await sell(ana.id);
      expect(sale.status, JSON.stringify(sale.body)).to.equal(201);
      expect(sale.body.message.customer).to.deep.equal({ id: ana.id, name: "Ana", phone: "0917" });
      await sell(null);

      const detail = await request(app).get(`/api/customers/${ana.id}`).set("Authorization", admin());
      expect(detail.body.message).to.include({ visits: 1, spent: 10000 });
      expect(detail.body.message.recentSales).to.have.length(1);

      const theirs = await request(app).get(`/api/sales?customerId=${ana.id}`).set("Authorization", admin());
      expect(theirs.body.message.total).to.equal(1);
      expect(theirs.body.message.items[0].customer).to.deep.equal({ id: ana.id, name: "Ana" });

      // Employees can look them up, but not how much they spend or their sales.
      const asCashier = await request(app).get(`/api/customers/${ana.id}`).set("Authorization", cashier());
      expect(asCashier.body.message).not.to.have.property("spent");
      expect(asCashier.body.message).not.to.have.property("recentSales");
    });

    it("refuses archived customers at checkout, and lets an admin change a sale's customer", async () => {
      const ana = (await create({ name: "Ana" })).body.message;
      const ben = (await create({ name: "Ben" })).body.message;
      const product = await request(app)
        .post("/api/products")
        .set("Authorization", admin())
        .send({ name: "Tea", variants: [{ name: "Regular", unitId: "unit-pc", price: 5000, trackStock: false }] });
      const variantId = product.body.message.variants[0].id;

      await request(app).post(`/api/customers/${ben.id}/archive`).set("Authorization", manager());
      const archived = await request(app)
        .post("/api/sales")
        .set("Authorization", cashier())
        .send({ items: [{ variantId, quantity: "1" }], payments: [{ method: "CASH", amount: 5000 }], customerId: ben.id });
      expect(archived.status).to.equal(400);

      const sale = (
        await request(app)
          .post("/api/sales")
          .set("Authorization", cashier())
          .send({ items: [{ variantId, quantity: "1" }], payments: [{ method: "CASH", amount: 5000 }] })
      ).body.message;

      const change = (customerId: string | null, token = admin()) =>
        request(app).patch(`/api/sales/${sale.id}/customer`).set("Authorization", token).send({ customerId });
      expect((await change(ana.id, cashier())).status).to.equal(403);
      expect((await change(ana.id)).body.message.customer.id).to.equal(ana.id);
      expect((await change(null)).body.message.customer).to.equal(null);
      expect(await prisma.sale.count({ where: { customerId: { not: null } } })).to.equal(0);
    });
  });
});
