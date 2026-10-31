-- AlterTable
ALTER TABLE "Product" ADD COLUMN     "pinnedOrder" INTEGER;

-- CreateIndex
CREATE INDEX "Product_pinnedOrder_idx" ON "Product"("pinnedOrder");
