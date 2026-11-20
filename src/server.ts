// src/server.ts
import server, { io } from "./app";
import { PORT } from "./config";
import prisma from "./utils/prisma";
import RedisUtil from "./utils/redis.util";
import logger from "./utils/logger";
import setup from "./setup";
import startJobs from "./jobs";

const STARTUP_TIMEOUT_MS = 15_000;
// Render waits 30 s after SIGTERM by default before killing the process.
const SHUTDOWN_TIMEOUT_MS = 10_000;

let stopJobs = () => {};
let shuttingDown = false;

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Connects to Postgres and Redis before listening. If either fails, it exits
 * non-zero, so the host marks the deploy failed (and keeps the previous one)
 * instead of serving errors from a half-started API.
 */
async function start() {
  try {
    // With the pg driver adapter, $connect doesn't open a connection; a query does.
    await withTimeout(prisma.$queryRaw`SELECT 1`, STARTUP_TIMEOUT_MS, "Postgres");
    // The Redis client keeps retrying until it connects, so bound the wait.
    await withTimeout(setup(), STARTUP_TIMEOUT_MS, "Redis");
  } catch (error) {
    logger.error(`[server] startup failed: ${(error as Error).message}`);
    process.exit(1);
  }

  stopJobs = startJobs();

  // server (not app) so Socket.IO, which is attached to it, is served too.
  server.listen(PORT, () => {
    logger.info(`[server] listening on port ${PORT}`);
  });
}

/**
 * Stops taking new connections, lets in-flight requests finish, then closes
 * Postgres and Redis. A deploy sends SIGTERM, so this keeps a sale that is
 * mid-request at the register from being cut off.
 */
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`[server] ${signal} received, shutting down`);

  const force = setTimeout(() => {
    logger.error("[server] shutdown timed out, exiting");
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  force.unref();

  stopJobs();
  try {
    // Disconnects Socket.IO clients and closes the HTTP server, which waits for in-flight requests.
    await new Promise<void>((resolve) => io.close(() => resolve()));
    await prisma.$disconnect();
    await RedisUtil.disconnect();
  } catch (error) {
    logger.error(`[server] error while shutting down: ${(error as Error).message}`);
    process.exit(1);
  }
  logger.info("[server] shut down cleanly");
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

void start();
