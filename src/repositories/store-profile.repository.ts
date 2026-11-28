import prisma from "../utils/prisma";
import type { DefaultReturnDisposition, Prisma } from "../generated/prisma/client";
import TenantContext from "../utils/tenant-context";

type Db = Prisma.TransactionClient | typeof prisma;

/** The store's details, as printed on receipts. */
export type StoreProfileFields = {
  name: string;
  address: string | null;
  tin: string | null;
  phone: string | null;
  receiptHeader: string | null;
  receiptFooter: string | null;
  logoFileId: string | null;
  invoiceTitle: string | null;
  machineId: string | null;
  serialNo: string | null;
  ptuNo: string | null;
  ptuDateIssued: string | null;
  providerDetails: string | null;
  invoiceNotice: string | null;
  showZeroRated: boolean;
};

/** How the store sells: changed by admins in Settings. */
export type StoreSetupFields = { vatRegistered: boolean; allowNegativeStock: boolean };

/** Purchasing & inventory preferences: the defaults flows start from. Changed by admins in Settings. */
export type StorePreferenceFields = {
  defaultPaymentTermsDays: number | null;
  defaultReceivingLocationId: string | null;
  allowOverReceive: boolean;
  defaultLowStockThreshold: Prisma.Decimal | null;
  slowMoverDays: number;
  defaultReturnDisposition: DefaultReturnDisposition;
};

const PREFERENCES = {
  defaultPaymentTermsDays: true,
  defaultReceivingLocationId: true,
  allowOverReceive: true,
  defaultLowStockThreshold: true,
  slowMoverDays: true,
  defaultReturnDisposition: true,
} as const;

// Each business has one profile row: the current business's (see TenantContext).
const mine = () => ({ businessId: TenantContext.businessId() });
// The row is created by whichever is saved first, details or setup; a setup saved first needs a name.
const PLACEHOLDER_NAME = "My Store";
const include = {
  // The logo's File, for its URL and to delete it when it's replaced.
  logoFile: { select: { id: true, key: true } },
  updatedBy: { select: { id: true, name: true } },
  setupUpdatedBy: { select: { id: true, name: true } },
  preferencesUpdatedBy: { select: { id: true, name: true } },
  defaultReceivingLocation: { select: { id: true, name: true, status: true } },
} as const;

export default class StoreProfileRepo {
  static async find(db: Db = prisma) {
    return db.storeProfile.findUnique({ where: mine(), include });
  }

  /** Just the setup: read on every checkout and stock change, so kept small. Null before the row exists. */
  static async findSetup(db: Db = prisma): Promise<StoreSetupFields | null> {
    return db.storeProfile.findUnique({
      where: mine(),
      select: { vatRegistered: true, allowNegativeStock: true },
    });
  }

  /** Just the preferences, for the flows that start from them. Null before the row exists. */
  static async findPreferences(db: Db = prisma): Promise<StorePreferenceFields | null> {
    return db.storeProfile.findUnique({ where: mine(), select: PREFERENCES });
  }

  static async savePreferences(data: Partial<StorePreferenceFields>, updatedById: string) {
    const fields = { ...data, preferencesUpdatedById: updatedById, preferencesUpdatedAt: new Date() };
    return prisma.storeProfile.upsert({
      where: mine(),
      create: { name: PLACEHOLDER_NAME, ...fields },
      update: fields,
      include,
    });
  }

  static async saveDetails(data: StoreProfileFields, updatedById: string) {
    const fields = { ...data, updatedById, detailsUpdatedAt: new Date() };
    return prisma.storeProfile.upsert({
      where: mine(),
      create: fields,
      update: fields,
      include,
    });
  }

  static async saveSetup(data: Partial<StoreSetupFields>, updatedById: string) {
    const fields = { ...data, setupUpdatedById: updatedById, setupUpdatedAt: new Date() };
    return prisma.storeProfile.upsert({
      where: mine(),
      create: { name: PLACEHOLDER_NAME, ...fields },
      update: fields,
      include,
    });
  }
}
