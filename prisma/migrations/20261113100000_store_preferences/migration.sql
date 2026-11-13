-- CreateEnum
CREATE TYPE "DefaultReturnDisposition" AS ENUM ('RESTOCK', 'ASK');

-- AlterTable
ALTER TABLE "StoreProfile" ADD COLUMN     "allowOverReceive" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "defaultLowStockThreshold" DECIMAL(12,3),
ADD COLUMN     "defaultPaymentTermsDays" INTEGER,
ADD COLUMN     "defaultReceivingLocationId" TEXT,
ADD COLUMN     "defaultReturnDisposition" "DefaultReturnDisposition" NOT NULL DEFAULT 'RESTOCK',
ADD COLUMN     "preferencesUpdatedAt" TIMESTAMP(3),
ADD COLUMN     "preferencesUpdatedById" TEXT,
ADD COLUMN     "slowMoverDays" INTEGER NOT NULL DEFAULT 30;

-- AddForeignKey
ALTER TABLE "StoreProfile" ADD CONSTRAINT "StoreProfile_preferencesUpdatedById_fkey" FOREIGN KEY ("preferencesUpdatedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StoreProfile" ADD CONSTRAINT "StoreProfile_defaultReceivingLocationId_fkey" FOREIGN KEY ("defaultReceivingLocationId") REFERENCES "StockLocation"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- Preferences stay in range whatever writes them.
ALTER TABLE "StoreProfile" ADD CONSTRAINT "StoreProfile_preferences_range" CHECK (
  ("defaultPaymentTermsDays" IS NULL OR "defaultPaymentTermsDays" BETWEEN 0 AND 365)
  AND "slowMoverDays" BETWEEN 1 AND 365
  AND ("defaultLowStockThreshold" IS NULL OR "defaultLowStockThreshold" >= 0)
);
