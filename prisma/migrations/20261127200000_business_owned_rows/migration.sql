-- Every business-owned row gets its business (pos-api#55): catalog, stock,
-- purchasing, sales, customers, suppliers, notifications and files. Names,
-- codes, SKUs and barcodes only have to be unique inside a business, and
-- receipts and other documents are numbered per business (BusinessCounter).
-- Existing rows go to the first business.

-- CreateEnum
CREATE TYPE "CounterKind" AS ENUM ('RECEIPT', 'STOCK_TRANSFER', 'PURCHASE_ORDER', 'GOODS_RECEIPT', 'SUPPLIER_PAYMENT', 'PURCHASE_RETURN');

-- DropIndex
DROP INDEX "Category_name_key";

-- DropIndex
DROP INDEX "Customer_email_key";

-- DropIndex
DROP INDEX "Customer_phone_key";

-- DropIndex
DROP INDEX "GoodsReceipt_number_key";

-- DropIndex
DROP INDEX "ProductVariant_barcode_key";

-- DropIndex
DROP INDEX "ProductVariant_sku_key";

-- DropIndex
DROP INDEX "PurchaseOrder_number_key";

-- DropIndex
DROP INDEX "PurchaseReturn_number_key";

-- DropIndex
DROP INDEX "Sale_clientRequestId_key";

-- DropIndex
DROP INDEX "Sale_createdAt_idx";

-- DropIndex
DROP INDEX "Sale_receiptNo_key";

-- DropIndex
DROP INDEX "StockLocation_code_key";

-- DropIndex
DROP INDEX "StockLocation_name_key";

-- DropIndex
DROP INDEX "StockMovement_createdAt_idx";

-- DropIndex
DROP INDEX "StockTransfer_number_key";

-- DropIndex
DROP INDEX "Supplier_code_key";

-- DropIndex
DROP INDEX "SupplierPayment_number_key";

-- DropIndex
DROP INDEX "Unit_name_key";

-- DropIndex
DROP INDEX "Unit_symbol_key";

-- AlterTable
ALTER TABLE "Category" ADD COLUMN     "businessId" TEXT;

-- AlterTable
ALTER TABLE "Customer" ADD COLUMN     "businessId" TEXT;

-- AlterTable
ALTER TABLE "File" ADD COLUMN     "businessId" TEXT;

-- AlterTable
ALTER TABLE "GoodsReceipt" ADD COLUMN     "businessId" TEXT,
ALTER COLUMN "number" DROP DEFAULT;
DROP SEQUENCE "GoodsReceipt_number_seq";

-- AlterTable
ALTER TABLE "GoodsReceiptItem" ADD COLUMN     "businessId" TEXT;

-- AlterTable
ALTER TABLE "Modifier" ADD COLUMN     "businessId" TEXT;

-- AlterTable
ALTER TABLE "ModifierGroup" ADD COLUMN     "businessId" TEXT;

-- AlterTable
ALTER TABLE "Notification" ADD COLUMN     "businessId" TEXT;

-- AlterTable
ALTER TABLE "NotificationRead" ADD COLUMN     "businessId" TEXT;

-- AlterTable
ALTER TABLE "Payment" ADD COLUMN     "businessId" TEXT;

-- AlterTable
ALTER TABLE "Product" ADD COLUMN     "businessId" TEXT;

-- AlterTable
ALTER TABLE "ProductModifierGroup" ADD COLUMN     "businessId" TEXT;

-- AlterTable
ALTER TABLE "ProductVariant" ADD COLUMN     "businessId" TEXT;

-- AlterTable
ALTER TABLE "PurchaseOrder" ADD COLUMN     "businessId" TEXT,
ALTER COLUMN "number" DROP DEFAULT;
DROP SEQUENCE "PurchaseOrder_number_seq";

-- AlterTable
ALTER TABLE "PurchaseOrderItem" ADD COLUMN     "businessId" TEXT;

-- AlterTable
ALTER TABLE "PurchaseReturn" ADD COLUMN     "businessId" TEXT,
ALTER COLUMN "number" DROP DEFAULT;
DROP SEQUENCE "PurchaseReturn_number_seq";

-- AlterTable
ALTER TABLE "PurchaseReturnItem" ADD COLUMN     "businessId" TEXT;

-- AlterTable
ALTER TABLE "Refund" ADD COLUMN     "businessId" TEXT;

-- AlterTable
ALTER TABLE "RefundItem" ADD COLUMN     "businessId" TEXT;

-- AlterTable
ALTER TABLE "Sale" ADD COLUMN     "businessId" TEXT,
ALTER COLUMN "receiptNo" DROP DEFAULT;
DROP SEQUENCE "Sale_receiptNo_seq";

-- AlterTable
ALTER TABLE "SaleItem" ADD COLUMN     "businessId" TEXT;

-- AlterTable
ALTER TABLE "SaleItemModifier" ADD COLUMN     "businessId" TEXT;

-- AlterTable
ALTER TABLE "StockLevel" ADD COLUMN     "businessId" TEXT;

-- AlterTable
ALTER TABLE "StockLocation" ADD COLUMN     "businessId" TEXT;

-- AlterTable
ALTER TABLE "StockMovement" ADD COLUMN     "businessId" TEXT;

-- AlterTable
ALTER TABLE "StockTransfer" ADD COLUMN     "businessId" TEXT,
ALTER COLUMN "number" DROP DEFAULT;
DROP SEQUENCE "StockTransfer_number_seq";

-- AlterTable
ALTER TABLE "StockTransferItem" ADD COLUMN     "businessId" TEXT;

-- AlterTable
ALTER TABLE "StoreProfile" ALTER COLUMN "businessId" SET DEFAULT current_setting('app.business_id'::text);

-- AlterTable
ALTER TABLE "Supplier" ADD COLUMN     "businessId" TEXT;

-- AlterTable
ALTER TABLE "SupplierInvoice" ADD COLUMN     "businessId" TEXT;

-- AlterTable
ALTER TABLE "SupplierInvoiceItem" ADD COLUMN     "businessId" TEXT;

-- AlterTable
ALTER TABLE "SupplierPayment" ADD COLUMN     "businessId" TEXT,
ALTER COLUMN "number" DROP DEFAULT;
DROP SEQUENCE "SupplierPayment_number_seq";

-- AlterTable
ALTER TABLE "SupplierPaymentAllocation" ADD COLUMN     "businessId" TEXT;

-- AlterTable
ALTER TABLE "Unit" ADD COLUMN     "businessId" TEXT;

-- CreateTable
CREATE TABLE "BusinessCounter" (
    "businessId" TEXT NOT NULL,
    "kind" "CounterKind" NOT NULL,
    "next" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "BusinessCounter_pkey" PRIMARY KEY ("businessId","kind")
);


-- ─── Backfill ────────────────────────────────────────────────────────────────

-- A database with a catalog but no business yet (seeded before pos-api#54
-- without an admin or store profile) gets one, so its rows have an owner.
INSERT INTO "Business" ("id", "name", "slug", "updatedAt")
SELECT gen_random_uuid()::text, 'My Store', 'my-store', CURRENT_TIMESTAMP
WHERE NOT EXISTS (SELECT 1 FROM "Business")
  AND (EXISTS (SELECT 1 FROM "Unit") OR EXISTS (SELECT 1 FROM "StockLocation") OR EXISTS (SELECT 1 FROM "Category"));

-- Every existing row belongs to the first business.
UPDATE "Category" SET "businessId" = (SELECT "id" FROM "Business" ORDER BY "createdAt", "id" LIMIT 1);
UPDATE "Customer" SET "businessId" = (SELECT "id" FROM "Business" ORDER BY "createdAt", "id" LIMIT 1);
UPDATE "File" SET "businessId" = (SELECT "id" FROM "Business" ORDER BY "createdAt", "id" LIMIT 1);
UPDATE "GoodsReceipt" SET "businessId" = (SELECT "id" FROM "Business" ORDER BY "createdAt", "id" LIMIT 1);
UPDATE "GoodsReceiptItem" SET "businessId" = (SELECT "id" FROM "Business" ORDER BY "createdAt", "id" LIMIT 1);
UPDATE "Modifier" SET "businessId" = (SELECT "id" FROM "Business" ORDER BY "createdAt", "id" LIMIT 1);
UPDATE "ModifierGroup" SET "businessId" = (SELECT "id" FROM "Business" ORDER BY "createdAt", "id" LIMIT 1);
UPDATE "Notification" SET "businessId" = (SELECT "id" FROM "Business" ORDER BY "createdAt", "id" LIMIT 1);
UPDATE "NotificationRead" SET "businessId" = (SELECT "id" FROM "Business" ORDER BY "createdAt", "id" LIMIT 1);
UPDATE "Payment" SET "businessId" = (SELECT "id" FROM "Business" ORDER BY "createdAt", "id" LIMIT 1);
UPDATE "Product" SET "businessId" = (SELECT "id" FROM "Business" ORDER BY "createdAt", "id" LIMIT 1);
UPDATE "ProductModifierGroup" SET "businessId" = (SELECT "id" FROM "Business" ORDER BY "createdAt", "id" LIMIT 1);
UPDATE "ProductVariant" SET "businessId" = (SELECT "id" FROM "Business" ORDER BY "createdAt", "id" LIMIT 1);
UPDATE "PurchaseOrder" SET "businessId" = (SELECT "id" FROM "Business" ORDER BY "createdAt", "id" LIMIT 1);
UPDATE "PurchaseOrderItem" SET "businessId" = (SELECT "id" FROM "Business" ORDER BY "createdAt", "id" LIMIT 1);
UPDATE "PurchaseReturn" SET "businessId" = (SELECT "id" FROM "Business" ORDER BY "createdAt", "id" LIMIT 1);
UPDATE "PurchaseReturnItem" SET "businessId" = (SELECT "id" FROM "Business" ORDER BY "createdAt", "id" LIMIT 1);
UPDATE "Refund" SET "businessId" = (SELECT "id" FROM "Business" ORDER BY "createdAt", "id" LIMIT 1);
UPDATE "RefundItem" SET "businessId" = (SELECT "id" FROM "Business" ORDER BY "createdAt", "id" LIMIT 1);
UPDATE "Sale" SET "businessId" = (SELECT "id" FROM "Business" ORDER BY "createdAt", "id" LIMIT 1);
UPDATE "SaleItem" SET "businessId" = (SELECT "id" FROM "Business" ORDER BY "createdAt", "id" LIMIT 1);
UPDATE "SaleItemModifier" SET "businessId" = (SELECT "id" FROM "Business" ORDER BY "createdAt", "id" LIMIT 1);
UPDATE "StockLevel" SET "businessId" = (SELECT "id" FROM "Business" ORDER BY "createdAt", "id" LIMIT 1);
UPDATE "StockLocation" SET "businessId" = (SELECT "id" FROM "Business" ORDER BY "createdAt", "id" LIMIT 1);
UPDATE "StockMovement" SET "businessId" = (SELECT "id" FROM "Business" ORDER BY "createdAt", "id" LIMIT 1);
UPDATE "StockTransfer" SET "businessId" = (SELECT "id" FROM "Business" ORDER BY "createdAt", "id" LIMIT 1);
UPDATE "StockTransferItem" SET "businessId" = (SELECT "id" FROM "Business" ORDER BY "createdAt", "id" LIMIT 1);
UPDATE "Supplier" SET "businessId" = (SELECT "id" FROM "Business" ORDER BY "createdAt", "id" LIMIT 1);
UPDATE "SupplierInvoice" SET "businessId" = (SELECT "id" FROM "Business" ORDER BY "createdAt", "id" LIMIT 1);
UPDATE "SupplierInvoiceItem" SET "businessId" = (SELECT "id" FROM "Business" ORDER BY "createdAt", "id" LIMIT 1);
UPDATE "SupplierPayment" SET "businessId" = (SELECT "id" FROM "Business" ORDER BY "createdAt", "id" LIMIT 1);
UPDATE "SupplierPaymentAllocation" SET "businessId" = (SELECT "id" FROM "Business" ORDER BY "createdAt", "id" LIMIT 1);
UPDATE "Unit" SET "businessId" = (SELECT "id" FROM "Business" ORDER BY "createdAt", "id" LIMIT 1);

-- From here on every business-owned row must say whose it is. The default
-- reads a setting nothing sets, so an insert that forgets its business fails
-- instead of landing in someone else's.
ALTER TABLE "Category" ALTER COLUMN "businessId" SET NOT NULL, ALTER COLUMN "businessId" SET DEFAULT current_setting('app.business_id'::text);
ALTER TABLE "Customer" ALTER COLUMN "businessId" SET NOT NULL, ALTER COLUMN "businessId" SET DEFAULT current_setting('app.business_id'::text);
ALTER TABLE "File" ALTER COLUMN "businessId" SET NOT NULL, ALTER COLUMN "businessId" SET DEFAULT current_setting('app.business_id'::text);
ALTER TABLE "GoodsReceipt" ALTER COLUMN "businessId" SET NOT NULL, ALTER COLUMN "businessId" SET DEFAULT current_setting('app.business_id'::text);
ALTER TABLE "GoodsReceiptItem" ALTER COLUMN "businessId" SET NOT NULL, ALTER COLUMN "businessId" SET DEFAULT current_setting('app.business_id'::text);
ALTER TABLE "Modifier" ALTER COLUMN "businessId" SET NOT NULL, ALTER COLUMN "businessId" SET DEFAULT current_setting('app.business_id'::text);
ALTER TABLE "ModifierGroup" ALTER COLUMN "businessId" SET NOT NULL, ALTER COLUMN "businessId" SET DEFAULT current_setting('app.business_id'::text);
ALTER TABLE "Notification" ALTER COLUMN "businessId" SET NOT NULL, ALTER COLUMN "businessId" SET DEFAULT current_setting('app.business_id'::text);
ALTER TABLE "NotificationRead" ALTER COLUMN "businessId" SET NOT NULL, ALTER COLUMN "businessId" SET DEFAULT current_setting('app.business_id'::text);
ALTER TABLE "Payment" ALTER COLUMN "businessId" SET NOT NULL, ALTER COLUMN "businessId" SET DEFAULT current_setting('app.business_id'::text);
ALTER TABLE "Product" ALTER COLUMN "businessId" SET NOT NULL, ALTER COLUMN "businessId" SET DEFAULT current_setting('app.business_id'::text);
ALTER TABLE "ProductModifierGroup" ALTER COLUMN "businessId" SET NOT NULL, ALTER COLUMN "businessId" SET DEFAULT current_setting('app.business_id'::text);
ALTER TABLE "ProductVariant" ALTER COLUMN "businessId" SET NOT NULL, ALTER COLUMN "businessId" SET DEFAULT current_setting('app.business_id'::text);
ALTER TABLE "PurchaseOrder" ALTER COLUMN "businessId" SET NOT NULL, ALTER COLUMN "businessId" SET DEFAULT current_setting('app.business_id'::text);
ALTER TABLE "PurchaseOrderItem" ALTER COLUMN "businessId" SET NOT NULL, ALTER COLUMN "businessId" SET DEFAULT current_setting('app.business_id'::text);
ALTER TABLE "PurchaseReturn" ALTER COLUMN "businessId" SET NOT NULL, ALTER COLUMN "businessId" SET DEFAULT current_setting('app.business_id'::text);
ALTER TABLE "PurchaseReturnItem" ALTER COLUMN "businessId" SET NOT NULL, ALTER COLUMN "businessId" SET DEFAULT current_setting('app.business_id'::text);
ALTER TABLE "Refund" ALTER COLUMN "businessId" SET NOT NULL, ALTER COLUMN "businessId" SET DEFAULT current_setting('app.business_id'::text);
ALTER TABLE "RefundItem" ALTER COLUMN "businessId" SET NOT NULL, ALTER COLUMN "businessId" SET DEFAULT current_setting('app.business_id'::text);
ALTER TABLE "Sale" ALTER COLUMN "businessId" SET NOT NULL, ALTER COLUMN "businessId" SET DEFAULT current_setting('app.business_id'::text);
ALTER TABLE "SaleItem" ALTER COLUMN "businessId" SET NOT NULL, ALTER COLUMN "businessId" SET DEFAULT current_setting('app.business_id'::text);
ALTER TABLE "SaleItemModifier" ALTER COLUMN "businessId" SET NOT NULL, ALTER COLUMN "businessId" SET DEFAULT current_setting('app.business_id'::text);
ALTER TABLE "StockLevel" ALTER COLUMN "businessId" SET NOT NULL, ALTER COLUMN "businessId" SET DEFAULT current_setting('app.business_id'::text);
ALTER TABLE "StockLocation" ALTER COLUMN "businessId" SET NOT NULL, ALTER COLUMN "businessId" SET DEFAULT current_setting('app.business_id'::text);
ALTER TABLE "StockMovement" ALTER COLUMN "businessId" SET NOT NULL, ALTER COLUMN "businessId" SET DEFAULT current_setting('app.business_id'::text);
ALTER TABLE "StockTransfer" ALTER COLUMN "businessId" SET NOT NULL, ALTER COLUMN "businessId" SET DEFAULT current_setting('app.business_id'::text);
ALTER TABLE "StockTransferItem" ALTER COLUMN "businessId" SET NOT NULL, ALTER COLUMN "businessId" SET DEFAULT current_setting('app.business_id'::text);
ALTER TABLE "Supplier" ALTER COLUMN "businessId" SET NOT NULL, ALTER COLUMN "businessId" SET DEFAULT current_setting('app.business_id'::text);
ALTER TABLE "SupplierInvoice" ALTER COLUMN "businessId" SET NOT NULL, ALTER COLUMN "businessId" SET DEFAULT current_setting('app.business_id'::text);
ALTER TABLE "SupplierInvoiceItem" ALTER COLUMN "businessId" SET NOT NULL, ALTER COLUMN "businessId" SET DEFAULT current_setting('app.business_id'::text);
ALTER TABLE "SupplierPayment" ALTER COLUMN "businessId" SET NOT NULL, ALTER COLUMN "businessId" SET DEFAULT current_setting('app.business_id'::text);
ALTER TABLE "SupplierPaymentAllocation" ALTER COLUMN "businessId" SET NOT NULL, ALTER COLUMN "businessId" SET DEFAULT current_setting('app.business_id'::text);
ALTER TABLE "Unit" ALTER COLUMN "businessId" SET NOT NULL, ALTER COLUMN "businessId" SET DEFAULT current_setting('app.business_id'::text);

-- CreateIndex
CREATE UNIQUE INDEX "Category_businessId_name_key" ON "Category"("businessId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "Customer_businessId_phone_key" ON "Customer"("businessId", "phone");

-- CreateIndex
CREATE UNIQUE INDEX "Customer_businessId_email_key" ON "Customer"("businessId", "email");

-- CreateIndex
CREATE INDEX "File_businessId_idx" ON "File"("businessId");

-- CreateIndex
CREATE UNIQUE INDEX "GoodsReceipt_businessId_number_key" ON "GoodsReceipt"("businessId", "number");

-- CreateIndex
CREATE INDEX "GoodsReceiptItem_businessId_idx" ON "GoodsReceiptItem"("businessId");

-- CreateIndex
CREATE INDEX "Modifier_businessId_idx" ON "Modifier"("businessId");

-- CreateIndex
CREATE INDEX "ModifierGroup_businessId_idx" ON "ModifierGroup"("businessId");

-- CreateIndex
CREATE INDEX "Notification_businessId_idx" ON "Notification"("businessId");

-- CreateIndex
CREATE INDEX "NotificationRead_businessId_idx" ON "NotificationRead"("businessId");

-- CreateIndex
CREATE INDEX "Payment_businessId_idx" ON "Payment"("businessId");

-- CreateIndex
CREATE INDEX "Product_businessId_idx" ON "Product"("businessId");

-- CreateIndex
CREATE INDEX "ProductModifierGroup_businessId_idx" ON "ProductModifierGroup"("businessId");

-- CreateIndex
CREATE UNIQUE INDEX "ProductVariant_businessId_sku_key" ON "ProductVariant"("businessId", "sku");

-- CreateIndex
CREATE UNIQUE INDEX "ProductVariant_businessId_barcode_key" ON "ProductVariant"("businessId", "barcode");

-- CreateIndex
CREATE UNIQUE INDEX "PurchaseOrder_businessId_number_key" ON "PurchaseOrder"("businessId", "number");

-- CreateIndex
CREATE INDEX "PurchaseOrderItem_businessId_idx" ON "PurchaseOrderItem"("businessId");

-- CreateIndex
CREATE UNIQUE INDEX "PurchaseReturn_businessId_number_key" ON "PurchaseReturn"("businessId", "number");

-- CreateIndex
CREATE INDEX "PurchaseReturnItem_businessId_idx" ON "PurchaseReturnItem"("businessId");

-- CreateIndex
CREATE INDEX "Refund_businessId_idx" ON "Refund"("businessId");

-- CreateIndex
CREATE INDEX "RefundItem_businessId_idx" ON "RefundItem"("businessId");

-- CreateIndex
CREATE INDEX "Sale_businessId_createdAt_idx" ON "Sale"("businessId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "Sale_businessId_receiptNo_key" ON "Sale"("businessId", "receiptNo");

-- CreateIndex
CREATE UNIQUE INDEX "Sale_businessId_clientRequestId_key" ON "Sale"("businessId", "clientRequestId");

-- CreateIndex
CREATE INDEX "SaleItem_businessId_idx" ON "SaleItem"("businessId");

-- CreateIndex
CREATE INDEX "SaleItemModifier_businessId_idx" ON "SaleItemModifier"("businessId");

-- CreateIndex
CREATE INDEX "StockLevel_businessId_idx" ON "StockLevel"("businessId");

-- CreateIndex
CREATE UNIQUE INDEX "StockLocation_businessId_name_key" ON "StockLocation"("businessId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "StockLocation_businessId_code_key" ON "StockLocation"("businessId", "code");

-- CreateIndex
CREATE UNIQUE INDEX "StockLocation_one_default_per_business" ON "StockLocation"("businessId") WHERE ("isDefault");

-- CreateIndex
CREATE INDEX "StockMovement_businessId_createdAt_idx" ON "StockMovement"("businessId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "StockTransfer_businessId_number_key" ON "StockTransfer"("businessId", "number");

-- CreateIndex
CREATE INDEX "StockTransferItem_businessId_idx" ON "StockTransferItem"("businessId");

-- CreateIndex
CREATE UNIQUE INDEX "Supplier_businessId_code_key" ON "Supplier"("businessId", "code");

-- CreateIndex
CREATE INDEX "SupplierInvoice_businessId_idx" ON "SupplierInvoice"("businessId");

-- CreateIndex
CREATE INDEX "SupplierInvoiceItem_businessId_idx" ON "SupplierInvoiceItem"("businessId");

-- CreateIndex
CREATE UNIQUE INDEX "SupplierPayment_businessId_number_key" ON "SupplierPayment"("businessId", "number");

-- CreateIndex
CREATE INDEX "SupplierPaymentAllocation_businessId_idx" ON "SupplierPaymentAllocation"("businessId");

-- CreateIndex
CREATE UNIQUE INDEX "Unit_businessId_name_key" ON "Unit"("businessId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "Unit_businessId_symbol_key" ON "Unit"("businessId", "symbol");

-- AddForeignKey
ALTER TABLE "BusinessCounter" ADD CONSTRAINT "BusinessCounter_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "File" ADD CONSTRAINT "File_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Unit" ADD CONSTRAINT "Unit_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Category" ADD CONSTRAINT "Category_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Product" ADD CONSTRAINT "Product_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductVariant" ADD CONSTRAINT "ProductVariant_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ModifierGroup" ADD CONSTRAINT "ModifierGroup_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Modifier" ADD CONSTRAINT "Modifier_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductModifierGroup" ADD CONSTRAINT "ProductModifierGroup_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StockLocation" ADD CONSTRAINT "StockLocation_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StockLevel" ADD CONSTRAINT "StockLevel_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StockMovement" ADD CONSTRAINT "StockMovement_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StockTransfer" ADD CONSTRAINT "StockTransfer_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StockTransferItem" ADD CONSTRAINT "StockTransferItem_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseOrder" ADD CONSTRAINT "PurchaseOrder_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseOrderItem" ADD CONSTRAINT "PurchaseOrderItem_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GoodsReceipt" ADD CONSTRAINT "GoodsReceipt_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GoodsReceiptItem" ADD CONSTRAINT "GoodsReceiptItem_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupplierInvoice" ADD CONSTRAINT "SupplierInvoice_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupplierInvoiceItem" ADD CONSTRAINT "SupplierInvoiceItem_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupplierPayment" ADD CONSTRAINT "SupplierPayment_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupplierPaymentAllocation" ADD CONSTRAINT "SupplierPaymentAllocation_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseReturn" ADD CONSTRAINT "PurchaseReturn_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseReturnItem" ADD CONSTRAINT "PurchaseReturnItem_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Sale" ADD CONSTRAINT "Sale_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SaleItem" ADD CONSTRAINT "SaleItem_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SaleItemModifier" ADD CONSTRAINT "SaleItemModifier_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Refund" ADD CONSTRAINT "Refund_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RefundItem" ADD CONSTRAINT "RefundItem_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Supplier" ADD CONSTRAINT "Supplier_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Customer" ADD CONSTRAINT "Customer_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "NotificationRead" ADD CONSTRAINT "NotificationRead_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ─── Counters ────────────────────────────────────────────────────────────────

-- Each business numbers its documents from 1. The first business carries on
-- after its highest existing number, so no number repeats.
INSERT INTO "BusinessCounter" ("businessId", "kind", "next")
SELECT b."id", c."kind"::"CounterKind", c."next"
FROM "Business" b
CROSS JOIN LATERAL (
    SELECT 'RECEIPT' AS "kind", COALESCE((SELECT MAX("receiptNo") FROM "Sale" WHERE "businessId" = b."id"), 0) + 1 AS "next"
    UNION ALL
    SELECT 'STOCK_TRANSFER' AS "kind", COALESCE((SELECT MAX("number") FROM "StockTransfer" WHERE "businessId" = b."id"), 0) + 1 AS "next"
    UNION ALL
    SELECT 'PURCHASE_ORDER' AS "kind", COALESCE((SELECT MAX("number") FROM "PurchaseOrder" WHERE "businessId" = b."id"), 0) + 1 AS "next"
    UNION ALL
    SELECT 'GOODS_RECEIPT' AS "kind", COALESCE((SELECT MAX("number") FROM "GoodsReceipt" WHERE "businessId" = b."id"), 0) + 1 AS "next"
    UNION ALL
    SELECT 'SUPPLIER_PAYMENT' AS "kind", COALESCE((SELECT MAX("number") FROM "SupplierPayment" WHERE "businessId" = b."id"), 0) + 1 AS "next"
    UNION ALL
    SELECT 'PURCHASE_RETURN' AS "kind", COALESCE((SELECT MAX("number") FROM "PurchaseReturn" WHERE "businessId" = b."id"), 0) + 1 AS "next"
) c;
