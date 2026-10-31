-- AlterEnum
ALTER TYPE "FilePurpose" ADD VALUE 'STORE_LOGO';

-- AlterTable
ALTER TABLE "StoreProfile" ADD COLUMN     "logoFileId" TEXT,
ADD COLUMN     "receiptHeader" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "StoreProfile_logoFileId_key" ON "StoreProfile"("logoFileId");

-- AddForeignKey
ALTER TABLE "StoreProfile" ADD CONSTRAINT "StoreProfile_logoFileId_fkey" FOREIGN KEY ("logoFileId") REFERENCES "File"("id") ON DELETE SET NULL ON UPDATE CASCADE;

