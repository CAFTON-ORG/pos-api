import { expect } from "chai";
import request from "supertest";
import { describe, it, before, after } from "mocha";
import app from "../src/app";
import prisma from "../src/utils/prisma";
import RedisUtil from "../src/utils/redis.util";
import JwtUtil from "../src/utils/jwt.util";
import { hasTestDatabase } from "./db";

describe("Settings", () => {
  const originalUseConnection = RedisUtil.useConnection;

  before(() => {
    RedisUtil.useConnection = (() => ({ get: async () => null })) as any;
  });

  after(() => {
    RedisUtil.useConnection = originalUseConnection;
  });

  const admin = `Bearer ${JwtUtil.signAccessToken({ userId: "admin-1", role: "ADMIN", permissions: [] })}`;
  const employee = `Bearer ${JwtUtil.signAccessToken({ userId: "emp-1", role: "EMPLOYEE", permissions: [] })}`;
  const saveStore = (body: object, token = admin) =>
    request(app).patch("/api/settings/store").set("Authorization", token).send(body);

  it("lets only admins change the store's details", async () => {
    expect((await saveStore({ name: "Cafton" }, employee)).status).to.equal(403);
    expect((await request(app).get("/api/settings")).status).to.equal(401);
  });

  it("needs a store name", async () => {
    expect((await saveStore({ name: " " })).status).to.equal(400);
  });

  describe("with a database", function () {
    before(async function () {
      if (!hasTestDatabase()) return this.skip();
      await prisma.storeProfile.deleteMany();
    });

    it("falls back to defaults before the store is set up", async () => {
      const res = await request(app).get("/api/settings").set("Authorization", employee);
      expect(res.body.message).to.deep.equal({
        allowNegativeStock: false,
        vatRegistered: false,
        store: { name: "My Store", address: null, tin: null, phone: null, receiptFooter: null },
      });
    });

    it("saves the store's details for every receipt, blank fields as none", async () => {
      const saved = await saveStore({
        name: " Cafton Café ",
        address: "123 Rizal St., Manila",
        tin: "123-456-789-00000",
        phone: "",
        receiptFooter: "Thank you! Come again.",
      });
      expect(saved.status).to.equal(200);

      const res = await request(app).get("/api/settings").set("Authorization", employee);
      expect(res.body.message.store).to.deep.equal({
        name: "Cafton Café",
        address: "123 Rizal St., Manila",
        tin: "123-456-789-00000",
        phone: null,
        receiptFooter: "Thank you! Come again.",
      });
    });
  });
});
