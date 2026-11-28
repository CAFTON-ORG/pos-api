import prisma from "../utils/prisma";

/** How long a deleted business's records wait before they may be purged. */
export const PURGE_AFTER_DAYS = 30;

/**
 * Deleted businesses whose records are due for purging (pos-api#58, #60).
 * For now it only counts them: removing a business's records for good is a
 * follow-up, done once there's a way to export them first.
 */
export async function reportBusinessesToPurge() {
  const before = new Date(Date.now() - PURGE_AFTER_DAYS * 24 * 60 * 60 * 1000);
  const due = await prisma.business.count({ where: { deletedAt: { lt: before } } });
  return { due, purged: 0 };
}
