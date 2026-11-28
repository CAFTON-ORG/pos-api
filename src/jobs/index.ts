import cron from "node-cron";
import { JOBS_ENABLED, JOBS_TIMEZONE } from "../config";
import logger from "../utils/logger";
import { deleteExpiredSessions } from "./session-cleanup.job";
import { deleteOrphanedImages } from "./image-cleanup.job";
import { reportBusinessesToPurge } from "./business-purge.job";

// 02:00 every day, in JOBS_TIMEZONE.
const NIGHTLY = "0 2 * * *";

const NIGHTLY_JOBS: Record<string, () => Promise<unknown>> = {
  "delete-expired-sessions": deleteExpiredSessions,
  "delete-orphaned-images": deleteOrphanedImages,
  "report-businesses-to-purge": reportBusinessesToPurge,
};

/** Runs every nightly job once, in order, isolating failures. Exported so it
 * can be triggered manually (a script, a REPL, a future admin endpoint). */
export async function runNightlyJobs() {
  for (const [name, run] of Object.entries(NIGHTLY_JOBS)) {
    const startedAt = Date.now();
    try {
      const result = await run();
      logger.info(`[jobs] ${name} ok in ${Date.now() - startedAt}ms — ${JSON.stringify(result)}`);
    } catch (error) {
      logger.error(`[jobs] ${name} failed: ${(error as Error).message}`);
    }
  }
}

/** Schedules the nightly jobs. Returns a function that unschedules them (on shutdown). */
export default function startJobs(): () => void {
  if (!JOBS_ENABLED) {
    logger.info("[jobs] disabled (JOBS_ENABLED=false)");
    return () => {};
  }
  const task = cron.schedule(NIGHTLY, () => void runNightlyJobs(), { timezone: JOBS_TIMEZONE });
  logger.info(`[jobs] nightly jobs scheduled — 02:00 ${JOBS_TIMEZONE}`);
  return () => task.stop();
}
