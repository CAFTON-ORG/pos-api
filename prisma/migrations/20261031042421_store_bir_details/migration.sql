-- AlterTable
ALTER TABLE "StoreProfile" ADD COLUMN     "invoiceNotice" TEXT,
ADD COLUMN     "invoiceTitle" TEXT,
ADD COLUMN     "machineId" TEXT,
ADD COLUMN     "providerDetails" TEXT,
ADD COLUMN     "ptuDateIssued" TEXT,
ADD COLUMN     "ptuNo" TEXT,
ADD COLUMN     "serialNo" TEXT,
ADD COLUMN     "showZeroRated" BOOLEAN NOT NULL DEFAULT true;

