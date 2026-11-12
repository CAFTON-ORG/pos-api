import StoreProfileRepo, {
  type StoreProfileFields,
  type StoreSetupFields,
} from "../repositories/store-profile.repository";
import StorageUtil from "../utils/storage.util";
import ApiError from "../utils/api-error.util";
import FileService from "./file.service";
import NotificationService from "./notification.service";

type StoredProfile = NonNullable<Awaited<ReturnType<typeof StoreProfileRepo.find>>>;
type Db = Parameters<typeof StoreProfileRepo.findSetup>[0];

/**
 * What PATCH /store takes: any of the details. One left out keeps what's
 * saved; null (or blank, in the controller) clears it; a null `logoFileId`
 * removes the logo. `expectedUpdatedAt` is when the editor's copy was saved
 * (null: never): a save made from an older copy is refused.
 */
export type StoreInput = Partial<StoreProfileFields> & { expectedUpdatedAt?: string | null };

// What receipts show until an admin (or the seed) fills in the real details. No BIR details printed.
const DEFAULT_DETAILS: StoreProfileFields = {
  name: "My Store",
  address: null,
  tin: null,
  phone: null,
  receiptHeader: null,
  receiptFooter: null,
  logoFileId: null,
  invoiceTitle: null,
  machineId: null,
  serialNo: null,
  ptuNo: null,
  ptuDateIssued: null,
  providerDetails: null,
  invoiceNotice: null,
  showZeroRated: true,
};
const DETAIL_FIELDS = Object.keys(DEFAULT_DETAILS) as (keyof StoreProfileFields)[];

// How a new store sells until an admin says otherwise.
const DEFAULT_SETUP: StoreSetupFields = { vatRegistered: false, allowNegativeStock: false };

const LOGO = { what: "logo", inUse: "That image is already used elsewhere. Upload the logo again." };
export const STALE_DETAILS = "Someone else changed the store's details. Reload to see their changes.";

/**
 * Store-wide settings, all in the database and changed by admins: the store's
 * details (printed on receipts) and its setup (how it sells).
 */
export default class SettingsService {
  static async get() {
    const profile = await StoreProfileRepo.find();
    return {
      ...(profile ? this.toSetup(profile) : { ...DEFAULT_SETUP, setupUpdatedAt: null, setupUpdatedBy: null }),
      store: profile ? this.toStore(profile) : this.defaultStore(),
    };
  }

  /**
   * How the store sells right now. Checkout and stock changes read it once at
   * their start and use that for the whole operation, so one flipped mid-way
   * doesn't split a sale between two rules.
   */
  static async setup(db?: Db): Promise<StoreSetupFields> {
    return (await StoreProfileRepo.findSetup(db)) ?? DEFAULT_SETUP;
  }

  static async updateSetup(userId: string, input: Partial<StoreSetupFields>) {
    const before = await this.setup();
    const saved = await StoreProfileRepo.saveSetup(input, userId);

    // How the store sells changed: tell the other admins, in words.
    const changes: string[] = [];
    if (input.vatRegistered !== undefined && input.vatRegistered !== before.vatRegistered) {
      changes.push(input.vatRegistered ? "Sales are now recorded as VAT-registered." : "Sales are no longer VAT-registered.");
    }
    if (input.allowNegativeStock !== undefined && input.allowNegativeStock !== before.allowNegativeStock) {
      changes.push(
        input.allowNegativeStock ? "Stock may now go below zero." : "Stock can no longer go below zero without an admin.",
      );
    }
    await NotificationService.onStoreSetupChanged(changes, userId);
    return this.toSetup(saved);
  }

  static async updateStore(userId: string, input: StoreInput) {
    const existing = await StoreProfileRepo.find();
    if (input.expectedUpdatedAt !== undefined) {
      const saved = existing?.detailsUpdatedAt?.toISOString() ?? null;
      if (saved !== input.expectedUpdatedAt) throw new ApiError(409, STALE_DETAILS);
    }
    if (!existing && !input.name) throw new ApiError(400, "The store needs a name.");

    // Anything left out keeps what's saved (or the default, the first time).
    const kept = existing ?? DEFAULT_DETAILS;
    const details = Object.fromEntries(
      DETAIL_FIELDS.map((key) => [key, input[key] !== undefined ? input[key] : kept[key]]),
    ) as StoreProfileFields;

    const { logoFileId } = details;
    if (logoFileId && logoFileId !== existing?.logoFileId) await FileService.claim(logoFileId, "STORE_LOGO", LOGO);

    const saved = await StoreProfileRepo.saveDetails(details, userId);

    // Only once the save is committed: a replaced or removed logo is no longer needed.
    if (existing?.logoFile && existing.logoFile.id !== logoFileId) await FileService.remove(existing.logoFile, "settings");
    return this.toStore(saved);
  }

  private static defaultStore() {
    return { ...DEFAULT_DETAILS, logoUrl: null, updatedAt: null, updatedBy: null };
  }

  private static toSetup(profile: StoredProfile) {
    return {
      vatRegistered: profile.vatRegistered,
      allowNegativeStock: profile.allowNegativeStock,
      setupUpdatedAt: profile.setupUpdatedAt,
      setupUpdatedBy: profile.setupUpdatedBy,
    };
  }

  private static toStore(profile: StoredProfile) {
    return {
      name: profile.name,
      address: profile.address,
      tin: profile.tin,
      phone: profile.phone,
      receiptHeader: profile.receiptHeader,
      receiptFooter: profile.receiptFooter,
      // The id is what a save sends back to keep the logo; the URL is for showing and printing it.
      logoFileId: profile.logoFileId,
      logoUrl: profile.logoFile && StorageUtil.publicUrl(profile.logoFile.key),
      invoiceTitle: profile.invoiceTitle,
      machineId: profile.machineId,
      serialNo: profile.serialNo,
      ptuNo: profile.ptuNo,
      ptuDateIssued: profile.ptuDateIssued,
      providerDetails: profile.providerDetails,
      invoiceNotice: profile.invoiceNotice,
      showZeroRated: profile.showZeroRated,
      // When the details were last saved, and by whom: shown in Settings, and sent back as expectedUpdatedAt.
      updatedAt: profile.detailsUpdatedAt,
      updatedBy: profile.updatedBy,
    };
  }
}

