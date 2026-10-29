-- CreateEnum
CREATE TYPE "Permission" AS ENUM ('INVENTORY_VIEW', 'INVENTORY_RESTOCK', 'INVENTORY_ADJUST', 'COST_VIEW');

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "permissions" "Permission"[] DEFAULT ARRAY[]::"Permission"[];
