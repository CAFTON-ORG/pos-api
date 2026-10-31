import { Request, Response, NextFunction } from "express";
import JwtUtil, { AccessTokenPayload } from "../utils/jwt.util";
import RedisUtil from "../utils/redis.util";
import RedisKeys from "../utils/redis-keys.util";
import ApiError from "../utils/api-error.util";

const sessionMiddleware = async (req: Request, res: Response, next: NextFunction) => {
  const authorization = req.headers["authorization"];
  const token = authorization?.startsWith("Bearer ") ? authorization.slice(7) : undefined;
  if (!token) return res.status(401).json({ message: "Unauthorized" });

  let payload: AccessTokenPayload;
  try {
    payload = JwtUtil.verifyAccessToken(token);
  } catch {
    return res.status(401).json({ message: "Unauthorized" });
  }

  try {
    // Set when an admin disables the user or changes their role or
    // permissions, or the user signs out everywhere / changes their password. Rejects tokens issued
    // before that moment instead of waiting for them to expire.
    const revokedBefore = await RedisUtil.useConnection().get(RedisKeys.revokedBefore(payload.userId));
    if (revokedBefore && !(payload.issuedAtMs >= Number(revokedBefore))) {
      return res.status(401).json({ message: "Unauthorized" });
    }
  } catch (error) {
    return ApiError.send(res, error);
  }

  req.user = { id: payload.userId, role: payload.role, permissions: payload.permissions ?? [] };
  next();
};

export default sessionMiddleware;
