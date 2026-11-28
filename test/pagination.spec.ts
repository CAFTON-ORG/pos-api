import { expect } from "chai";
import request from "supertest";
import { describe, it, before, after, afterEach } from "mocha";
import app from "../src/app";
import prisma from "../src/utils/prisma";
import RedisUtil from "../src/utils/redis.util";
import StorageUtil from "../src/utils/storage.util";
import JwtUtil from "../src/utils/jwt.util";
import PaginationUtil, { MAX_PAGE_SIZE } from "../src/utils/pagination.util";
import { deleteOrphanedImages } from "../src/jobs/image-cleanup.job";
import { hasTestDatabase, resetDatabase, TEST_TENANT } from "./db";

describe("Pagination", () => {
  describe("PaginationUtil", () => {
    it("takes a page size, capped, and falls back on anything odd", () => {
      expect(PaginationUtil.parsePageSize(undefined)).to.equal(20);
      expect(PaginationUtil.parsePageSize("5")).to.equal(5);
      expect(PaginationUtil.parsePageSize("5000")).to.equal(MAX_PAGE_SIZE);
      for (const odd of ["0", "-3", "2.5", "abc"]) expect(PaginationUtil.parsePageSize(odd)).to.equal(20);
      expect(PaginationUtil.offset({ page: 3, pageSize: 20 })).to.equal(40);
    });

    it("matches search wildcards literally", () => {
      expect(PaginationUtil.escapeLike("50%_off\\")).to.equal("50\\%\\_off\\\\");
    });
  });

  describe("with a database", function () {
    const originalUseConnection = RedisUtil.useConnection;
    const admin = `Bearer ${JwtUtil.signAccessToken({ ...TEST_TENANT, userId: "admin-1", role: "ADMIN", permissions: [] })}`;
    const get = (path: string) => request(app).get(path).set("Authorization", admin);

    before(async function () {
      if (!hasTestDatabase()) return this.skip();
      this.timeout(20000);
      RedisUtil.useConnection = (() => ({ get: async () => null })) as any;
      await resetDatabase([{ id: "admin-1", role: "ADMIN" }]);

      // Five tracked items: two out of stock, two low, one fine.
      for (const [name, stock] of [
        ["Apples", "50"],
        ["Bananas", "2"],
        ["Cherries", null],
        ["Dates", "1"],
        ["Eggs", null],
      ] as const) {
        const res = await request(app)
          .post("/api/products")
          .set("Authorization", admin)
          .send({
            name,
            variants: [
              { name: "Regular", unitId: "unit-pc", price: 1000, trackStock: true, initialStock: stock, lowStockThreshold: "5" },
            ],
          });
        expect(res.status, JSON.stringify(res.body)).to.equal(201);
      }
      for (const name of ["Bakery", "Beverages", "Snacks"]) {
        await request(app).post("/api/categories").set("Authorization", admin).send({ name });
      }
    });

    after(() => {
      RedisUtil.useConnection = originalUseConnection;
    });

    const names = (res: request.Response) => res.body.message.items.map((r: any) => r.product?.name ?? r.name);

    it("pages inventory in the database, keeping the most-urgent-first order", async () => {
      const all = await get("/api/inventory?pageSize=100");
      expect(all.body.message.total).to.equal(5);
      expect(names(all)).to.deep.equal(["Cherries", "Eggs", "Bananas", "Dates", "Apples"]);

      const pages = [];
      for (const page of [1, 2, 3]) {
        const res = await get(`/api/inventory?pageSize=2&page=${page}`);
        expect(res.body.message).to.include({ total: 5, page, pageSize: 2 });
        pages.push(...names(res));
      }
      expect(pages).to.deep.equal(names(all));

      const low = await get("/api/inventory?filter=low&pageSize=1");
      expect(low.body.message.total).to.equal(2);
      expect(names(low)).to.deep.equal(["Bananas"]);
    });

    it("counts the inventory tiles in one query", async () => {
      const summary = await get("/api/inventory/summary");
      expect(summary.body.message).to.deep.include({ trackedItems: 5, lowStock: 2, outOfStock: 2 });
    });

    it("treats % in a search as a character, not a wildcard", async () => {
      const res = await get(`/api/inventory?search=${encodeURIComponent("%")}`);
      expect(res.body.message.total).to.equal(0);
    });

    it("lets products be paged at any size up to the cap", async () => {
      const res = await get("/api/products?pageSize=2&page=3");
      expect(res.body.message).to.include({ total: 5, page: 3, pageSize: 2 });
      expect(names(res)).to.deep.equal(["Eggs"]);
      expect((await get("/api/products?pageSize=5000")).body.message.pageSize).to.equal(MAX_PAGE_SIZE);
    });

    it("pages a variant's stock history, newest first", async () => {
      const variant = await prisma.productVariant.findFirstOrThrow({ where: { product: { name: "Apples" } } });
      for (const quantity of ["1", "2", "3", "4"]) {
        await request(app)
          .post(`/api/inventory/variants/${variant.id}/restock`)
          .set("Authorization", admin)
          .send({ quantity });
      }

      const first = await get(`/api/inventory/variants/${variant.id}/movements?pageSize=2`);
      expect(first.body.message).to.include({ total: 5, page: 1, pageSize: 2 });
      expect(first.body.message.items.map((m: any) => m.quantity)).to.deep.equal(["4", "3"]);
      const last = await get(`/api/inventory/variants/${variant.id}/movements?pageSize=2&page=3`);
      expect(last.body.message.items.map((m: any) => m.type)).to.deep.equal(["INITIAL"]);
    });

    it("pages and searches categories", async () => {
      const page = await get("/api/categories?pageSize=2&page=2");
      expect(page.body.message).to.include({ total: 3, page: 2, pageSize: 2 });
      expect(names(page)).to.deep.equal(["Snacks"]);
      expect(names(await get("/api/categories?search=bev"))).to.deep.equal(["Beverages"]);
    });

    describe("image cleanup", () => {
      const originals = { isConfigured: StorageUtil.isConfigured, delete: StorageUtil.delete };

      afterEach(() => Object.assign(StorageUtil, originals));

      async function unusedFiles(count: number) {
        const dayAgo = new Date(Date.now() - 25 * 60 * 60 * 1000);
        await prisma.file.createMany({
          data: Array.from({ length: count }, (_, i) => ({
            key: `products/old-${i}.png`,
            purpose: "PRODUCT_IMAGE" as const,
            contentType: "image/png",
            size: 1,
            uploadedById: "admin-1",
            createdAt: dayAgo,
          })),
        });
      }

      it("works through every batch", async () => {
        await prisma.file.deleteMany();
        await unusedFiles(5);
        const deleted: string[] = [];
        Object.assign(StorageUtil, { isConfigured: () => true, delete: async (key: string) => void deleted.push(key) });

        expect(await deleteOrphanedImages(2)).to.deep.equal({ deleted: 5, failed: 0 });
        expect(deleted).to.have.length(5);
        expect(await prisma.file.count()).to.equal(0);
      });

      it("passes over a file it can't delete instead of retrying it forever", async () => {
        await prisma.file.deleteMany();
        await unusedFiles(4);
        Object.assign(StorageUtil, {
          isConfigured: () => true,
          delete: async (key: string) => {
            if (key === "products/old-0.png") throw new Error("R2 is down");
          },
        });

        expect(await deleteOrphanedImages(2)).to.deep.equal({ deleted: 3, failed: 1 });
        expect(await prisma.file.count()).to.equal(1);
      });
    });
  });
});
