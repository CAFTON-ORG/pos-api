import prisma from "../src/utils/prisma";
import { seedCatalog } from "../prisma/seeders/catalog.seeder";

// Shared by the specs that need Postgres. They run only against
// TEST_DATABASE_URL (see test/setup.ts), never the dev database.
export const hasTestDatabase = () => !!process.env.TEST_DATABASE_URL;

const PURCHASING_TABLES = `"SupplierPaymentAllocation", "SupplierPayment", "SupplierInvoiceItem", "SupplierInvoice", "PurchaseReturnItem", "PurchaseReturn", "GoodsReceiptItem", "GoodsReceipt", "PurchaseOrderItem", "PurchaseOrder"`;
const CATALOG_TABLES = `"NotificationRead", "Notification", ${PURCHASING_TABLES}, "StockTransferItem", "StockTransfer", "RefundItem", "Refund", "Payment", "SaleItemModifier", "SaleItem", "Sale", "ProductModifierGroup", "Modifier", "ModifierGroup", "Customer", "Supplier", "StockMovement", "StockLevel", "ProductVariant", "Product", "Category", "File"`;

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

/**
 * Empties the catalog, stock, sales, customers and suppliers, keeping units,
 * the seeded location and users. Locations a spec added (and who was assigned
 * to them) go, and the seeded one is the default store again.
 */
export async function resetCatalog() {
  await prisma.$executeRawUnsafe(`TRUNCATE ${CATALOG_TABLES} CASCADE`);
  await prisma.$executeRawUnsafe(
    `DELETE FROM "StockLocation" WHERE "id" <> (SELECT "id" FROM "StockLocation" ORDER BY "createdAt" ASC, "id" ASC LIMIT 1)`,
  );
  await prisma.stockLocation.updateMany({ data: { isDefault: true, type: "STORE", status: "ACTIVE", code: null } });
}
