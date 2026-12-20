import type { Request } from "express";
import rateLimit from "express-rate-limit";
import JwtUtil from "../utils/jwt.util";
import CookieUtil from "../utils/cookie.util";

/**
 * Who a request counts against for the general limit: the signed-in user when
 * it carries a valid access token (or, on /api/auth/*, a valid refresh-token
 * cookie), otherwise the client IP.
 *
 * Not by IP alone, because every browser call reaches the API through
 * pos-web's server-side proxy. When pos-web calls the API's public URL,
 * `req.ip` is pos-web's address for every store, so an IP key would be one
 * bucket shared by all of them. Tokens are verified, not just decoded, so a
 * client can't mint a fresh bucket per request with made-up user ids. A token
 * that fails verification (expired, forged) falls back to the IP.
 */
export function generalLimitKey(req: Request): string {
  const authorization = req.headers.authorization;
  const accessToken = authorization?.startsWith("Bearer ") ? authorization.slice(7) : undefined;
  if (accessToken) {
    try {
      return `user:${JwtUtil.verifyAccessToken(accessToken).userId}`;
    } catch {
      // Expired or invalid: counted by IP below.
    }
  }

  // /api/auth/refresh and /api/auth/logout carry no access token, only the
  // refresh cookie (scoped to /api/auth, see cookie.util.ts).
  const refreshToken = CookieUtil.readRefreshTokenCookie(req.cookies);
  if (refreshToken) {
    try {
      return `user:${JwtUtil.verifyRefreshToken(refreshToken).userId}`;
    } catch {
      // Expired or invalid: counted by IP below.
    }
  }

  return `ip:${req.ip}`;
}

// Per signed-in user (see generalLimitKey), so one busy register can't use up
// another store's allowance. Requests before sign-in are still counted by IP.
export const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 1000,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: generalLimitKey,
});

/**
 * The business a request works in, from its verified access token; else the
 * general key. Heavy reads (reports, analytics, exports) are also counted per
 * business, so one business can't use up the database for the others
 * (pos-api#60).
 */
export function businessLimitKey(req: Request): string {
  const authorization = req.headers.authorization;
  const accessToken = authorization?.startsWith("Bearer ") ? authorization.slice(7) : undefined;
  if (accessToken) {
    try {
      const { businessId } = JwtUtil.verifyAccessToken(accessToken);
      if (businessId) return `business:${businessId}`;
    } catch {
      // Expired or invalid: counted as below.
    }
  }
  return generalLimitKey(req);
}

export const businessReportLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 600,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: businessLimitKey,
  message: { message: "This business is running a lot of reports. Try again in a few minutes." },
});

// Strict limit where guessing is possible (passwords, OTPs). Keyed by IP +
// email so one employee mistyping doesn't lock out the rest of the store.
export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `${req.ip}:${String(req.body?.email ?? "").trim().toLowerCase()}`,
  message: { message: "Too many attempts. Try again in a few minutes." },
});

/**
 * The public contact form: a few messages an hour from one sender, so it
 * can't be used to flood Cafton's inbox. Counted by address and IP, like
 * sign-in (every browser reaches the API through pos-web, so the IP alone
 * would be one shared bucket).
 */
export const contactLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `contact:${req.ip}:${String(req.body?.email ?? "").trim().toLowerCase()}`,
  message: { message: "You've sent a few messages already. Try again in an hour, or email us." },
});
