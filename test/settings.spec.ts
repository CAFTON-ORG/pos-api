import { expect } from "chai";
import request from "supertest";
import { describe, it, before, after } from "mocha";
import app from "../src/app";
import prisma from "../src/utils/prisma";
import RedisUtil from "../src/utils/redis.util";
import JwtUtil from "../src/utils/jwt.util";
import StorageUtil from "../src/utils/storage.util";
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
        store: {
          name: "My Store",
          address: null,
          tin: null,
          phone: null,
          receiptHeader: null,
          receiptFooter: null,
          logoFileId: null,
          logoUrl: null,
        },
      });
    });

    it("saves the store's details for every receipt, blank fields as none", async () => {
      const saved = await saveStore({
        name: " Cafton Café ",
        address: "123 Rizal St., Manila",
        tin: "123-456-789-00000",
        phone: "",
        receiptHeader: "Branch: Quiapo\nOpen 7am–9pm",
        receiptFooter: "Thank you! Come again.",
      });
      expect(saved.status).to.equal(200);

      const res = await request(app).get("/api/settings").set("Authorization", employee);
      expect(res.body.message.store).to.deep.equal({
        name: "Cafton Café",
        address: "123 Rizal St., Manila",
        tin: "123-456-789-00000",
        phone: null,
        receiptHeader: "Branch: Quiapo\nOpen 7am–9pm",
        receiptFooter: "Thank you! Come again.",
        logoFileId: null,
        logoUrl: null,
      });
    });

    it("refuses a logo while image storage isn't set up", async () => {
      // Whatever .env says: the logo's own upload and replacement are covered in upload.spec.ts.
      const isConfigured = StorageUtil.isConfigured;
      StorageUtil.isConfigured = () => false;
      try {
        const res = await saveStore({ name: "Cafton Café", logoFileId: "some-file" });
        expect(res.status).to.equal(400);
        expect(res.body.message).to.equal("Photo storage isn't set up yet.");
      } finally {
        StorageUtil.isConfigured = isConfigured;
      }
    });
  });
});
