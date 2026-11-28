-- Businesses (tenants) and memberships (pos-api#54). The store this database
-- already holds becomes the first business: its profile, every user (with
-- their role, status, permissions and locations) and where they land after
-- signing in. Nothing else changes yet: catalog, stock, sales and the rest get
-- their business in pos-api#55.

-- CreateEnum
CREATE TYPE "BusinessStatus" AS ENUM ('ACTIVE', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "MembershipRole" AS ENUM ('OWNER', 'ADMIN', 'EMPLOYEE');

-- CreateEnum
CREATE TYPE "MembershipStatus" AS ENUM ('INVITED', 'ACTIVE', 'DISABLED');

-- CreateTable
CREATE TABLE "Business" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "status" "BusinessStatus" NOT NULL DEFAULT 'ACTIVE',
    "timezone" TEXT NOT NULL DEFAULT 'Asia/Manila',
    "currency" TEXT NOT NULL DEFAULT 'PHP',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "Business_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Membership" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "role" "MembershipRole" NOT NULL DEFAULT 'EMPLOYEE',
    "status" "MembershipStatus" NOT NULL DEFAULT 'INVITED',
    "permissions" "Permission"[] DEFAULT ARRAY[]::"Permission"[],
    "lastActiveAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Membership_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MembershipLocation" (
    "membershipId" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MembershipLocation_pkey" PRIMARY KEY ("membershipId","locationId")
);

-- AlterTable: nullable until the backfill below fills it.
ALTER TABLE "StoreProfile" ADD COLUMN     "businessId" TEXT;

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "lastBusinessId" TEXT;

-- ─── Backfill ────────────────────────────────────────────────────────────────

-- 1. The first business, named after the store profile ("My Store" without
--    one). Only when there is something to put in it: a fresh database stays
--    empty and the seed creates the first business.
INSERT INTO "Business" ("id", "name", "slug", "createdAt", "updatedAt")
SELECT
    gen_random_uuid()::text,
    n."name",
    -- Same as slugify() in src/repositories/business.repository.ts: accents
    -- dropped ("Kapé" → "kape"), anything else that isn't a-z/0-9 → "-".
    COALESCE(NULLIF(btrim(left(btrim(regexp_replace(
        translate(lower(n."name"), 'áàâäãåéèêëíìîïóòôöõúùûüñç', 'aaaaaaeeeeiiiiooooouuuunc'),
        '[^a-z0-9]+', '-', 'g'), '-'), 48), '-'), ''), 'business'),
    COALESCE((SELECT min("createdAt") FROM "User"), CURRENT_TIMESTAMP),
    CURRENT_TIMESTAMP
FROM (
    SELECT COALESCE((SELECT NULLIF(btrim(sp."name"), '') FROM "StoreProfile" sp ORDER BY sp."id" LIMIT 1), 'My Store') AS "name"
) n
WHERE EXISTS (SELECT 1 FROM "StoreProfile") OR EXISTS (SELECT 1 FROM "User");

-- 2. Every user becomes a member, keeping their status and permissions. The
--    owner is the oldest admin, preferring one who can sign in (ACTIVE, then
--    INVITED); other admins stay ADMIN and employees stay EMPLOYEE.
WITH b AS (
    SELECT "id" FROM "Business" LIMIT 1
), owner AS (
    SELECT u."id"
    FROM "User" u
    WHERE u."role" = 'ADMIN'
    ORDER BY CASE u."status" WHEN 'ACTIVE' THEN 0 WHEN 'INVITED' THEN 1 ELSE 2 END, u."createdAt", u."id"
    LIMIT 1
)
INSERT INTO "Membership" ("id", "userId", "businessId", "role", "status", "permissions", "lastActiveAt", "createdAt", "updatedAt")
SELECT
    gen_random_uuid()::text,
    u."id",
    b."id",
    (CASE
        WHEN u."id" = (SELECT "id" FROM owner) THEN 'OWNER'
        WHEN u."role" = 'ADMIN' THEN 'ADMIN'
        ELSE 'EMPLOYEE'
    END)::"MembershipRole",
    u."status"::text::"MembershipStatus",
    COALESCE(u."permissions", ARRAY[]::"Permission"[]),
    u."lastLoginAt",
    u."createdAt",
    CURRENT_TIMESTAMP
FROM "User" u
CROSS JOIN b;

-- 3. Employees keep the locations they were assigned.
INSERT INTO "MembershipLocation" ("membershipId", "locationId", "createdAt")
SELECT m."id", ul."locationId", ul."createdAt"
FROM "UserLocation" ul
JOIN "Membership" m ON m."userId" = ul."userId";

-- 4. Everyone lands in the first business after signing in.
UPDATE "User" SET "lastBusinessId" = (SELECT "id" FROM "Business" LIMIT 1);

-- 5. The store profile belongs to the first business.
UPDATE "StoreProfile" SET "businessId" = (SELECT "id" FROM "Business" LIMIT 1);

ALTER TABLE "StoreProfile" ALTER COLUMN "businessId" SET NOT NULL;

-- ─── Indexes and keys ───────────────────────────────────────────────────────

-- CreateIndex
CREATE UNIQUE INDEX "Business_slug_key" ON "Business"("slug");

-- CreateIndex
CREATE INDEX "Membership_businessId_idx" ON "Membership"("businessId");

-- CreateIndex
CREATE UNIQUE INDEX "Membership_userId_businessId_key" ON "Membership"("userId", "businessId");

-- CreateIndex: exactly one owner per business.
CREATE UNIQUE INDEX "Membership_one_owner_per_business" ON "Membership"("businessId") WHERE (role = 'OWNER');

-- CreateIndex
CREATE INDEX "MembershipLocation_locationId_idx" ON "MembershipLocation"("locationId");

-- CreateIndex
CREATE UNIQUE INDEX "StoreProfile_businessId_key" ON "StoreProfile"("businessId");

-- AddForeignKey
ALTER TABLE "Membership" ADD CONSTRAINT "Membership_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Membership" ADD CONSTRAINT "Membership_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MembershipLocation" ADD CONSTRAINT "MembershipLocation_membershipId_fkey" FOREIGN KEY ("membershipId") REFERENCES "Membership"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MembershipLocation" ADD CONSTRAINT "MembershipLocation_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "StockLocation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "User" ADD CONSTRAINT "User_lastBusinessId_fkey" FOREIGN KEY ("lastBusinessId") REFERENCES "Business"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StoreProfile" ADD CONSTRAINT "StoreProfile_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;
