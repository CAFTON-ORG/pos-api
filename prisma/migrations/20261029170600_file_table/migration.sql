-- CreateEnum
CREATE TYPE "FilePurpose" AS ENUM ('PRODUCT_IMAGE');

-- CreateEnum
CREATE TYPE "FileStatus" AS ENUM ('PENDING', 'UPLOADED');

-- CreateTable
CREATE TABLE "File" (
    "id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "purpose" "FilePurpose" NOT NULL,
    "status" "FileStatus" NOT NULL DEFAULT 'PENDING',
    "contentType" TEXT NOT NULL,
    "size" INTEGER,
    "uploadedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "uploadedAt" TIMESTAMP(3),

    CONSTRAINT "File_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "Product" ADD COLUMN     "imageFileId" TEXT;

-- Data: every photo a product already has becomes a File it links to. Its size
-- wasn't recorded before this table existed (null), and only admins can add
-- product photos, so the first admin stands in as the uploader.
INSERT INTO "File" ("id", "key", "purpose", "status", "contentType", "uploadedById", "createdAt", "uploadedAt")
SELECT
    gen_random_uuid()::text,
    p."imageKey",
    'PRODUCT_IMAGE',
    'UPLOADED',
    CASE lower(substring(p."imageKey" from '\.([A-Za-z]+)$'))
        WHEN 'png' THEN 'image/png'
        WHEN 'webp' THEN 'image/webp'
        ELSE 'image/jpeg'
    END,
    (SELECT u."id" FROM "User" u WHERE u."role" = 'ADMIN' ORDER BY u."createdAt" LIMIT 1),
    p."updatedAt",
    p."updatedAt"
FROM "Product" p
WHERE p."imageKey" IS NOT NULL;

UPDATE "Product" p SET "imageFileId" = f."id" FROM "File" f WHERE f."key" = p."imageKey";

-- AlterTable
ALTER TABLE "Product" DROP COLUMN "imageKey";

-- CreateIndex
CREATE UNIQUE INDEX "File_key_key" ON "File"("key");

-- CreateIndex
CREATE INDEX "File_status_createdAt_idx" ON "File"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "Product_imageFileId_key" ON "Product"("imageFileId");

-- AddForeignKey
ALTER TABLE "File" ADD CONSTRAINT "File_uploadedById_fkey" FOREIGN KEY ("uploadedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Product" ADD CONSTRAINT "Product_imageFileId_fkey" FOREIGN KEY ("imageFileId") REFERENCES "File"("id") ON DELETE SET NULL ON UPDATE CASCADE;
