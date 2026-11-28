import { expect } from "chai";
import request from "supertest";
import { describe, it, before, beforeEach, after } from "mocha";
import app from "../src/app";
import RedisUtil from "../src/utils/redis.util";
import JwtUtil from "../src/utils/jwt.util";
import { hasTestDatabase, resetCatalog, resetDatabase, TEST_TENANT } from "./db";
import type { Permission, Role } from "../src/generated/prisma/client";

describe("Suppliers", () => {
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
  const viewer = () => bearer("EMPLOYEE", ["PURCHASING_VIEW"]);
  const buyer = () => bearer("EMPLOYEE", ["PURCHASING_VIEW", "PURCHASING_MANAGE"]);

  describe("access and validation", () => {
    it("needs PURCHASING_VIEW to see suppliers and PURCHASING_MANAGE to change them", async () => {
      const none = bearer("EMPLOYEE");
      const checks = [
        request(app).get("/api/suppliers").set("Authorization", none),
        request(app).get("/api/suppliers/x").set("Authorization", none),
        request(app).post("/api/suppliers").set("Authorization", viewer()).send({ name: "ABC" }),
        request(app).patch("/api/suppliers/x").set("Authorization", viewer()).send({ name: "ABC" }),
        request(app).post("/api/suppliers/x/archive").set("Authorization", viewer()),
      ];
      for (const res of await Promise.all(checks)) expect(res.status).to.equal(403);
    });

    it("validates the fields", async () => {
      const send = (body: object) => request(app).post("/api/suppliers").set("Authorization", admin()).send(body);
      expect((await send({})).status).to.equal(400);
      expect((await send({ name: "ABC", email: "not-an-email" })).status).to.equal(400);
      expect((await send({ name: "ABC", paymentTermsDays: -1 })).status).to.equal(400);
      expect((await send({ name: "ABC", code: "A B" })).status).to.equal(400);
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

    const create = (body: object, token = buyer()) =>
      request(app).post("/api/suppliers").set("Authorization", token).send(body);

    it("creates a supplier, tidying what was typed", async () => {
      const res = await create({
        name: " ABC Trading ",
        code: "abc",
        email: " Orders@ABC.ph ",
        contactName: "",
        paymentTermsDays: 30,
      });
      expect(res.status, JSON.stringify(res.body)).to.equal(201);
      expect(res.body.message).to.include({
        name: "ABC Trading",
        code: "ABC",
        email: "orders@abc.ph",
        contactName: null,
        paymentTermsDays: 30,
        status: "ACTIVE",
      });
    });

    it("refuses a second supplier with the same name or code", async () => {
      await create({ name: "ABC Trading", code: "ABC" });
      expect((await create({ name: "abc trading" })).status).to.equal(409);
      expect((await create({ name: "Other", code: "abc" })).status).to.equal(409);
    });

    it("searches, archives and restores", async () => {
      const abc = (await create({ name: "ABC Trading", contactName: "Rosa" })).body.message;
      await create({ name: "Zeta Foods" });

      const search = await request(app).get("/api/suppliers?search=rosa").set("Authorization", viewer());
      expect(search.body.message.items.map((s: any) => s.name)).to.deep.equal(["ABC Trading"]);

      const archived = await request(app).post(`/api/suppliers/${abc.id}/archive`).set("Authorization", buyer());
      expect(archived.body.message.status).to.equal("ARCHIVED");
      const active = await request(app).get("/api/suppliers").set("Authorization", viewer());
      expect(active.body.message.items.map((s: any) => s.name)).to.deep.equal(["Zeta Foods"]);
      const archivedList = await request(app).get("/api/suppliers?status=ARCHIVED").set("Authorization", viewer());
      expect(archivedList.body.message.total).to.equal(1);

      const restored = await request(app).post(`/api/suppliers/${abc.id}/restore`).set("Authorization", buyer());
      expect(restored.body.message.status).to.equal("ACTIVE");
    });

    it("updates only what's sent", async () => {
      const abc = (await create({ name: "ABC Trading", phone: "0917" })).body.message;
      const res = await request(app)
        .patch(`/api/suppliers/${abc.id}`)
        .set("Authorization", buyer())
        .send({ paymentTermsDays: 15 });
      expect(res.body.message).to.include({ name: "ABC Trading", phone: "0917", paymentTermsDays: 15 });
      expect((await request(app).patch("/api/suppliers/missing").set("Authorization", buyer()).send({ name: "X" })).status).to.equal(404);
    });
  });
});
