import { expect } from "chai";
import request from "supertest";
import { describe, it, before, after } from "mocha";
import app from "../src/app";
import RedisUtil from "../src/utils/redis.util";
import JwtUtil from "../src/utils/jwt.util";
import { createMember, hasTestDatabase, resetDatabase, TEST_BUSINESS_ID, TEST_TENANT } from "./db";
import prisma from "../src/utils/prisma";

describe("Sorting", () => {
  const originalUseConnection = RedisUtil.useConnection;
  const admin = `Bearer ${JwtUtil.signAccessToken({ ...TEST_TENANT, userId: "admin-1", role: "ADMIN", permissions: [] })}`;
  const stocker = `Bearer ${JwtUtil.signAccessToken({ ...TEST_TENANT, userId: "emp-1", role: "EMPLOYEE", permissions: ["INVENTORY_VIEW"] })}`;
  const get = (path: string, token = admin) => request(app).get(path).set("Authorization", token);
  const names = (res: request.Response) => res.body.message.items.map((r: any) => r.product?.name ?? r.name);

  before(() => {
    RedisUtil.useConnection = (() => ({ get: async () => null })) as any;
  });

  after(() => {
    RedisUtil.useConnection = originalUseConnection;
  });

  it("rejects an unknown sort", async () => {
    expect((await get("/api/products?sort=color")).status).to.equal(400);
    expect((await get("/api/inventory?dir=sideways")).status).to.equal(400);
  });

  describe("with a database", function () {
    before(async function () {
      if (!hasTestDatabase()) return this.skip();
      this.timeout(20000);
      await resetDatabase([
        { id: "admin-1", role: "ADMIN" },
        { id: "emp-1", role: "EMPLOYEE" },
      ]);

      const variant = (price: number, stock: string, cost: number, name = "Regular") => ({
        name,
        unitId: "unit-pc",
        price,
        cost,
        trackStock: true,
        initialStock: stock,
        lowStockThreshold: "3",
      });
      const create = async (name: string, variants: object[]) => {
        const res = await request(app).post("/api/products").set("Authorization", admin).send({ name, variants });
        expect(res.status, JSON.stringify(res.body)).to.equal(201);
        return res.body.message;
      };

      // Cheapest *active* price decides: Bread's ₱5 variant gets archived below.
      await create("Apples", [variant(3000, "10", 2000)]);
      const bread = await create("Bread", [variant(500, "0", 300, "Mini"), variant(4500, "2", 3000, "Loaf")]);
      await create("Coffee", [variant(1500, "40", 900)]);
      await create("Dates", [variant(9000, "1", 8000)]);

      // Archive Bread's Mini (₱5): its lowest active price becomes ₱45. Also makes Bread the last updated.
      const loaf = bread.variants.find((v: any) => v.name === "Loaf");
      await request(app)
        .put(`/api/products/${bread.id}`)
        .set("Authorization", admin)
        .send({ name: "Bread", variants: [{ ...variant(4500, "2", 3000, "Loaf"), id: loaf.id }] });
    });

    it("sorts products by their lowest active price, both ways", async () => {
      expect(names(await get("/api/products?sort=price"))).to.deep.equal(["Coffee", "Apples", "Bread", "Dates"]);
      expect(names(await get("/api/products?sort=price&dir=desc"))).to.deep.equal(["Dates", "Bread", "Apples", "Coffee"]);
    });

    it("keeps a sort consistent across pages", async () => {
      const pages = [];
      for (const page of [1, 2]) pages.push(...names(await get(`/api/products?sort=price&pageSize=2&page=${page}`)));
      expect(pages).to.deep.equal(["Coffee", "Apples", "Bread", "Dates"]);
      const total = (await get("/api/products?sort=price&pageSize=2")).body.message.total;
      expect(total).to.equal(4);
    });

    it("sorts products by name and by last update", async () => {
      expect(names(await get("/api/products?sort=name&dir=desc"))).to.deep.equal(["Dates", "Coffee", "Bread", "Apples"]);
      expect(names(await get("/api/products?sort=updated&dir=desc"))[0]).to.equal("Bread");
    });

    it("sorts inventory by what's on hand and by stock value", async () => {
      const byQuantity = (await get("/api/inventory?sort=quantity&dir=desc")).body.message.items.map(
        (r: any) => r.quantity,
      );
      expect(byQuantity).to.deep.equal(["40", "10", "2", "1"]);

      // Value = on hand × cost: Coffee 360.00, Apples 200.00, Dates 80.00, Bread 60.00
      expect(names(await get("/api/inventory?sort=value&dir=desc"))).to.deep.equal(["Coffee", "Apples", "Dates", "Bread"]);
    });

    it("doesn't let someone without COST_VIEW sort by stock value", async () => {
      const urgency = names(await get("/api/inventory", stocker));
      expect(names(await get("/api/inventory?sort=value&dir=desc", stocker))).to.deep.equal(urgency);
      // Default: out of stock, then low (Dates 1, Bread 2), then the rest.
      expect(urgency).to.deep.equal(["Bread", "Dates", "Apples", "Coffee"]);
    });

    describe("employees", () => {
      before(async () => {
        await prisma.user.update({ where: { id: "admin-1" }, data: { name: "Zed", lastLoginAt: new Date(Date.now() - 60_000) } });
        await prisma.user.update({ where: { id: "emp-1" }, data: { name: "Ana", lastLoginAt: new Date() } });
        await createMember(TEST_BUSINESS_ID, { id: "emp-2", role: "EMPLOYEE", status: "INVITED" });
        await prisma.user.update({ where: { id: "emp-2" }, data: { name: "Mia" } });
      });

      it("sorts by name (A→Z by default) and by last sign-in, never-signed-in last both ways", async () => {
        expect(names(await get("/api/admin/employees?sort=name"))).to.deep.equal(["Ana", "Mia", "Zed"]);
        expect(names(await get("/api/admin/employees?sort=lastLogin"))).to.deep.equal(["Ana", "Zed", "Mia"]);
        expect(names(await get("/api/admin/employees?sort=lastLogin&dir=asc"))).to.deep.equal(["Zed", "Ana", "Mia"]);
      });

      it("counts each status for the same search and role as the list", async () => {
        expect((await get("/api/admin/employees/counts")).body.message).to.deep.equal({
          INVITED: 1,
          ACTIVE: 2,
          DISABLED: 0,
          REMOVED: 0,
        });
        expect((await get("/api/admin/employees/counts?role=EMPLOYEE&search=mi")).body.message).to.deep.equal({
          INVITED: 1,
          ACTIVE: 0,
          DISABLED: 0,
          REMOVED: 0,
        });
      });

      it("reads one employee, or 404s", async () => {
        expect((await get("/api/admin/employees/emp-2")).body.message.name).to.equal("Mia");
        expect((await get("/api/admin/employees/nobody")).status).to.equal(404);
      });
    });
  });
});
