import { Server } from "socket.io";
import JwtUtil from "../utils/jwt.util";
import RedisUtil from "../utils/redis.util";
import RedisKeys from "../utils/redis-keys.util";
import logger from "../utils/logger";
import Realtime, { businessRoom, membershipRoom } from "../utils/realtime.util";

/**
 * /realtime: the web app connects with its access token
 * (`io("/realtime", { auth: { token } })`) and joins its business's room and
 * its own membership's. A token without a business, expired, or revoked is
 * refused (pos-api#60).
 */
export default (io: Server) => {
  Realtime.attach(io);
  const namespace = io.of("/realtime");

  namespace.use(async (socket, next) => {
    try {
      const token = String(socket.handshake.auth?.token ?? "");
      const payload = JwtUtil.verifyAccessToken(token);
      if (!payload.businessId || !payload.membershipId) return next(new Error("No business"));
      const redis = RedisUtil.useConnection();
      const revoked = await Promise.all([
        redis.get(RedisKeys.revokedBefore(payload.userId)),
        redis.get(RedisKeys.membershipRevokedBefore(payload.membershipId)),
        redis.get(RedisKeys.businessRevokedBefore(payload.businessId)),
      ]);
      if (revoked.some((at) => at && !(payload.issuedAtMs >= Number(at)))) return next(new Error("Unauthorized"));
      socket.data = { userId: payload.userId, businessId: payload.businessId, membershipId: payload.membershipId };
      next();
    } catch {
      next(new Error("Unauthorized"));
    }
  });

  namespace.on("connection", (socket) => {
    const { businessId, membershipId } = socket.data as { businessId: string; membershipId: string };
    void socket.join([businessRoom(businessId), membershipRoom(membershipId)]);
    socket.on("error", (error) => logger.warn(`[realtime] ${error.message}`));
  });
};
