import StoreProfileRepo, { StoreProfileFields } from "../repositories/store-profile.repository";
import StorageUtil from "../utils/storage.util";
import FileService from "./file.service";
import { ALLOW_NEGATIVE_STOCK, VAT_REGISTERED } from "../config";

type StoredProfile = NonNullable<Awaited<ReturnType<typeof StoreProfileRepo.find>>>;

/** What PUT /store takes. A missing `logoFileId` keeps the logo; null removes it. */
export type StoreInput = Omit<StoreProfileFields, "logoFileId"> & { logoFileId?: string | null };

// What receipts show until an admin (or the seed) fills in the real details.
const DEFAULT_STORE = {
  name: "My Store",
  address: null,
  tin: null,
  phone: null,
  receiptHeader: null,
  receiptFooter: null,
  logoFileId: null,
  logoUrl: null,
};
const LOGO = { what: "logo", inUse: "That image is already used elsewhere. Upload the logo again." };

/**
 * Store-wide settings: the store's details (in the database, edited by
 * admins) and the switches that come from the environment.
 */
export default class SettingsService {
  static async get() {
    return {
      allowNegativeStock: ALLOW_NEGATIVE_STOCK,
      vatRegistered: VAT_REGISTERED,
      store: await this.store(),
    };
  }

  static async updateStore(input: StoreInput) {
    const existing = await StoreProfileRepo.find();
    const logoFileId = input.logoFileId === undefined ? (existing?.logoFileId ?? null) : input.logoFileId;
    if (logoFileId && logoFileId !== existing?.logoFileId) await FileService.claim(logoFileId, "STORE_LOGO", LOGO);

    const saved = await StoreProfileRepo.upsert({ ...input, logoFileId });

    // Only once the save is committed: a replaced or removed logo is no longer needed.
    if (existing?.logoFile && existing.logoFile.id !== logoFileId) await FileService.remove(existing.logoFile, "settings");
    return this.toStore(saved);
  }

  private static async store() {
    const profile = await StoreProfileRepo.find();
    return profile ? this.toStore(profile) : DEFAULT_STORE;
  }

  private static toStore(profile: StoredProfile) {
    return {
      name: profile.name,
      address: profile.address,
      tin: profile.tin,
      phone: profile.phone,
      receiptHeader: profile.receiptHeader,
      receiptFooter: profile.receiptFooter,
      // The id is what a PUT sends back to keep the logo; the URL is for showing and printing it.
      logoFileId: profile.logoFileId,
      logoUrl: profile.logoFile && StorageUtil.publicUrl(profile.logoFile.key),
    };
  }
}
