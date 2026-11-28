import { expect } from "chai";
import request from "supertest";
import { describe, it, before, beforeEach, after } from "mocha";
import app from "../src/app";
import prisma from "../src/utils/prisma";
import RedisUtil from "../src/utils/redis.util";
import JwtUtil from "../src/utils/jwt.util";
import { hasTestDatabase, resetCatalog, resetDatabase, TEST_TENANT } from "./db";
import type { Permission, Role } from "../src/generated/prisma/client";

describe("Notifications", () => {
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
  const otherAdmin = () => bearer("admin-2", "ADMIN");
  const stocker = () => bearer("emp-1", "EMPLOYEE", ["INVENTORY_VIEW", "INVENTORY_ADJUST"]);
  const cashier = () => bearer("emp-2", "EMPLOYEE");

  const feed = async (token: string, query = "") =>
    (await request(app).get(`/api/notifications${query}`).set("Authorization", token)).body.message;

  it("needs a session and a known category", async () => {
    expect((await request(app).get("/api/notifications")).status).to.equal(401);
    const res = await request(app).get("/api/notifications?category=WEATHER").set("Authorization", admin());
    expect(res.status).to.equal(400);
  });

  describe("with a database", function () {
    before(async function () {
      if (!hasTestDatabase()) return this.skip();
      await resetDatabase([
        { id: "admin-1", role: "ADMIN" },
        { id: "admin-2", role: "ADMIN" },
        { id: "emp-1", role: "EMPLOYEE" },
        { id: "emp-2", role: "EMPLOYEE" },
      ]);
    });

    beforeEach(resetCatalog);

    async function item(stock: string, lowStockThreshold: string | null) {
      const res = await request(app)
        .post("/api/products")
        .set("Authorization", admin())
        .send({
          name: "Milk",
          variants: [
            { name: "Regular", unitId: "unit-pc", price: 5000, trackStock: true, initialStock: stock, lowStockThreshold },
          ],
        });
      expect(res.status, JSON.stringify(res.body)).to.equal(201);
      return res.body.message.variants[0].id as string;
    }
    const waste = (variantId: string, quantity: string, token = stocker()) =>
      request(app)
        .post(`/api/inventory/variants/${variantId}/adjust`)
        .set("Authorization", token)
        .send({ type: "WASTE", quantity, reason: "Spoiled" });

    it("alerts once when stock reaches the low-stock line, and once when it runs out", async () => {
      const id = await item("10", "5");
      await waste(id, "4"); // 6: still above the line
      expect(await prisma.notification.count()).to.equal(0);
      await waste(id, "1"); // 5: reaches it
      await waste(id, "1"); // 4: already low, no repeat
      await waste(id, "4"); // 0: out

      const types = (await prisma.notification.findMany({ orderBy: { createdAt: "asc" } })).map((n) => n.type);
      expect(types).to.deep.equal(["LOW_STOCK", "OUT_OF_STOCK"]);

      const seen = await feed(otherAdmin());
      expect(seen.items.map((n: any) => n.title)).to.deep.equal(["Milk is out of stock", "Milk is running low"]);
      expect(seen.items[1].body).to.equal("5 pc left at Main store.");
      expect(seen.items[0].entity).to.deep.equal({ type: "VARIANT", id });
      expect(seen.unreadCount).to.equal(2);
    });

    it("shows stock alerts to people who see stock, and never to whoever caused them", async () => {
      const id = await item("3", null);
      await waste(id, "3", admin()); // out, caused by admin-1

      expect((await feed(admin())).total).to.equal(0);
      expect((await feed(otherAdmin())).total).to.equal(1);
      expect((await feed(stocker())).total).to.equal(1);
      expect((await feed(cashier())).total).to.equal(0);
    });

    it("tells the other admins about voids and refunds, not employees", async () => {
      const id = await item("5", null);
      const sale = await request(app)
        .post("/api/sales")
        .set("Authorization", cashier())
        .send({ items: [{ variantId: id, quantity: "1" }], payments: [{ method: "CASH", amount: 5000 }] });
      await request(app).post(`/api/sales/${sale.body.message.id}/void`).set("Authorization", admin()).send({ reason: "Wrong item" });

      const seen = await feed(otherAdmin(), "?category=SALES");
      expect(seen.items).to.have.length(1);
      expect(seen.items[0]).to.include({ type: "SALE_VOIDED", body: "Wrong item" });
      expect(seen.items[0].title).to.match(/^Receipt #\d+ voided \(₱50\.00\)$/);
      expect((await feed(admin(), "?category=SALES")).total).to.equal(0);
      expect((await feed(stocker(), "?category=SALES")).total).to.equal(0);
    });

    it("tells the other admins when the store setup changes, and only when something did", async () => {
      const setup = (body: object) =>
        request(app).patch("/api/settings/setup").set("Authorization", admin()).send(body);
      await setup({ allowNegativeStock: true });
      await setup({ allowNegativeStock: true });
      await setup({ allowNegativeStock: false });

      const seen = await feed(otherAdmin(), "?category=SYSTEM");
      expect(seen.items.map((n: any) => n.body)).to.deep.equal([
        "Stock can no longer go below zero without an admin.",
        "Stock may now go below zero.",
      ]);
    });

    it("keeps read state per person", async () => {
      const id = await item("4", null);
      await waste(id, "4", admin());
      const [first] = (await feed(otherAdmin())).items;
      expect(first.read).to.equal(false);

      const read = await request(app).post(`/api/notifications/${first.id}/read`).set("Authorization", otherAdmin());
      expect(read.body.message.unreadCount).to.equal(0);
      expect((await feed(otherAdmin())).items[0].read).to.equal(true);
      expect((await feed(otherAdmin(), "?unread=true")).total).to.equal(0);
      // Someone else's copy is still unread.
      expect((await feed(stocker())).unreadCount).to.equal(1);

      const all = await request(app).post("/api/notifications/read-all").set("Authorization", stocker());
      expect(all.body.message).to.deep.equal({ marked: 1, unreadCount: 0 });

      // Can't mark what you can't see.
      const hidden = await request(app).post(`/api/notifications/${first.id}/read`).set("Authorization", cashier());
      expect(hidden.status).to.equal(404);
    });
  });
});
