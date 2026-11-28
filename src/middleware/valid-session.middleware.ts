import { Request, Response, NextFunction } from "express";
import JwtUtil, { AccessTokenPayload } from "../utils/jwt.util";
import RedisUtil from "../utils/redis.util";
import RedisKeys from "../utils/redis-keys.util";
import ApiError from "../utils/api-error.util";
import TenantContext from "../utils/tenant-context";
import { accessRole } from "../repositories/membership.repository";

/** What a route answers a session without a business: the web app sends them to pick or create one. */
export const NO_ACTIVE_BUSINESS = "NO_ACTIVE_BUSINESS";

/** Rejected when issued before `revokedBefore` (ms), a time set when access was taken away. */
const revoked = (issuedAtMs: number, revokedBefore: string | null) =>
  !!revokedBefore && !(issuedAtMs >= Number(revokedBefore));

function session({ allowNoBusiness }: { allowNoBusiness: boolean }) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const authorization = req.headers["authorization"];
    const token = authorization?.startsWith("Bearer ") ? authorization.slice(7) : undefined;
    if (!token) return res.status(401).json({ message: "Unauthorized" });

    let payload: AccessTokenPayload;
    try {
      payload = JwtUtil.verifyAccessToken(token);
    } catch {
      return res.status(401).json({ message: "Unauthorized" });
    }
    // Tokens from before businesses existed carry no business field at all: a
    // refresh issues one that does.
    if (!("businessId" in payload)) return res.status(401).json({ message: "Unauthorized" });

    try {
      // Set when the person signs out everywhere or changes their password; when
      // an admin changes, disables or removes their membership; or when the
      // business is deleted. Rejects tokens issued before that moment instead of
      // waiting for them to expire.
      const redis = RedisUtil.useConnection();
      const [user, membership, business] = await Promise.all([
        redis.get(RedisKeys.revokedBefore(payload.userId)),
        payload.membershipId ? redis.get(RedisKeys.membershipRevokedBefore(payload.membershipId)) : null,
        payload.businessId ? redis.get(RedisKeys.businessRevokedBefore(payload.businessId)) : null,
      ]);
      if ([user, membership, business].some((at) => revoked(payload.issuedAtMs, at))) {
        return res.status(401).json({ message: "Unauthorized" });
      }
    } catch (error) {
      return ApiError.send(res, error);
    }

    if (!payload.businessId && !allowNoBusiness) {
      return res.status(409).json({ message: "Pick or create a business first.", code: NO_ACTIVE_BUSINESS });
    }

    req.user = {
      id: payload.userId,
      role: payload.role ? accessRole(payload.role) : "EMPLOYEE",
      membershipRole: payload.role ?? null,
      permissions: payload.role ? payload.permissions ?? [] : [],
      businessId: payload.businessId ?? null,
      membershipId: payload.membershipId ?? null,
    };
    if (payload.businessId) {
      try {
        // Everything this request queries is limited to the token's business.
        TenantContext.enter(payload.businessId);
      } catch (error) {
        return ApiError.send(res, error);
      }
    }
    next();
  };
}

/** A signed-in person working in a business. Every route about a business's records uses this. */
const validSession = session({ allowNoBusiness: false });

/**
 * A signed-in person, with or without a business: the account and business
 * routes (create, list, switch, invitations), which work before any business.
 */
export const validAccountSession = session({ allowNoBusiness: true });

export default validSession;
