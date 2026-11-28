import prisma from "../src/utils/prisma";
import { STARTER_UNITS } from "../src/services/business.service";
import TenantContext from "../src/utils/tenant-context";
import JwtUtil from "../src/utils/jwt.util";
import type { MembershipRole, MembershipStatus, Permission } from "../src/generated/prisma/client";

// Shared by the specs that need Postgres. They run only against
// TEST_DATABASE_URL (see test/setup.ts), never the dev database.
export const hasTestDatabase = () => !!process.env.TEST_DATABASE_URL;

/** The business every spec works in (resetDatabase creates it). */
export const TEST_BUSINESS_ID = "biz-test";

/**
 * The business claims of a spec's access token: `signAccessToken({ ...TEST_TENANT, userId, role })`.
 * Requests then work in the test business, like a real session (pos-api#56).
 */
export const TEST_TENANT = { businessId: TEST_BUSINESS_ID, membershipId: "test-membership" } as const;

// Queries a spec makes itself (outside any request) work in the test business too.
TenantContext.useFallback(TEST_BUSINESS_ID);

const PURCHASING_TABLES = `"SupplierPaymentAllocation", "SupplierPayment", "SupplierInvoiceItem", "SupplierInvoice", "PurchaseReturnItem", "PurchaseReturn", "GoodsReceiptItem", "GoodsReceipt", "PurchaseOrderItem", "PurchaseOrder"`;
const CATALOG_TABLES = `"NotificationRead", "Notification", ${PURCHASING_TABLES}, "StockTransferItem", "StockTransfer", "RefundItem", "Refund", "Payment", "SaleItemModifier", "SaleItem", "Sale", "ProductModifierGroup", "Modifier", "ModifierGroup", "Customer", "Supplier", "StockMovement", "StockLevel", "ProductVariant", "Product", "Category", "File"`;

// ─── Businesses and members (pos-api#61) ────────────────────────────────────

/**
 * A business with a fixed id, and what a new one starts with
 * (BusinessService.createBusiness): its units and its default location,
 * "Main store". No members: add them with createMember.
 */
export async function createBusiness(id: string, name = id) {
  const business = await prisma.business.create({ data: { id, name, slug: id } });
  await TenantContext.run(id, async () => {
    await prisma.unit.createMany({ data: STARTER_UNITS });
    await prisma.stockLocation.create({ data: { name: "Main store", isDefault: true } });
  });
  return business;
}

export type TestMember = {
  userId: string;
  businessId: string;
  membershipId: string;
  role: MembershipRole;
  permissions: Permission[];
};

/**
 * Someone in a business: their account (made, or reused when it exists, so
 * one person can belong to several businesses) and their membership, id
 * `m-<userId>-<businessId>`.
 */
export async function createMember(
  businessId: string,
  {
    id,
    role,
    permissions = [],
    status = "ACTIVE",
  }: { id: string; role: MembershipRole; permissions?: Permission[]; status?: MembershipStatus },
): Promise<TestMember> {
  await prisma.user.upsert({
    where: { id },
    update: {},
    create: { id, email: `${id}@test.local`, name: id, emailVerifiedAt: new Date(), lastBusinessId: businessId },
  });
  const membership = await prisma.membership.create({
    data: { id: `m-${id}-${businessId}`, userId: id, businessId, role, status, permissions },
  });
  return { userId: id, businessId, membershipId: membership.id, role, permissions };
}

/** The Authorization header of a member's session. */
export const asMember = (m: TestMember) =>
  `Bearer ${JwtUtil.signAccessToken({
    userId: m.userId,
    businessId: m.businessId,
    membershipId: m.membershipId,
    role: m.role,
    permissions: m.permissions,
  })}`;

/**
 * Empties everything (every business too), then creates the test business
 * with its units (stable ids), location and these users as its members. The
 * first admin is the OWNER.
 */
export async function resetDatabase(users: { id: string; role: "ADMIN" | "EMPLOYEE" }[]) {
  await prisma.$executeRawUnsafe(`TRUNCATE ${CATALOG_TABLES}, "StockLocation", "Unit", "Business", "User" CASCADE`);
  await createBusiness(TEST_BUSINESS_ID, "Test Store");
  await prisma.unit.updateMany({ where: { symbol: "pc" }, data: { id: "unit-pc" } });
  await prisma.unit.updateMany({ where: { symbol: "kg" }, data: { id: "unit-kg" } });
  const ownerId = users.find((u) => u.role === "ADMIN")?.id;
  for (const { id, role } of users) {
    await createMember(TEST_BUSINESS_ID, { id, role: id === ownerId ? "OWNER" : role });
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
    `DELETE FROM "StockLocation" WHERE "id" <> (SELECT "id" FROM "StockLocation" WHERE "businessId" = '${TEST_BUSINESS_ID}' ORDER BY "createdAt" ASC, "id" ASC LIMIT 1)`,
  );
  await prisma.stockLocation.updateMany({ data: { isDefault: true, type: "STORE", status: "ACTIVE", code: null } });
}
