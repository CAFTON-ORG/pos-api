import { AsyncLocalStorage } from "node:async_hooks";
import type { Request, Response, NextFunction } from "express";

type Store = { businessId: string | null };

const storage = new AsyncLocalStorage<Store>();

// Scripts and tests only: the business that queries outside any request use.
let fallbackBusinessId: string | null = null;

/**
 * Which business the code is working in (pos-api#56). Every request gets its
 * own context: empty at first, then the business from the access token once
 * validSession has checked it. The Prisma client (utils/prisma.ts) reads it
 * to limit every query on a business's rows to that business, and refuses
 * such queries in a request that has no business.
 *
 * Code that runs outside a request (jobs, the seed scripts) has no context:
 * its queries are not limited, unless it wraps its work in `run()` for one
 * business at a time.
 */
export default class TenantContext {
  /**
   * Runs `fn` inside `businessId`: everything it queries is limited to that
   * business. Awaits it inside, because Prisma queries are lazy: one returned
   * unawaited would otherwise run after `run()` returned, outside the business.
   */
  static run<T>(businessId: string | null, fn: () => T | PromiseLike<T>): Promise<T> {
    return storage.run({ businessId }, async () => await fn());
  }

  /** Express: gives the request its own, empty context. Mount before any route. */
  static middleware(_req: Request, _res: Response, next: NextFunction) {
    storage.run({ businessId: null }, next);
  }

  /** Sets the business of the current request (validSession, after checking the token). */
  static enter(businessId: string) {
    const store = storage.getStore();
    if (!store) throw new Error("TenantContext.enter() outside a request: mount TenantContext.middleware first.");
    store.businessId = businessId;
  }

  /**
   * Where queries run: inside a request or `run()` (`scoped`), with its
   * business or none yet; or outside any (`unscoped`), with the scripts'
   * fallback business if one is set.
   */
  static current(): { scoped: boolean; businessId: string | null } {
    const store = storage.getStore();
    if (store) return { scoped: true, businessId: store.businessId };
    return { scoped: false, businessId: fallbackBusinessId };
  }

  /** The business being worked in. Throws when there is none. */
  static businessId(): string {
    const { businessId } = this.current();
    if (!businessId) throw new Error("No business: this code must run inside a business (see TenantContext).");
    return businessId;
  }

  /**
   * Scripts and tests only: limits queries that run outside any request to
   * this business, as if they ran inside it. Null turns it off. Never used
   * by the server.
   */
  static useFallback(businessId: string | null) {
    fallbackBusinessId = businessId;
  }
}
