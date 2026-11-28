import { expect } from "chai";
import { describe, it, before } from "mocha";
import prisma from "../src/utils/prisma";
import BusinessRepo, { slugify } from "../src/repositories/business.repository";
import { hasTestDatabase, resetDatabase, TEST_BUSINESS_ID } from "./db";

// Businesses (pos-api#54): their slugs, which one the seeds add to, and the
// one-owner rule. Sign-up, the business routes and memberships are in
// accounts.spec.ts.
describe("Businesses", () => {
  describe("slugify", () => {
    it("makes a lowercase, URL-safe slug from a name", () => {
      expect(slugify("Kapé Kanto")).to.equal("kape-kanto");
      expect(slugify("  Aling Nena's Sari-Sari Store!  ")).to.equal("aling-nena-s-sari-sari-store");
      expect(slugify("Niño & Co.")).to.equal("nino-co");
    });

    it("falls back when nothing usable is left, and stays short", () => {
      expect(slugify("☕☕")).to.equal("business");
      const long = slugify("a".repeat(40) + " " + "b".repeat(40));
      expect(long.length).to.be.at.most(48);
      expect(long.endsWith("-")).to.equal(false);
    });
  });

  describe("with a database", function () {
    before(async function () {
      if (!hasTestDatabase()) return this.skip();
      await resetDatabase([
        { id: "admin-1", role: "ADMIN" },
        { id: "admin-2", role: "ADMIN" },
      ]);
    });

    it("seeds into the oldest business still in use", async () => {
      const later = await BusinessRepo.create({ name: "Later Store" });
      try {
        expect(await BusinessRepo.firstId()).to.equal(TEST_BUSINESS_ID);
        await prisma.business.update({ where: { id: TEST_BUSINESS_ID }, data: { deletedAt: new Date() } });
        expect(await BusinessRepo.firstId()).to.equal(later.id);
      } finally {
        await prisma.business.update({ where: { id: TEST_BUSINESS_ID }, data: { deletedAt: null } });
        await prisma.business.delete({ where: { id: later.id } });
      }
    });

    it("gives each new business a slug no other business has", async () => {
      const a = await BusinessRepo.create({ name: "Kapé Kanto" });
      const b = await BusinessRepo.create({ name: "Kape Kanto" });
      try {
        expect(a.slug).to.equal("kape-kanto");
        expect(b.slug).to.equal("kape-kanto-2");
        expect(a.timezone).to.equal("Asia/Manila");
        expect(a.currency).to.equal("PHP");
      } finally {
        await prisma.business.deleteMany({ where: { id: { in: [a.id, b.id] } } });
      }
    });

    it("allows only one owner per business", async () => {
      const membership = (userId: string) =>
        prisma.membership.findUniqueOrThrow({ where: { userId_businessId: { userId, businessId: TEST_BUSINESS_ID } } });
      expect((await membership("admin-1")).role).to.equal("OWNER");
      const error = await prisma.membership
        .update({
          where: { userId_businessId: { userId: "admin-2", businessId: TEST_BUSINESS_ID } },
          data: { role: "OWNER" },
        })
        .then(
          () => null,
          (e) => e,
        );
      expect(error, "a second OWNER must be refused").to.have.property("code", "P2002");
      expect((await membership("admin-2")).role).to.equal("ADMIN");
    });
  });
});
