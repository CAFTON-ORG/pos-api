import FileRepo from "../repositories/file.repository";
import StorageUtil from "../utils/storage.util";
import logger from "../utils/logger";

// Older than this and still unused: the upload was abandoned (the form was
// closed, or the save failed), or a delete after a photo change didn't go through.
const GRACE_MS = 24 * 60 * 60 * 1000;
const BATCH = 100;

/**
 * Deletes Files nothing uses — the stored object, then its row — a batch at
 * a time. It moves forward by id, so files whose delete fails (and stay put)
 * are passed over this run and retried on the next.
 */
export async function deleteOrphanedImages(batchSize = BATCH) {
  if (!StorageUtil.isConfigured()) return { skipped: "storage not configured" };

  const cutoff = new Date(Date.now() - GRACE_MS);
  let deleted = 0;
  let failed = 0;
  let afterId: string | undefined;

  for (;;) {
    const files = await FileRepo.listUnused(cutoff, { take: batchSize, afterId });
    for (const file of files) {
      try {
        // Deleting a key that was never uploaded succeeds too, so PENDING files go the same way.
        await StorageUtil.delete(file.key);
        await FileRepo.delete(file.id);
        deleted++;
      } catch (error) {
        logger.error(`[jobs] could not delete file ${file.key}: ${(error as Error).message}`);
        failed++;
      }
    }
    if (files.length < batchSize) break;
    afterId = files[files.length - 1].id;
  }
  return { deleted, failed };
}
