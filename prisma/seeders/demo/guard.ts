import prisma from "../../../src/utils/prisma";
import { slugify } from "../../../src/repositories/business.repository";

/** The demo owner's email: how a database seeded with demo data is recognized. */
export const DEMO_OWNER_EMAIL = "demo.owner@example.com";

export class DemoSeedRefused extends Error {}

/** Never in production, whatever else was asked for. */
export function assertNotProduction() {
  if (process.env.NODE_ENV === "production") {
    throw new DemoSeedRefused("NODE_ENV is production. Demo data is for development and demos only.");
  }
}

/** Businesses a demo owner owns: the demo's, not someone's real store. */
const realBusiness = {
  business: {
    memberships: { none: { role: "OWNER" as const, user: { email: { endsWith: "@example.com" } } } },
  },
};

/**
 * Decides whether seeding may go ahead, before anything is written:
 * - a demo business is only seeded again with `reset` (which starts the whole
 *   database over); another name seeds a second demo business alongside;
 * - a database with a real store's records (products, sales, orders in a
 *   business no demo owner owns) is only touched with `force`, since
 *   `reset` would wipe them.
 */
export async function assertSafeToSeed({ reset, force, business }: { reset: boolean; force: boolean; business: string }) {
  assertNotProduction();
  const [existing, products, sales, orders] = await Promise.all([
    prisma.business.findUnique({ where: { slug: slugify(business) }, select: { id: true } }),
    prisma.product.count({ where: realBusiness }),
    prisma.sale.count({ where: realBusiness }),
    prisma.purchaseOrder.count({ where: realBusiness }),
  ]);
  const ownData = products + sales + orders > 0;

  if (ownData && !force) {
    throw new DemoSeedRefused(
      `This database already has a store's own records (${products} products, ${sales} sales, ${orders} purchase orders). ` +
        (reset
          ? "--reset would delete them. Add --force if that's really what you want."
          : "Seed demo data into an empty database, or add --reset --force to wipe it first."),
    );
  }
  if (existing && !reset) {
    throw new DemoSeedRefused(`"${business}" is already seeded. Run with --reset to start over, or pick another --business name.`);
  }
}

/** Empties every table (not the migrations), and restarts receipt, order and other numbers at 1. */
export async function wipeDatabase() {
  assertNotProduction();
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  if (tables.length === 0) return;
  const list = tables.map((t) => `"${t.tablename}"`).join(", ");
  await prisma.$executeRawUnsafe(`TRUNCATE ${list} RESTART IDENTITY CASCADE`);
}
