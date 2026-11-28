import { expect } from "chai";
import request from "supertest";
import { describe, it, before, beforeEach, after } from "mocha";
import app from "../src/app";
import prisma from "../src/utils/prisma";
import RedisUtil from "../src/utils/redis.util";
import JwtUtil from "../src/utils/jwt.util";
import { hasTestDatabase, resetCatalog, resetDatabase, TEST_TENANT } from "./db";
import type { Permission, Role } from "../src/generated/prisma/client";

describe("Locations", () => {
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
  const stocker = () => bearer("emp-1", "EMPLOYEE", ["INVENTORY_VIEW", "INVENTORY_RESTOCK", "INVENTORY_ADJUST"]);
  const cashier = () => bearer("emp-1", "EMPLOYEE");

  describe("access and validation", () => {
    it("lets only admins change locations", async () => {
      const checks = [
        request(app).post("/api/locations").set("Authorization", stocker()).send({ name: "Warehouse" }),
        request(app).patch("/api/locations/x").set("Authorization", stocker()).send({ name: "W" }),
        request(app).post("/api/locations/x/archive").set("Authorization", stocker()),
        request(app).post("/api/locations/x/default").set("Authorization", stocker()),
      ];
      for (const res of await Promise.all(checks)) expect(res.status).to.equal(403);
      expect((await request(app).get("/api/locations")).status).to.equal(401);
    });

    it("validates the fields", async () => {
      const send = (body: object) => request(app).post("/api/locations").set("Authorization", admin()).send(body);
      expect((await send({})).status).to.equal(400);
      expect((await send({ name: "W", type: "SHED" })).status).to.equal(400);
      expect((await send({ name: "W", code: "W 1" })).status).to.equal(400);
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

    const create = (body: object) => request(app).post("/api/locations").set("Authorization", admin()).send(body);
    const main = () => prisma.stockLocation.findFirstOrThrow({ where: { isDefault: true } });

    /** A one-variant tracked product with opening stock at the default location; returns the variant id. */
    async function item(name: string, stock: string) {
      const res = await request(app)
        .post("/api/products")
        .set("Authorization", admin())
        .send({
          name,
          variants: [
            { name: "Regular", unitId: "unit-pc", price: 5000, cost: 3000, trackStock: true, initialStock: stock },
          ],
        });
      expect(res.status, JSON.stringify(res.body)).to.equal(201);
      return res.body.message.variants[0].id as string;
    }

    it("creates a warehouse, uppercases its code and refuses duplicates", async () => {
      const res = await create({ name: "North Warehouse", code: "wh-1", type: "WAREHOUSE", address: " Bulacan " });
      expect(res.status, JSON.stringify(res.body)).to.equal(201);
      expect(res.body.message).to.include({ name: "North Warehouse", code: "WH-1", type: "WAREHOUSE", address: "Bulacan" });
      expect(res.body.message.isDefault).to.equal(false);

      expect((await create({ name: "north warehouse" })).status).to.equal(409);
      expect((await create({ name: "Other", code: "WH-1" })).status).to.equal(409);
    });

    it("lists the default first; employees see only where they work", async () => {
      const wh = (await create({ name: "Warehouse", type: "WAREHOUSE" })).body.message;
      await create({ name: "Annex" });

      const all = await request(app).get("/api/locations").set("Authorization", admin());
      expect(all.body.message.items.map((l: any) => l.isDefault)).to.deep.equal([true, false, false]);
      expect(all.body.message.items[0]).to.have.property("staffCount");

      // Not assigned anywhere: the default location only.
      const unassigned = await request(app).get("/api/locations").set("Authorization", cashier());
      expect(unassigned.body.message.items.map((l: any) => l.id)).to.deep.equal([(await main()).id]);
      expect(unassigned.body.message.items[0]).not.to.have.property("staffCount");
      expect(unassigned.body.message.items[0]).not.to.have.property("stockedItems");

      await request(app)
        .patch("/api/admin/employees/emp-1")
        .set("Authorization", admin())
        .send({ locationIds: [wh.id] });
      const assigned = await request(app).get("/api/locations").set("Authorization", cashier());
      expect(assigned.body.message.items.map((l: any) => l.id)).to.deep.equal([wh.id]);
      expect((await request(app).get(`/api/locations/${(await main()).id}`).set("Authorization", cashier())).status).to.equal(404);
    });

    it("keeps stock per location and refuses locations the employee doesn't work at", async () => {
      const id = await item("Rice", "10");
      const wh = (await create({ name: "Warehouse", type: "WAREHOUSE" })).body.message;

      const restock = (token: string, body: object) =>
        request(app).post(`/api/inventory/variants/${id}/restock`).set("Authorization", token).send(body);
      expect((await restock(admin(), { quantity: "4", locationId: wh.id })).status).to.equal(201);
      expect((await restock(stocker(), { quantity: "1", locationId: wh.id })).status).to.equal(403);

      const level = (locationId: string) =>
        prisma.stockLevel.findUniqueOrThrow({ where: { variantId_locationId: { variantId: id, locationId } } });
      expect((await level(wh.id)).quantity.toString()).to.equal("4");
      expect((await level((await main()).id)).quantity.toString()).to.equal("10");

      const list = await request(app).get(`/api/inventory?locationId=${wh.id}`).set("Authorization", admin());
      expect(list.body.message.items[0]).to.include({ quantity: "4" });
      expect(list.body.message.items[0].location).to.deep.equal({ id: wh.id, name: "Warehouse" });

      const summary = await request(app).get(`/api/inventory/summary?locationId=${wh.id}`).set("Authorization", admin());
      expect(summary.body.message).to.include({ trackedItems: 1, stockValue: 12000 });

      const locations = await request(app).get("/api/locations").set("Authorization", admin());
      const warehouse = locations.body.message.items.find((l: any) => l.id === wh.id);
      expect(warehouse).to.include({ stockedItems: 1, stockValue: 12000 });

      expect((await request(app).get("/api/inventory?locationId=nope").set("Authorization", admin())).status).to.equal(404);
    });

    it("rings up sales at a store, never at a warehouse or an archived location", async () => {
      const id = await item("Bread", "5");
      const wh = (await create({ name: "Warehouse", type: "WAREHOUSE" })).body.message;
      const annex = (await create({ name: "Annex" })).body.message;

      const sell = (locationId?: string) =>
        request(app)
          .post("/api/sales")
          .set("Authorization", admin())
          .send({ items: [{ variantId: id, quantity: "1" }], payments: [{ method: "CASH", amount: 5000 }], locationId });

      const atWarehouse = await sell(wh.id);
      expect(atWarehouse.status).to.equal(400);
      expect(atWarehouse.body.message).to.equal("Warehouse is a warehouse. Sales are rung up at a store.");

      const atDefault = await sell();
      expect(atDefault.status, JSON.stringify(atDefault.body)).to.equal(201);
      expect(atDefault.body.message.location).to.deep.equal({ id: (await main()).id, name: (await main()).name });

      await prisma.stockLocation.update({ where: { id: annex.id }, data: { status: "ARCHIVED" } });
      expect((await sell(annex.id)).status).to.equal(400);

      const filtered = await request(app).get(`/api/sales?locationId=${annex.id}`).set("Authorization", admin());
      expect(filtered.body.message.total).to.equal(0);
    });

    it("archives only an empty, non-default location", async () => {
      const id = await item("Salt", "3");
      const wh = (await create({ name: "Warehouse", type: "WAREHOUSE" })).body.message;
      await request(app)
        .post(`/api/inventory/variants/${id}/restock`)
        .set("Authorization", admin())
        .send({ quantity: "2", locationId: wh.id });

      const archive = (locationId: string) =>
        request(app).post(`/api/locations/${locationId}/archive`).set("Authorization", admin());

      expect((await archive((await main()).id)).status).to.equal(400);
      const stocked = await archive(wh.id);
      expect(stocked.status).to.equal(409);
      expect(stocked.body.message).to.equal("1 item still has stock at Warehouse. Move it out or count it to zero first.");

      await request(app)
        .post(`/api/inventory/variants/${id}/adjust`)
        .set("Authorization", admin())
        .send({ type: "COUNT", countedQty: "0", reason: "Moved to store", locationId: wh.id });
      const archived = await archive(wh.id);
      expect(archived.status).to.equal(200);
      expect(archived.body.message.status).to.equal("ARCHIVED");

      // Archived: no more stock changes there until it's restored.
      const restock = await request(app)
        .post(`/api/inventory/variants/${id}/restock`)
        .set("Authorization", admin())
        .send({ quantity: "1", locationId: wh.id });
      expect(restock.status).to.equal(400);

      const restored = await request(app).post(`/api/locations/${wh.id}/restore`).set("Authorization", admin());
      expect(restored.body.message.status).to.equal("ACTIVE");
    });

    it("moves the default to another store, never to a warehouse", async () => {
      const wh = (await create({ name: "Warehouse", type: "WAREHOUSE" })).body.message;
      const annex = (await create({ name: "Annex" })).body.message;
      const makeDefault = (id: string) => request(app).post(`/api/locations/${id}/default`).set("Authorization", admin());

      expect((await makeDefault(wh.id)).status).to.equal(400);
      expect((await makeDefault(annex.id)).body.message.isDefault).to.equal(true);
      expect(await prisma.stockLocation.count({ where: { isDefault: true } })).to.equal(1);

      const toWarehouse = await request(app)
        .patch(`/api/locations/${annex.id}`)
        .set("Authorization", admin())
        .send({ type: "WAREHOUSE" });
      expect(toWarehouse.status).to.equal(400);
    });

    it("assigns employees only to active locations", async () => {
      const annex = (await create({ name: "Annex" })).body.message;
      const assign = (locationIds: string[]) =>
        request(app).patch("/api/admin/employees/emp-1").set("Authorization", admin()).send({ locationIds });

      const res = await assign([annex.id]);
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(res.body.message.locations).to.deep.equal([{ id: annex.id, name: "Annex" }]);
      expect((await assign(["missing"])).status).to.equal(400);

      await prisma.stockLocation.update({ where: { id: annex.id }, data: { status: "ARCHIVED" } });
      expect((await assign([annex.id])).body.message).to.equal("Annex is archived.");
      expect((await assign([])).body.message.locations).to.deep.equal([]);
    });
  });
});
