import FileRepo from "../repositories/file.repository";
import StorageUtil from "../utils/storage.util";
import ApiError from "../utils/api-error.util";
import logger from "../utils/logger";
import { STORAGE_OFF } from "./upload.service";
import type { FilePurpose } from "../generated/prisma/client";

/**
 * Uploaded images (product photos, the store logo). The browser uploads to
 * storage directly; whatever then uses the File claims it here, and drops it
 * here when it's replaced or removed.
 */
export default class FileService {
  /**
   * A newly attached image must be a File of this purpose that nothing else
   * uses (the unique links enforce that too), whose upload has finished. The
   * first time it's used, storage is checked once and the File marked UPLOADED.
   */
  static async claim(fileId: string, purpose: FilePurpose, messages: { what: string; inUse: string }) {
    if (!StorageUtil.isConfigured()) throw new ApiError(400, STORAGE_OFF);

    const file = await FileRepo.findById(fileId);
    if (!file || file.purpose !== purpose) throw new ApiError(400, `That ${messages.what} doesn't exist. Upload it again.`);
    // Sharing would let replacing one owner's image delete the other's.
    if (file.product || file.storeLogo) throw new ApiError(400, messages.inUse);

    if (file.status === "PENDING") {
      if (!(await StorageUtil.exists(file.key))) {
        throw new ApiError(400, `The ${messages.what} didn't finish uploading. Please try again.`);
      }
      await FileRepo.markUploaded(file.id);
    }
  }

  /** Removes the object, then its File. Best effort: what fails, the nightly cleanup retries. */
  static async remove(file: { id: string; key: string }, tag: string) {
    if (!StorageUtil.isConfigured()) return;
    try {
      await StorageUtil.delete(file.key);
      await FileRepo.delete(file.id);
    } catch (error) {
      logger.error(`[${tag}] could not delete image ${file.key}: ${(error as Error).message}`);
    }
  }
}
