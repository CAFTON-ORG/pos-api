import "./node-buffer-polyfill.util";
import jwt from "jsonwebtoken";
import crypto from "crypto";
import {
  ACCESS_TOKEN_SECRET,
  ACCESS_TOKEN_EXPIRY,
  PLATFORM_ADMIN_TOKEN_EXPIRY,
  REFRESH_TOKEN_SECRET,
  REFRESH_TOKEN_EXPIRY,
} from "../config";
import type { MembershipRole, Permission } from "../generated/prisma/client";

export type AccessTokenPayload = {
  userId: string;
  /**
   * The business this token works in, and the person's membership there
   * (pos-api#56). Null for a session without a business yet (pos-api#57).
   */
  businessId: string | null;
  membershipId: string | null;
  /** Their role in that business. */
  role: MembershipRole | null;
  // What an admin granted, not the effective set (see PermissionUtil).
  // Missing on tokens issued before permissions existed.
  permissions?: Permission[];
  // Millisecond issue time. The standard `iat` claim is whole seconds, which
  // is too coarse to tell a token issued just before a revocation from one
  // issued just after (see valid-session.middleware.ts).
  issuedAtMs: number;
};

export type RefreshTokenPayload = {
  userId: string;
  jti: string;
};

/** A platform admin's token (pos-admin). Never accepted where a POS access token is expected. */
export type PlatformAdminTokenPayload = {
  adminId: string;
  issuedAtMs: number;
};

const ALGORITHM = "HS256";
const PLATFORM_AUDIENCE = "cafton-platform-admin";

// Its own key, derived from the access secret: a POS token can't pass as a
// platform admin's (or the reverse) even with the audience check removed.
let platformKey: string | null = null;
const platformSecret = () =>
  (platformKey ??= crypto.createHmac("sha256", ACCESS_TOKEN_SECRET).update(PLATFORM_AUDIENCE).digest("hex"));

export default class JwtUtil {
  static signAccessToken(payload: Omit<AccessTokenPayload, "issuedAtMs">): string {
    return jwt.sign({ ...payload, issuedAtMs: Date.now() }, ACCESS_TOKEN_SECRET, {
      algorithm: ALGORITHM,
      expiresIn: ACCESS_TOKEN_EXPIRY as any,
    });
  }

  static signRefreshToken(userId: string): string {
    const payload: RefreshTokenPayload = { userId, jti: crypto.randomUUID() };
    return jwt.sign(payload, REFRESH_TOKEN_SECRET, { algorithm: ALGORITHM, expiresIn: REFRESH_TOKEN_EXPIRY as any });
  }

  static verifyAccessToken(token: string): AccessTokenPayload {
    return jwt.verify(token, ACCESS_TOKEN_SECRET, { algorithms: [ALGORITHM] }) as unknown as AccessTokenPayload;
  }

  static verifyRefreshToken(token: string): RefreshTokenPayload {
    return jwt.verify(token, REFRESH_TOKEN_SECRET, { algorithms: [ALGORITHM] }) as unknown as RefreshTokenPayload;
  }

  static signPlatformAdminToken(adminId: string): string {
    const payload: PlatformAdminTokenPayload = { adminId, issuedAtMs: Date.now() };
    return jwt.sign(payload, platformSecret(), {
      algorithm: ALGORITHM,
      audience: PLATFORM_AUDIENCE,
      expiresIn: PLATFORM_ADMIN_TOKEN_EXPIRY as any,
    });
  }

  static verifyPlatformAdminToken(token: string): PlatformAdminTokenPayload {
    const payload = jwt.verify(token, platformSecret(), {
      algorithms: [ALGORITHM],
      audience: PLATFORM_AUDIENCE,
    }) as unknown as PlatformAdminTokenPayload;
    if (typeof payload.adminId !== "string") throw new Error("Not a platform admin token.");
    return payload;
  }
}
