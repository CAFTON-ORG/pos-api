import { expect } from "chai";
import { describe, it, before, after } from "mocha";
import prisma from "../src/utils/prisma";
import RedisUtil from "../src/utils/redis.util";
import AuthService from "../src/services/auth.service";
import SalesReportService from "../src/services/sales-report.service";
import { DemoSeedRefused, STAFF, demoPassword, seedDemo } from "../prisma/seeders/demo";
import { wipeDatabase } from "../prisma/seeders/demo/guard";
import TenantContext from "../src/utils/tenant-context";
import BusinessRepo from "../src/repositories/business.repository";
import { hasTestDatabase, TEST_BUSINESS_ID } from "./db";

// The demo seed (`yarn db:seed:demo`, #45) on a short history: what it writes
// has to hold together the way the app's own data does.
describe("Demo seed", function () {
  this.timeout(240_000);
  const originalUseConnection = RedisUtil.useConnection;

  before(async function () {
    if (!hasTestDatabase()) return this.skip();
    RedisUtil.useConnection = (() => ({ get: async () => null, set: async () => "OK" })) as any;
    await wipeDatabase();
    await seedDemo({ days: 7 });
    // The demo is its own business: the checks below look inside it.
    TenantContext.useFallback(await BusinessRepo.firstId());
  });

  after(async function () {
    RedisUtil.useConnection = originalUseConnection;
    TenantContext.useFallback(TEST_BUSINESS_ID);
    // Leave a fresh database: the store profile it set up (VAT on) isn't cleared by the other specs' resets.
    if (hasTestDatabase()) await wipeDatabase();
  });

  it("keeps every stock level equal to the sum of its movements, and none below zero", async () => {
    const mismatched = await prisma.$queryRaw<{ count: bigint }[]>`
      SELECT count(*) FROM "StockLevel" l
      LEFT JOIN (SELECT "variantId", "locationId", sum(quantity) AS total FROM "StockMovement" GROUP BY 1, 2) m
        USING ("variantId", "locationId")
      WHERE l.quantity <> coalesce(m.total, 0)`;
    expect(Number(mismatched[0].count)).to.equal(0);
    expect(await prisma.stockLevel.count({ where: { quantity: { lt: 0 } } })).to.equal(0);
    expect(await prisma.stockMovement.count({ where: { type: "SALE" } })).to.be.greaterThan(0);
  });

  it("has sales whose payments and lines add up, and a sales report that matches them", async () => {
    const sales = await prisma.sale.findMany({ include: { items: true, payments: true, refunds: true } });
    expect(sales.length).to.be.greaterThan(100);
    for (const sale of sales) {
      expect(sale.items.reduce((sum, i) => sum + i.lineTotal, 0), `receipt ${sale.receiptNo}`).to.equal(sale.total);
      expect(sale.payments.reduce((sum, p) => sum + p.amount, 0) - sale.change, `receipt ${sale.receiptNo}`).to.equal(
        sale.total,
      );
    }

    const kept = sales.filter((s) => s.status !== "VOIDED");
    const from = new Date(Math.min(...sales.map((s) => s.createdAt.getTime())));
    const { totals } = await SalesReportService.summary({
      timezone: "Asia/Manila",
      from,
      to: new Date(Date.now() + 60_000),
    });
    expect(totals.transactions).to.equal(kept.length);
    expect(totals.sales).to.equal(kept.reduce((sum, s) => sum + s.total, 0));
    expect(totals.refunded).to.equal(kept.flatMap((s) => s.refunds).reduce((sum, r) => sum + r.amount, 0));
  });

  it("dates the history over the days asked for, ending today", async () => {
    const { _min, _max } = await prisma.sale.aggregate({ _min: { createdAt: true }, _max: { createdAt: true } });
    const day = 86_400_000;
    expect(Date.now() - _min.createdAt!.getTime()).to.be.within(5 * day, 8 * day);
    expect(_max.createdAt!.getTime()).to.be.at.most(Date.now());
  });

  it("signs the demo staff into the café; the one who left has no business, the invited one no password", async () => {
    for (const staff of Object.values(STAFF)) {
      const attempt = AuthService.login(staff.email, demoPassword(), {});
      if (staff.email === STAFF.invited.email) {
        const error = await attempt.then(() => null, (e) => e);
        expect(error, staff.email).to.have.property("status", 401);
        continue;
      }
      const result = await attempt;
      expect(result.user.email).to.equal(staff.email);
      // Disabled in the café: their account still signs in, but not into it.
      if (staff.email === STAFF.former.email) expect(result.user.business, staff.email).to.equal(null);
      else expect(result.user.business?.name, staff.email).to.equal("Kapé Kanto");
    }
  });

  it("seeds a second demo business alongside, where the demo owner is a cashier", async () => {
    await seedDemo({ business: "Second Café", days: 1 });
    const memberships = await prisma.membership.findMany({
      where: { user: { email: STAFF.owner.email } },
      include: { business: { select: { name: true } } },
    });
    const roles = Object.fromEntries(memberships.map((m) => [m.business.name, m.role]));
    expect(roles).to.deep.equal({ "Kapé Kanto": "OWNER", "Second Café": "EMPLOYEE" });
    const second = await prisma.business.findUniqueOrThrow({ where: { slug: "second-cafe" } });
    const owner = await prisma.membership.findFirstOrThrow({ where: { businessId: second.id, role: "OWNER" }, include: { user: true } });
    expect(owner.user.email).to.equal("demo.owner.second-cafe@example.com");
    // Each sees only its own records.
    const kape = await prisma.business.findUniqueOrThrow({ where: { slug: "kape-kanto" } });
    const productsIn = (businessId: string) => TenantContext.run(businessId, () => prisma.product.count());
    expect(await productsIn(second.id)).to.be.greaterThan(0);
    expect(await productsIn(kape.id)).to.be.greaterThan(0);
    const kapeProduct = await TenantContext.run(kape.id, () => prisma.product.findFirstOrThrow());
    expect(await TenantContext.run(second.id, () => prisma.product.findUnique({ where: { id: kapeProduct.id } }))).to.equal(null);
  });

  it("refuses to seed again without --reset", async () => {
    const error = await seedDemo({ days: 1 }).then(() => null, (e) => e);
    expect(error).to.be.instanceOf(DemoSeedRefused);
  });

  it("refuses in production before writing anything", async () => {
    const users = await prisma.user.count();
    const original = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      const error = await seedDemo({ days: 1, reset: true, force: true }).then(() => null, (e) => e);
      expect(error).to.be.instanceOf(DemoSeedRefused);
    } finally {
      process.env.NODE_ENV = original;
    }
    expect(await prisma.user.count()).to.equal(users);
  });
});
