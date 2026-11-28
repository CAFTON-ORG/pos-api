import "./node-buffer-polyfill.util";
import jwt from "jsonwebtoken";
import crypto from "crypto";
import { ACCESS_TOKEN_SECRET, ACCESS_TOKEN_EXPIRY, REFRESH_TOKEN_SECRET, REFRESH_TOKEN_EXPIRY } from "../config";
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

const ALGORITHM = "HS256";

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
}
