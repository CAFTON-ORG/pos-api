import express from "express";
import prisma from "../utils/prisma";
import RedisUtil from "../utils/redis.util";

const router = express.Router();

const CHECK_TIMEOUT_MS = 2000;

/** "ok" when the check settles in time, "error" when it throws or takes longer than CHECK_TIMEOUT_MS. */
async function check(run: () => Promise<unknown>): Promise<"ok" | "error"> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timed out")), CHECK_TIMEOUT_MS);
  });
  try {
    await Promise.race([run(), timeout]);
    return "ok";
  } catch {
    return "error";
  } finally {
    clearTimeout(timer);
  }
}

// Public and not rate-limited (mounted before the limiters in app.ts). The host's
// health check and uptime monitoring call it: 200 only when Postgres and Redis both answer.
router.get("/", async (_req, res) => {
  const [db, redis] = await Promise.all([
    check(() => prisma.$queryRaw`SELECT 1`),
    check(async () => RedisUtil.useConnection().ping()),
  ]);
  const ok = db === "ok" && redis === "ok";
  res.set("Cache-Control", "no-store");
  res.status(ok ? 200 : 503).json({ status: ok ? "ok" : "error", db, redis });
});

export default router;
