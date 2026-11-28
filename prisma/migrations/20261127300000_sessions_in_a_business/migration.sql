-- Requests run inside a business (pos-api#56): a refresh session remembers
-- which business it works in, and each business has its own store profile
-- row (no longer the single row id 1).

-- AlterTable
CREATE SEQUENCE storeprofile_id_seq;
ALTER TABLE "StoreProfile" ALTER COLUMN "id" SET DEFAULT nextval('storeprofile_id_seq');
ALTER SEQUENCE storeprofile_id_seq OWNED BY "StoreProfile"."id";
-- The existing row is id 1: carry on after it.
SELECT setval('storeprofile_id_seq', COALESCE((SELECT MAX("id") FROM "StoreProfile"), 0) + 1, false);

-- AlterTable
ALTER TABLE "UserSession" ADD COLUMN     "businessId" TEXT;

-- Sessions open now were working in the user's business.
UPDATE "UserSession" s SET "businessId" = u."lastBusinessId" FROM "User" u WHERE u."id" = s."userId";

-- AddForeignKey
ALTER TABLE "UserSession" ADD CONSTRAINT "UserSession_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;
