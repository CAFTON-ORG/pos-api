import { expect } from "chai";
import { describe, it, before, after } from "mocha";
import prisma from "../src/utils/prisma";
import RedisUtil from "../src/utils/redis.util";
import AuthService from "../src/services/auth.service";
import SalesReportService from "../src/services/sales-report.service";
import { DemoSeedRefused, STAFF, demoPassword, seedDemo } from "../prisma/seeders/demo";
import { wipeDatabase } from "../prisma/seeders/demo/guard";
import { hasTestDatabase } from "./db";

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
  });

  after(async function () {
    RedisUtil.useConnection = originalUseConnection;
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

  it("lets the active demo accounts sign in, and not the disabled or invited ones", async () => {
    for (const staff of Object.values(STAFF)) {
      const attempt = AuthService.login(staff.email, demoPassword(), {});
      if (staff.email === STAFF.former.email || staff.email === STAFF.invited.email) {
        const error = await attempt.then(() => null, (e) => e);
        expect(error, staff.email).to.have.property("status").that.is.oneOf([401, 403]);
      } else {
        const result = await attempt;
        expect(result.user.email).to.equal(staff.email);
      }
    }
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
