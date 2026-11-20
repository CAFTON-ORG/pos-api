import { createClient, RedisClientType } from "redis";
import { REDIS_HOST, REDIS_PASSWORD, REDIS_PORT, REDIS_USERNAME } from "../config";
import logger from "./logger";

export default class RedisUtil {
  static redisClient: RedisClientType;
  static async initialize() {
    this.redisClient = createClient({
      // `AUTH default <password>`, not `AUTH <password>`: Redis rejects the short form while it
      // doesn't require a password yet, so this keeps working before and after auth is turned on.
      username: REDIS_PASSWORD ? REDIS_USERNAME : undefined,
      password: REDIS_PASSWORD || undefined,
      socket: {
        host: REDIS_HOST,
        port: REDIS_PORT,
        // Keep retrying (up to every 5 s) after Redis restarts instead of giving up.
        reconnectStrategy: (retries) => Math.min(retries * 200, 5000),
      },
    });
    // Without a listener, node-redis throws "error" events and the process exits
    // whenever Redis restarts. Log them instead; the client reconnects on its own.
    this.redisClient.on("error", (error: Error) => logger.error(`[redis] ${error.message}`));
    this.redisClient.on("reconnecting", () => logger.warn("[redis] reconnecting"));
    this.redisClient.on("ready", () => logger.info("[redis] ready"));
    await this.redisClient.connect();
  }

  static useConnection() {
    return this.redisClient;
  }

  /** Closes the connection on shutdown, letting pending commands finish. */
  static async disconnect() {
    if (this.redisClient?.isOpen) await this.redisClient.quit();
  }
}
