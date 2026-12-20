import { Request, Response, NextFunction } from "express";
import JwtUtil, { PlatformAdminTokenPayload } from "../utils/jwt.util";
import RedisUtil from "../utils/redis.util";
import RedisKeys from "../utils/redis-keys.util";
import ApiError from "../utils/api-error.util";

/**
 * A signed-in platform admin (the pos-admin app). Their token is not a POS
 * access token: it has its own key and audience (see JwtUtil), so a store's
 * owner can never reach these routes, and a platform admin can't reach a
 * business's. A token issued before the admin signed out is refused.
 */
export default async function requirePlatformAdmin(req: Request, res: Response, next: NextFunction) {
  const authorization = req.headers["authorization"];
  const token = authorization?.startsWith("Bearer ") ? authorization.slice(7) : undefined;
  if (!token) return res.status(401).json({ message: "Unauthorized" });

  let payload: PlatformAdminTokenPayload;
  try {
    payload = JwtUtil.verifyPlatformAdminToken(token);
  } catch {
    return res.status(401).json({ message: "Unauthorized" });
  }

  try {
    const revokedBefore = await RedisUtil.useConnection().get(RedisKeys.platformAdminRevokedBefore(payload.adminId));
    if (revokedBefore && payload.issuedAtMs < Number(revokedBefore)) {
      return res.status(401).json({ message: "Unauthorized" });
    }
  } catch (error) {
    return ApiError.send(res, error);
  }

  req.platformAdmin = { id: payload.adminId };
  next();
}
