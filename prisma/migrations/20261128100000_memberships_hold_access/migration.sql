-- Accounts are identities; memberships hold access (pos-api#57, #59). The
-- role, status and permissions on User, and UserLocation, have been copied to
-- each person's membership since pos-api#54; they go now. Accounts gain
-- emailVerifiedAt for public sign-up.

-- AlterEnum
ALTER TYPE "MembershipStatus" ADD VALUE 'REMOVED';

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "emailVerifiedAt" TIMESTAMP(3);

-- Anyone who has signed in (a password or Google) proved their email then.
UPDATE "User" u SET "emailVerifiedAt" = COALESCE(u."lastLoginAt", u."createdAt")
WHERE EXISTS (SELECT 1 FROM "UserAuth" a WHERE a."userId" = u."id");

-- Last copy, in case an account was made outside any business: it joins the
-- first business with the access it has now.
INSERT INTO "Membership" ("id", "userId", "businessId", "role", "status", "permissions", "lastActiveAt", "createdAt", "updatedAt")
SELECT gen_random_uuid()::text, u."id", b."id",
       u."role"::text::"MembershipRole", u."status"::text::"MembershipStatus",
       COALESCE(u."permissions", ARRAY[]::"Permission"[]), u."lastLoginAt", u."createdAt", CURRENT_TIMESTAMP
FROM "User" u
CROSS JOIN (SELECT "id" FROM "Business" ORDER BY "createdAt", "id" LIMIT 1) b
WHERE NOT EXISTS (SELECT 1 FROM "Membership" m WHERE m."userId" = u."id");

INSERT INTO "MembershipLocation" ("membershipId", "locationId", "createdAt")
SELECT m."id", ul."locationId", ul."createdAt"
FROM "UserLocation" ul
JOIN "StockLocation" l ON l."id" = ul."locationId"
JOIN "Membership" m ON m."userId" = ul."userId" AND m."businessId" = l."businessId"
ON CONFLICT DO NOTHING;

-- DropForeignKey
ALTER TABLE "UserLocation" DROP CONSTRAINT "UserLocation_locationId_fkey";

-- DropForeignKey
ALTER TABLE "UserLocation" DROP CONSTRAINT "UserLocation_userId_fkey";

-- AlterTable
ALTER TABLE "User" DROP COLUMN "permissions",
DROP COLUMN "role",
DROP COLUMN "status";

-- DropTable
DROP TABLE "UserLocation";

-- DropEnum
DROP TYPE "UserStatus";
