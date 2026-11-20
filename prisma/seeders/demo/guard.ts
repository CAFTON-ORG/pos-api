import prisma from "../../../src/utils/prisma";

/** The demo owner's email: how a database seeded with demo data is recognized. */
export const DEMO_OWNER_EMAIL = "demo.owner@example.com";

export class DemoSeedRefused extends Error {}

/** Never in production, whatever else was asked for. */
export function assertNotProduction() {
  if (process.env.NODE_ENV === "production") {
    throw new DemoSeedRefused("NODE_ENV is production. Demo data is for development and demos only.");
  }
}

/**
 * Decides whether seeding may go ahead, before anything is written:
 * - a database already seeded with demo data is only seeded again with `reset`;
 * - a database with a store's own records (products, sales, orders) is only
 *   touched with `force`, since `reset` would wipe them and seeding on top
 *   would mix demo records into them.
 */
export async function assertSafeToSeed({ reset, force }: { reset: boolean; force: boolean }) {
  assertNotProduction();
  const [demoOwner, products, sales, orders] = await Promise.all([
    prisma.user.findUnique({ where: { email: DEMO_OWNER_EMAIL }, select: { id: true } }),
    prisma.product.count(),
    prisma.sale.count(),
    prisma.purchaseOrder.count(),
  ]);
  const ownData = !demoOwner && products + sales + orders > 0;

  if (ownData && !force) {
    throw new DemoSeedRefused(
      `This database already has a store's own records (${products} products, ${sales} sales, ${orders} purchase orders). ` +
        (reset
          ? "--reset would delete them. Add --force if that's really what you want."
          : "Seed demo data into an empty database, or add --reset --force to wipe it first."),
    );
  }
  if (demoOwner && !reset) {
    throw new DemoSeedRefused("Demo data is already seeded. Run with --reset to start over.");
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
