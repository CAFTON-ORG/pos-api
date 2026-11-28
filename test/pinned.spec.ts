import { expect } from "chai";
import request from "supertest";
import { describe, it, before, after } from "mocha";
import app from "../src/app";
import RedisUtil from "../src/utils/redis.util";
import JwtUtil from "../src/utils/jwt.util";
import { hasTestDatabase, resetDatabase, TEST_TENANT } from "./db";

describe("Pinned products (Register quick keys)", () => {
  const originalUseConnection = RedisUtil.useConnection;
  const admin = `Bearer ${JwtUtil.signAccessToken({ ...TEST_TENANT, userId: "admin-1", role: "ADMIN", permissions: [] })}`;
  const cashier = `Bearer ${JwtUtil.signAccessToken({ ...TEST_TENANT, userId: "emp-1", role: "EMPLOYEE", permissions: [] })}`;
  const pin = (productIds: unknown, token = admin) =>
    request(app).put("/api/products/pinned").set("Authorization", token).send({ productIds });
  const pinned = (token = admin) => request(app).get("/api/products/pinned").set("Authorization", token);
  const names = (res: request.Response) => res.body.message.map((p: any) => p.name);

  before(() => {
    RedisUtil.useConnection = (() => ({ get: async () => null })) as any;
  });

  after(() => {
    RedisUtil.useConnection = originalUseConnection;
  });

  it("lets only admins set them", async () => {
    expect((await pin([], cashier)).status).to.equal(403);
  });

  it("rejects duplicates and more than 24", async () => {
    expect((await pin(["a", "a"])).status).to.equal(400);
    expect((await pin(Array.from({ length: 25 }, (_, i) => `p${i}`))).status).to.equal(400);
    expect((await pin("a")).status).to.equal(400);
  });

  describe("with a database", function () {
    const ids: Record<string, string> = {};

    before(async function () {
      if (!hasTestDatabase()) return this.skip();
      this.timeout(20000);
      await resetDatabase([
        { id: "admin-1", role: "ADMIN" },
        { id: "emp-1", role: "EMPLOYEE" },
      ]);

      for (const name of ["Apples", "Bread", "Coffee"]) {
        const res = await request(app)
          .post("/api/products")
          .set("Authorization", admin)
          .send({ name, variants: [{ name: "Regular", unitId: "unit-pc", price: 1000, trackStock: false }] });
        expect(res.status, JSON.stringify(res.body)).to.equal(201);
        ids[name] = res.body.message.id;
      }
    });

    it("keeps the order they were set in, and anyone signed in can read them", async () => {
      const res = await pin([ids.Coffee, ids.Apples]);
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(names(res)).to.deep.equal(["Coffee", "Apples"]);
      expect(names(await pinned(cashier))).to.deep.equal(["Coffee", "Apples"]);

      const coffee = await request(app).get(`/api/products/${ids.Coffee}`).set("Authorization", admin);
      expect(coffee.body.message.pinnedOrder).to.equal(0);
    });

    it("replaces the whole list on each save", async () => {
      await pin([ids.Bread]);
      expect(names(await pinned())).to.deep.equal(["Bread"]);
      const apples = await request(app).get(`/api/products/${ids.Apples}`).set("Authorization", admin);
      expect(apples.body.message.pinnedOrder).to.equal(null);
    });

    it("rejects unknown and archived products, changing nothing", async () => {
      expect((await pin([ids.Apples, "nope"])).status).to.equal(400);
      await request(app).post(`/api/products/${ids.Coffee}/archive`).set("Authorization", admin);
      expect((await pin([ids.Coffee])).status).to.equal(400);
      expect(names(await pinned())).to.deep.equal(["Bread"]);
    });

    it("unpins a product when it's archived", async () => {
      await pin([ids.Apples, ids.Bread]);
      await request(app).post(`/api/products/${ids.Bread}/archive`).set("Authorization", admin);
      expect(names(await pinned())).to.deep.equal(["Apples"]);

      await request(app).post(`/api/products/${ids.Bread}/restore`).set("Authorization", admin);
      expect(names(await pinned()), "restoring doesn't pin it again").to.deep.equal(["Apples"]);
    });
  });
});
