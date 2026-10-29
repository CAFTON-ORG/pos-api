import prisma from "../src/utils/prisma";
import { seedCatalog } from "../prisma/seeders/catalog.seeder";

// Shared by the specs that need Postgres. They run only against
// TEST_DATABASE_URL (see test/setup.ts), never the dev database.
export const hasTestDatabase = () => !!process.env.TEST_DATABASE_URL;

const CATALOG_TABLES = `"RefundItem", "Refund", "Payment", "SaleItem", "Sale", "StockMovement", "StockLevel", "ProductVariant", "Product", "Category", "File"`;

/** Empties everything, then seeds units (with stable ids), the location and these users. */
export async function resetDatabase(users: { id: string; role: "ADMIN" | "EMPLOYEE" }[]) {
  await prisma.$executeRawUnsafe(`TRUNCATE ${CATALOG_TABLES}, "StockLocation", "Unit", "User" CASCADE`);
  await seedCatalog();
  await prisma.unit.update({ where: { symbol: "pc" }, data: { id: "unit-pc" } });
  await prisma.unit.update({ where: { symbol: "kg" }, data: { id: "unit-kg" } });
  for (const { id, role } of users) {
    await prisma.user.create({
      data: { id, role, email: `${id}@test.local`, name: id, status: "ACTIVE" },
    });
  }
}

/** Empties the catalog and stock, keeping units, the location and users. */
export async function resetCatalog() {
  await prisma.$executeRawUnsafe(`TRUNCATE ${CATALOG_TABLES} CASCADE`);
}
