import { Response } from "express";
import logger from "./logger";
import TenantContext from "./tenant-context";

/** An expected failure with a message that is safe to show the user. */
export default class ApiError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }

  /** Sends an ApiError as-is; anything else is logged and becomes a generic 500. */
  static send(res: Response, error: unknown) {
    if (error instanceof ApiError) return res.status(error.status).json({ message: error.message });
    // Which business it happened in, to find it in the logs (pos-api#60).
    const { businessId } = TenantContext.current();
    logger.error(`${businessId ? `[business ${businessId}] ` : ""}${(error as Error)?.stack || String(error)}`);
    return res.status(500).json({ message: "Something went wrong. Please try again." });
  }
}
