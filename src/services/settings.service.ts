import StoreProfileRepo, { StoreProfileFields } from "../repositories/store-profile.repository";
import { ALLOW_NEGATIVE_STOCK, VAT_REGISTERED } from "../config";

// What receipts show until an admin (or the seed) fills in the real details.
const DEFAULT_STORE: StoreProfileFields = { name: "My Store", address: null, tin: null, phone: null, receiptFooter: null };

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

  static async updateStore(input: StoreProfileFields) {
    const saved = await StoreProfileRepo.upsert(input);
    return this.toStore(saved);
  }

  private static async store() {
    const profile = await StoreProfileRepo.find();
    return profile ? this.toStore(profile) : DEFAULT_STORE;
  }

  private static toStore(profile: StoreProfileFields): StoreProfileFields {
    return {
      name: profile.name,
      address: profile.address,
      tin: profile.tin,
      phone: profile.phone,
      receiptFooter: profile.receiptFooter,
    };
  }
}
