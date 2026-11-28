import { expect } from "chai";
import request from "supertest";
import { describe, it, before, after } from "mocha";
import app from "../src/app";
import prisma from "../src/utils/prisma";
import RedisUtil from "../src/utils/redis.util";
import JwtUtil from "../src/utils/jwt.util";
import StorageUtil from "../src/utils/storage.util";
import { hasTestDatabase, resetDatabase, TEST_TENANT } from "./db";

describe("Settings", () => {
  const originalUseConnection = RedisUtil.useConnection;

  before(() => {
    RedisUtil.useConnection = (() => ({ get: async () => null })) as any;
  });

  after(() => {
    RedisUtil.useConnection = originalUseConnection;
  });

  const admin = `Bearer ${JwtUtil.signAccessToken({ ...TEST_TENANT, userId: "admin-1", role: "ADMIN", permissions: [] })}`;
  const employee = `Bearer ${JwtUtil.signAccessToken({ ...TEST_TENANT, userId: "emp-1", role: "EMPLOYEE", permissions: [] })}`;
  const saveStore = (body: object, token = admin) =>
    request(app).patch("/api/settings/store").set("Authorization", token).send(body);
  const saveSetup = (body: object, token = admin) =>
    request(app).patch("/api/settings/setup").set("Authorization", token).send(body);
  const settings = async () => (await request(app).get("/api/settings").set("Authorization", employee)).body.message;

  it("lets only admins change the store's details and setup", async () => {
    expect((await saveStore({ name: "Cafton" }, employee)).status).to.equal(403);
    expect((await saveSetup({ vatRegistered: true }, employee)).status).to.equal(403);
    expect((await request(app).get("/api/settings")).status).to.equal(401);
  });

  it("needs a store name, and a setup change to make", async () => {
    expect((await saveStore({ name: " " })).status).to.equal(400);
    const empty = await saveSetup({});
    expect(empty.status).to.equal(400);
    expect(empty.body.message).to.equal("Say which setting to change.");
  });

  describe("with a database", function () {
    before(async function () {
      if (!hasTestDatabase()) return this.skip();
      this.timeout(20000);
      // Saves record who made them, so the users have to exist. (Also empties the store profile.)
      await resetDatabase([
        { id: "admin-1", role: "ADMIN" },
        { id: "emp-1", role: "EMPLOYEE" },
      ]);
    });

    it("falls back to defaults before the store is set up: both setup switches off", async () => {
      expect(await settings()).to.deep.equal({
        allowNegativeStock: false,
        vatRegistered: false,
        setupUpdatedAt: null,
        setupUpdatedBy: null,
        store: {
          name: "My Store",
          address: null,
          tin: null,
          phone: null,
          receiptHeader: null,
          receiptFooter: null,
          logoFileId: null,
          logoUrl: null,
          invoiceTitle: null,
          machineId: null,
          serialNo: null,
          ptuNo: null,
          ptuDateIssued: null,
          providerDetails: null,
          invoiceNotice: null,
          showZeroRated: true,
          updatedAt: null,
          updatedBy: null,
        },
        preferences: {
          defaultPaymentTermsDays: null,
          defaultReceivingLocationId: null,
          defaultReceivingLocation: null,
          allowOverReceive: false,
          defaultLowStockThreshold: null,
          slowMoverDays: 30,
          defaultReturnDisposition: "RESTOCK",
          updatedAt: null,
          updatedBy: null,
        },
      });
    });

    it("needs a name the first time the details are saved", async () => {
      const res = await saveStore({ address: "Quiapo" });
      expect(res.status).to.equal(400);
      expect(res.body.message).to.equal("The store needs a name.");
    });

    it("saves the store's details for every receipt, blank fields as none, and who saved them", async () => {
      const saved = await saveStore({
        name: " Cafton Café ",
        address: "123 Rizal St., Manila",
        tin: "123-456-789-00000",
        phone: "",
        receiptHeader: "Branch: Quiapo\nOpen 7am–9pm",
        receiptFooter: "Thank you! Come again.",
      });
      expect(saved.status, JSON.stringify(saved.body)).to.equal(200);

      const { store } = await settings();
      expect(store).to.include({
        name: "Cafton Café",
        address: "123 Rizal St., Manila",
        tin: "123-456-789-00000",
        phone: null,
        receiptHeader: "Branch: Quiapo\nOpen 7am–9pm",
        receiptFooter: "Thank you! Come again.",
        logoFileId: null,
        logoUrl: null,
        invoiceTitle: null,
        showZeroRated: true,
      });
      expect(store.updatedBy).to.deep.equal({ id: "admin-1", name: "admin-1" });
      expect(new Date(store.updatedAt).getTime()).to.be.closeTo(Date.now(), 60_000);
    });

    it("saves one section without touching the rest", async () => {
      const res = await saveStore({ receiptFooter: "Salamat po!" });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(res.body.message).to.include({
        name: "Cafton Café",
        address: "123 Rizal St., Manila",
        receiptFooter: "Salamat po!",
      });
    });

    it("saves the BIR registration details as typed, and keeps them when a save leaves them out", async () => {
      const bir = {
        invoiceTitle: "SALES INVOICE",
        machineId: "MIN 123456789",
        serialNo: "SN-0001",
        ptuNo: "FP012024-123-0123456-00000",
        ptuDateIssued: "01/15/2024",
        providerDetails: "Cafton POS\nAccreditation No. 123\nTIN 000-000-000-000",
        invoiceNotice: "",
        showZeroRated: false,
      };
      const saved = await saveStore({ name: "Cafton Café", ...bir });
      expect(saved.status, JSON.stringify(saved.body)).to.equal(200);
      expect(saved.body.message).to.include({ ...bir, invoiceNotice: null });

      // A client that doesn't send them (an older page, say) doesn't wipe them.
      const again = await saveStore({ name: "Cafton Café", address: "Quiapo" });
      expect(again.body.message).to.include({ ...bir, invoiceNotice: null, address: "Quiapo" });

      // Blank clears one.
      expect((await saveStore({ ptuNo: "" })).body.message.ptuNo).to.equal(null);
    });

    it("refuses a save made from an outdated copy, and changes nothing", async () => {
      const { store } = await settings();
      const first = await saveStore({ phone: "0917 123 4567", expectedUpdatedAt: store.updatedAt });
      expect(first.status, JSON.stringify(first.body)).to.equal(200);

      // A second admin still holding the copy from before that save.
      const stale = await saveStore({ phone: "0918 000 0000", expectedUpdatedAt: store.updatedAt });
      expect(stale.status).to.equal(409);
      expect(stale.body.message).to.equal("Someone else changed the store's details. Reload to see their changes.");
      expect((await settings()).store.phone).to.equal("0917 123 4567");
    });

    it("lets an admin change the store setup, says who did, and doesn't count it as a details change", async () => {
      const before = await settings();
      const res = await saveSetup({ vatRegistered: true });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(res.body.message).to.include({ vatRegistered: true, allowNegativeStock: false });
      expect(res.body.message.setupUpdatedBy).to.deep.equal({ id: "admin-1", name: "admin-1" });

      const after = await settings();
      expect(after).to.include({ vatRegistered: true, allowNegativeStock: false });
      // Someone editing the details meanwhile isn't told their copy is out of date.
      expect(after.store.updatedAt).to.equal(before.store.updatedAt);
      expect((await saveStore({ phone: null, expectedUpdatedAt: before.store.updatedAt })).status).to.equal(200);

      await saveSetup({ vatRegistered: false });
    });

    it("can set up the store before its details are saved", async () => {
      await prisma.storeProfile.deleteMany();
      const res = await saveSetup({ allowNegativeStock: true });
      expect(res.status).to.equal(200);
      expect(await settings()).to.include({ allowNegativeStock: true, vatRegistered: false });
      await saveSetup({ allowNegativeStock: false });
    });

    it("saves purchasing and inventory preferences, refusing a stale copy or a location that can't receive", async () => {
      const savePrefs = (body: object, token = admin) =>
        request(app).patch("/api/settings/preferences").set("Authorization", token).send(body);
      expect((await savePrefs({ slowMoverDays: 60 }, employee)).status).to.equal(403);
      expect((await savePrefs({})).status).to.equal(400);
      expect((await savePrefs({ slowMoverDays: 0 })).status).to.equal(400);
      expect((await savePrefs({ defaultLowStockThreshold: "-1" })).status).to.equal(400);
      expect((await savePrefs({ defaultReceivingLocationId: "nowhere" })).status).to.equal(404);

      const all = await settings();
      const before = all.preferences;
      const saved = await savePrefs({
        defaultPaymentTermsDays: 15,
        allowOverReceive: true,
        defaultLowStockThreshold: "2.5",
        slowMoverDays: 60,
        defaultReturnDisposition: "ASK",
        expectedUpdatedAt: before.updatedAt,
      });
      expect(saved.status, JSON.stringify(saved.body)).to.equal(200);
      expect(saved.body.message).to.include({
        defaultPaymentTermsDays: 15,
        allowOverReceive: true,
        defaultLowStockThreshold: "2.5",
        slowMoverDays: 60,
        defaultReturnDisposition: "ASK",
      });
      expect(saved.body.message.updatedBy).to.deep.equal({ id: "admin-1", name: "admin-1" });

      // Someone saving from the copy before that is told it's out of date.
      const stale = await savePrefs({ slowMoverDays: 90, expectedUpdatedAt: before.updatedAt });
      expect(stale.status).to.equal(409);
      expect(stale.body.message).to.equal("Someone else changed these preferences. Reload to see their changes.");

      // The store's setup and details have their own saves: a preferences save doesn't touch them.
      const now = await settings();
      expect(now.preferences.slowMoverDays).to.equal(60);
      expect(now.setupUpdatedAt).to.equal(all.setupUpdatedAt);
      expect(now.store.updatedAt).to.equal(all.store.updatedAt);

      const warehouse = await prisma.stockLocation.create({ data: { name: "Archived WH", status: "ARCHIVED" } });
      const archived = await savePrefs({ defaultReceivingLocationId: warehouse.id });
      expect(archived.status).to.equal(400);
      expect(archived.body.message).to.equal("Archived WH is archived. Restore it first.");
      await prisma.stockLocation.delete({ where: { id: warehouse.id } });

      const reset = await savePrefs({
        defaultPaymentTermsDays: null,
        allowOverReceive: false,
        defaultLowStockThreshold: null,
        slowMoverDays: 30,
        defaultReturnDisposition: "RESTOCK",
      });
      expect(reset.status).to.equal(200);
      expect(reset.body.message.defaultLowStockThreshold).to.equal(null);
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
