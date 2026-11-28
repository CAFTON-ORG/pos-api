import crypto from "crypto";
import FileRepo from "../repositories/file.repository";
import StorageUtil from "../utils/storage.util";
import ApiError from "../utils/api-error.util";
import TenantContext from "../utils/tenant-context";
import type { FilePurpose } from "../generated/prisma/client";

// Product photos and the store logo take the same kinds of image.
export const PRODUCT_IMAGE_TYPES: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};
export const MAX_PRODUCT_IMAGE_BYTES = 2 * 1024 * 1024;

// Long enough to upload 2 MB on a slow connection, short enough that a leaked URL is useless.
const UPLOAD_URL_TTL_SECONDS = 5 * 60;

// Each business under its own prefix in the bucket (b/<businessId>/), and each
// purpose under its own prefix there. Files uploaded before pos-api#60 keep
// their old keys: the File row's key is the truth.
const PREFIX: Record<FilePurpose, string> = { PRODUCT_IMAGE: "products", STORE_LOGO: "store" };

export const STORAGE_OFF = "Photo storage isn't set up yet.";

export default class UploadService {
  /**
   * Records a PENDING File and returns a presigned URL the browser PUTs the
   * file to directly — image bytes never pass through this API. Whatever uses
   * it (a product, the store's logo) is then saved with the returned `fileId`.
   */
  static async presignImage(purpose: FilePurpose, uploadedById: string, contentType: string, size: number) {
    if (!StorageUtil.isConfigured()) throw new ApiError(503, STORAGE_OFF);

    const key = `b/${TenantContext.businessId()}/${PREFIX[purpose]}/${crypto.randomUUID()}.${PRODUCT_IMAGE_TYPES[contentType]}`;
    const file = await FileRepo.create({ key, purpose, contentType, size, uploadedById });
    const uploadUrl = await StorageUtil.presignPut(key, contentType, size, UPLOAD_URL_TTL_SECONDS);
    return { fileId: file.id, uploadUrl, publicUrl: StorageUtil.publicUrl(key), expiresIn: UPLOAD_URL_TTL_SECONDS };
  }
}
