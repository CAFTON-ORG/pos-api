import { expect } from "chai";
import request from "supertest";
import { describe, it, before, beforeEach, after, afterEach } from "mocha";
import app from "../src/app";
import prisma from "../src/utils/prisma";
import RedisUtil from "../src/utils/redis.util";
import StorageUtil from "../src/utils/storage.util";
import JwtUtil from "../src/utils/jwt.util";
import { deleteOrphanedImages } from "../src/jobs/image-cleanup.job";
import { hasTestDatabase, resetCatalog, resetDatabase, TEST_TENANT } from "./db";

// R2 is replaced by an in-memory bucket, so nothing here needs credentials or
// a network. (That the presigned URL signs content-type and content-length is
// a property of the AWS SDK call in StorageUtil.presignPut.)
describe("Product images", () => {
  const methods = ["isConfigured", "publicUrl", "presignPut", "exists", "delete"] as const;
  const originals = Object.fromEntries(methods.map((m) => [m, (StorageUtil as any)[m]]));
  const originalUseConnection = RedisUtil.useConnection;

  let bucket: Set<string>;
  let deleted: string[];
  let configured: boolean;

  before(() => {
    RedisUtil.useConnection = (() => ({ get: async () => null })) as any;
  });

  after(() => {
    RedisUtil.useConnection = originalUseConnection;
  });

  beforeEach(() => {
    bucket = new Set();
    deleted = [];
    configured = true;
    Object.assign(StorageUtil, {
      isConfigured: () => configured,
      publicUrl: (key: string) => `https://img.test/${key}`,
      presignPut: async (key: string, contentType: string, size: number) =>
        `https://bucket.test/${key}?type=${encodeURIComponent(contentType)}&size=${size}`,
      exists: async (key: string) => bucket.has(key),
      delete: async (key: string) => {
        deleted.push(key);
        bucket.delete(key);
      },
    });
  });

  afterEach(() => {
    Object.assign(StorageUtil, originals);
  });

  const admin = `Bearer ${JwtUtil.signAccessToken({ ...TEST_TENANT, userId: "admin-1", role: "ADMIN", permissions: [] })}`;
  const presign = (body: object, token = admin) =>
    request(app).post("/api/uploads/product-image").set("Authorization", token).send(body);

  describe("presigned upload URLs", () => {
    it("are admin-only", async () => {
      const employee = `Bearer ${JwtUtil.signAccessToken({ ...TEST_TENANT,
        userId: "e-1",
        role: "EMPLOYEE",
        permissions: ["INVENTORY_VIEW", "INVENTORY_RESTOCK", "INVENTORY_ADJUST", "COST_VIEW"],
      })}`;
      expect((await presign({ contentType: "image/png", size: 100 }, employee)).status).to.equal(403);
      expect((await request(app).post("/api/uploads/product-image").send({})).status).to.equal(401);
    });

    it("only accept JPEG, PNG or WebP up to 2 MB", async () => {
      const gif = await presign({ contentType: "image/gif", size: 100 });
      expect(gif.status).to.equal(400);
      expect(gif.body.message).to.equal("Use a JPEG, PNG or WebP image.");

      const huge = await presign({ contentType: "image/png", size: 2 * 1024 * 1024 + 1 });
      expect(huge.status).to.equal(400);
      expect(huge.body.message).to.equal("Images can be at most 2 MB.");
    });

    it("say so when storage isn't set up", async () => {
      configured = false;
      const res = await presign({ contentType: "image/png", size: 100 });
      expect(res.status).to.equal(503);
    });
  });

  describe("with a database", function () {
    before(async function () {
      if (!hasTestDatabase()) return this.skip();
      await resetDatabase([{ id: "admin-1", role: "ADMIN" }]);
    });

    beforeEach(resetCatalog);

    const variant = { name: "Regular", unitId: "unit-pc", price: 100, cost: null, trackStock: false };
    const save = (body: object, id?: string) =>
      id
        ? request(app).put(`/api/products/${id}`).set("Authorization", admin).send(body)
        : request(app).post("/api/products").set("Authorization", admin).send(body);

    /** Gets an upload URL and, unless told not to, "uploads" to it. Returns the File id and key. */
    async function photo({ upload = true, contentType = "image/png" } = {}) {
      const res = await presign({ contentType, size: 5000 });
      expect(res.status).to.equal(201);
      const key = new URL(res.body.message.uploadUrl).pathname.slice(1);
      if (upload) bucket.add(key);
      return { fileId: res.body.message.fileId as string, key };
    }

    it("record every upload URL handed out as a pending File", async () => {
      const res = await presign({ contentType: "image/webp", size: 5000 });
      expect(res.status).to.equal(201);
      const { fileId, uploadUrl, publicUrl, expiresIn } = res.body.message;

      const file = await prisma.file.findUniqueOrThrow({ where: { id: fileId } });
      expect(file).to.include({
        purpose: "PRODUCT_IMAGE",
        status: "PENDING",
        contentType: "image/webp",
        size: 5000,
        uploadedById: "admin-1",
        uploadedAt: null,
      });
      expect(file.key).to.match(/^b\/biz-test\/products\/[0-9a-f-]{36}\.webp$/);
      expect(uploadUrl).to.equal(`https://bucket.test/${file.key}?type=image%2Fwebp&size=5000`);
      expect(publicUrl).to.equal(`https://img.test/${file.key}`);
      expect(expiresIn).to.equal(300);
    });

    it("only attaches a photo whose upload finished, and marks it uploaded", async () => {
      const { fileId, key } = await photo({ upload: false });
      const early = await save({ name: "Cake", imageFileId: fileId, variants: [variant] });
      expect(early.status).to.equal(400);
      expect(early.body.message).to.equal("The photo didn't finish uploading. Please try again.");

      bucket.add(key);
      const ok = await save({ name: "Cake", imageFileId: fileId, variants: [variant] });
      expect(ok.status).to.equal(201);
      expect(ok.body.message).to.include({ imageFileId: fileId, imageUrl: `https://img.test/${key}` });

      const file = await prisma.file.findUniqueOrThrow({ where: { id: fileId } });
      expect(file.status).to.equal("UPLOADED");
      expect(file.uploadedAt).to.be.an.instanceOf(Date);
      // The product holds the link, not the key.
      const row = await prisma.product.findUniqueOrThrow({ where: { id: ok.body.message.id } });
      expect(row.imageFileId).to.equal(fileId);
    });

    it("refuses a file id that doesn't exist", async () => {
      const res = await save({ name: "Cake", imageFileId: "no-such-file", variants: [variant] });
      expect(res.status).to.equal(400);
      expect(res.body.message).to.equal("That photo doesn't exist. Upload it again.");
    });

    it("won't share one photo between two products", async () => {
      const { fileId } = await photo();
      await save({ name: "Pie", imageFileId: fileId, variants: [variant] });
      const res = await save({ name: "Tart", imageFileId: fileId, variants: [variant] });
      expect(res.status).to.equal(400);
      expect(res.body.message).to.equal("That photo belongs to another product.");
    });

    it("deletes the old photo and its File when it's replaced or removed, and keeps it otherwise", async () => {
      const first = await photo();
      const second = await photo();
      const created = await save({ name: "Bun", imageFileId: first.fileId, variants: [variant] });
      const id = created.body.message.id;
      const variantId = created.body.message.variants[0].id;
      const body = (imageFileId: string | null) => ({ name: "Bun", imageFileId, variants: [{ ...variant, id: variantId }] });
      const fileExists = async (fileId: string) => !!(await prisma.file.findUnique({ where: { id: fileId } }));

      await save(body(first.fileId), id);
      expect(deleted).to.deep.equal([]);

      await save(body(second.fileId), id);
      expect(deleted).to.deep.equal([first.key]);
      expect(await fileExists(first.fileId)).to.equal(false);

      await save(body(null), id);
      expect(deleted).to.deep.equal([first.key, second.key]);
      expect(await fileExists(second.fileId)).to.equal(false);
    });

    it("clears out Files nothing uses after a day, nothing else", async () => {
      const dayAgo = new Date(Date.now() - 25 * 60 * 60 * 1000);
      const inUse = await photo();
      await save({ name: "Donut", imageFileId: inUse.fileId, variants: [variant] });
      const neverUploaded = await photo({ upload: false });
      const neverSaved = await photo();
      const justNow = await photo();
      await prisma.file.updateMany({
        where: { id: { in: [inUse.fileId, neverUploaded.fileId, neverSaved.fileId] } },
        data: { createdAt: dayAgo },
      });

      expect(await deleteOrphanedImages()).to.deep.equal({ deleted: 2, failed: 0 });
      expect(deleted).to.have.members([neverUploaded.key, neverSaved.key]);
      const left = (await prisma.file.findMany({ select: { id: true } })).map((f) => f.id);
      expect(left).to.have.members([inUse.fileId, justNow.fileId]);
    });

    it("leaves storage alone when it isn't set up", async () => {
      configured = false;
      expect(await deleteOrphanedImages()).to.deep.equal({ skipped: "storage not configured" });
    });

    describe("the store logo", () => {
      const store = (body: object) => request(app).patch("/api/settings/store").set("Authorization", admin).send(body);
      async function logo() {
        const res = await request(app)
          .post("/api/uploads/store-logo")
          .set("Authorization", admin)
          .send({ contentType: "image/png", size: 3000 });
        expect(res.status).to.equal(201);
        const key = new URL(res.body.message.uploadUrl).pathname.slice(1);
        bucket.add(key);
        return { fileId: res.body.message.fileId as string, key };
      }

      it("uploads under its own prefix and purpose, and won't take a product photo", async () => {
        const { fileId, key } = await logo();
        expect(key).to.match(/^b\/biz-test\/store\/[0-9a-f-]{36}\.png$/);
        expect((await prisma.file.findUniqueOrThrow({ where: { id: fileId } })).purpose).to.equal("STORE_LOGO");

        const productPhoto = await photo();
        const res = await store({ name: "Cafton", logoFileId: productPhoto.fileId });
        expect(res.status).to.equal(400);
        expect(res.body.message).to.equal("That logo doesn't exist. Upload it again.");
      });

      it("keeps the logo when it isn't sent, deletes the old one when it's replaced or removed", async () => {
        const first = await logo();
        const second = await logo();

        const saved = await store({ name: "Cafton", logoFileId: first.fileId });
        expect(saved.status, JSON.stringify(saved.body)).to.equal(200);
        expect(saved.body.message).to.include({ logoFileId: first.fileId, logoUrl: `https://img.test/${first.key}` });

        // Leaving logoFileId out keeps it.
        expect((await store({ name: "Cafton Café" })).body.message.logoFileId).to.equal(first.fileId);
        expect(deleted).to.deep.equal([]);

        await store({ name: "Cafton Café", logoFileId: second.fileId });
        expect(deleted).to.deep.equal([first.key]);

        const removed = await store({ name: "Cafton Café", logoFileId: null });
        expect(removed.body.message).to.include({ logoFileId: null, logoUrl: null });
        expect(deleted).to.deep.equal([first.key, second.key]);
      });

      it("isn't cleared out as unused", async () => {
        const kept = await logo();
        await store({ name: "Cafton", logoFileId: kept.fileId });
        await prisma.file.update({
          where: { id: kept.fileId },
          data: { createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000) },
        });
        expect(await deleteOrphanedImages()).to.deep.equal({ deleted: 0, failed: 0 });
      });
    });
  });
});
