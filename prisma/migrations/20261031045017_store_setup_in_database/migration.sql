-- Store setup moves out of the environment (VAT_REGISTERED, ALLOW_NEGATIVE_STOCK) into the
-- database, both off. An install that had either turned on in .env: turn it on again in
-- Settings > Store setup after upgrading.

-- AlterTable
ALTER TABLE "StoreProfile" ADD COLUMN     "allowNegativeStock" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "setupUpdatedAt" TIMESTAMP(3),
ADD COLUMN     "setupUpdatedById" TEXT,
ADD COLUMN     "updatedById" TEXT,
ADD COLUMN     "vatRegistered" BOOLEAN NOT NULL DEFAULT false;

-- AddForeignKey
ALTER TABLE "StoreProfile" ADD CONSTRAINT "StoreProfile_updatedById_fkey" FOREIGN KEY ("updatedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StoreProfile" ADD CONSTRAINT "StoreProfile_setupUpdatedById_fkey" FOREIGN KEY ("setupUpdatedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

