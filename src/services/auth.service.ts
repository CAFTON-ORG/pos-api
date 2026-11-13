import UserRepo from "../repositories/user.repository";
import UserAuthRepo from "../repositories/user-auth.repository";
import UserSessionRepo from "../repositories/user-session.repository";
import JwtUtil, { RefreshTokenPayload } from "../utils/jwt.util";
import TokenUtil from "../utils/token.util";
import PasswordUtil from "../utils/password.util";
import GoogleUtil, { GoogleProfile } from "../utils/google.util";
import RedisUtil from "../utils/redis.util";
import RedisKeys from "../utils/redis-keys.util";
import durationToMs from "../utils/duration.util";
import ApiError from "../utils/api-error.util";
import PermissionUtil from "../utils/permission.util";
import NotificationService from "./notification.service";
import { ACCESS_TOKEN_EXPIRY, GOOGLE_ALLOWED_HD, REFRESH_TOKEN_EXPIRY } from "../config";
import type { Permission, Role, User } from "../generated/prisma/client";

export type SessionContext = { userAgent?: string; ip?: string };
/** [permissions] is the effective set: every permission for an admin. */
export type AuthUser = { id: string; email: string; name: string; role: Role; permissions: Permission[] };
export type AuthResult = { accessToken: string; refreshToken: string; user: AuthUser };

const INVALID_CREDENTIALS = "Invalid email or password.";
const INVALID_REFRESH = "Your session has expired. Please sign in again.";
const REFRESH_IN_PROGRESS = "Session refresh already in progress.";
export const DISABLED_MESSAGE = "Your account is disabled. Ask an admin.";
const INVALID_INVITE = "This invite link is invalid or has expired. Ask an admin to send a new one.";

// A rotated refresh token presented again within this window is two requests
// from the same browser racing to refresh — harmless. Later than this, it's a
// replay of an old (likely stolen) token.
const REUSE_GRACE_MS = 30_000;

export default class AuthService {
  static normalizeEmail(email: string): string {
    return email.trim().toLowerCase();
  }

  static toAuthUser(user: User): AuthUser {
    return {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      permissions: PermissionUtil.effective(user.role, user.permissions),
    };
  }

  static async issueSession(user: User, ctx: SessionContext): Promise<AuthResult> {
    const accessToken = JwtUtil.signAccessToken({ userId: user.id, role: user.role, permissions: user.permissions });
    const refreshToken = JwtUtil.signRefreshToken(user.id);
    await UserSessionRepo.create({
      userId: user.id,
      tokenHash: TokenUtil.hash(refreshToken),
      expiresAt: new Date(Date.now() + durationToMs(REFRESH_TOKEN_EXPIRY)),
      userAgent: ctx.userAgent?.slice(0, 512),
      ip: ctx.ip,
    });
    return { accessToken, refreshToken, user: this.toAuthUser(user) };
  }

  /** A fresh sign-in (as opposed to a refresh): also records lastLoginAt. */
  static async completeLogin(user: User, ctx: SessionContext): Promise<AuthResult> {
    await UserRepo.touchLastLogin(user.id);
    return this.issueSession(user, ctx);
  }

  /**
   * Signs the user out everywhere, immediately: deletes every refresh session
   * and rejects every access token issued before now (see validSession).
   */
  static async revokeAll(userId: string) {
    await UserSessionRepo.deleteAllForUser(userId);
    await RedisUtil.useConnection().set(RedisKeys.revokedBefore(userId), String(Date.now()), {
      // Past this, every older access token has expired on its own anyway.
      EX: Math.ceil(durationToMs(ACCESS_TOKEN_EXPIRY) / 1000),
    });
  }

  static async login(email: string, password: string, ctx: SessionContext): Promise<AuthResult> {
    const user = await UserRepo.findByEmail(this.normalizeEmail(email));
    const local = user?.auths.find((a) => a.provider === "LOCAL");

    const valid = await PasswordUtil.compareOrDummy(password, local?.passwordHash);
    if (!user || !valid) throw new ApiError(401, INVALID_CREDENTIALS);
    if (user.status === "DISABLED") throw new ApiError(403, DISABLED_MESSAGE);

    return this.completeLogin(user, ctx);
  }

  static async signInWithGoogle(idToken: string, ctx: SessionContext): Promise<AuthResult> {
    let profile: GoogleProfile;
    try {
      profile = await GoogleUtil.verifyIdToken(idToken);
    } catch {
      throw new ApiError(401, "Invalid Google token.");
    }

    if (!profile.emailVerified) throw new ApiError(401, "Your Google email is not verified.");
    if (GOOGLE_ALLOWED_HD && profile.hostedDomain !== GOOGLE_ALLOWED_HD) {
      throw new ApiError(403, "Use your company Google account.");
    }

    let user = await UserRepo.findByProviderAccount("GOOGLE", profile.googleId);

    if (!user) {
      // POS accounts are created by an admin. Google only ever links to one.
      user = await UserRepo.findByEmail(profile.email);
      if (!user) throw new ApiError(403, "No POS account uses this Google email. Ask an admin to add you.");
      if (user.status === "DISABLED") throw new ApiError(403, DISABLED_MESSAGE);
      if (user.auths.some((a) => a.provider === "GOOGLE")) {
        throw new ApiError(409, "This account is linked to a different Google account.");
      }
      await UserAuthRepo.create(user.id, { provider: "GOOGLE", providerAccountId: profile.googleId });
    }

    if (user.status === "DISABLED") throw new ApiError(403, DISABLED_MESSAGE);
    if (user.status === "INVITED") {
      user = await UserRepo.update(user.id, { status: "ACTIVE" });
      await NotificationService.onEmployeeJoined(user);
    }

    return this.completeLogin(user, ctx);
  }

  static async acceptInvite(token: string, password: string, ctx: SessionContext): Promise<AuthResult> {
    const redis = RedisUtil.useConnection();
    const key = RedisKeys.invite(TokenUtil.hash(token));

    const userId = await redis.get(key);
    if (!userId) throw new ApiError(400, INVALID_INVITE);

    // Once the account is active (password set, or signed in with Google),
    // any outstanding invite link is dead.
    const user = await UserRepo.findById(userId);
    if (!user || user.status !== "INVITED") {
      await redis.del(key);
      throw new ApiError(400, INVALID_INVITE);
    }
    await redis.del(key);

    await UserAuthRepo.upsertPassword(user.id, await PasswordUtil.hash(password));
    const activated = await UserRepo.update(user.id, { status: "ACTIVE" });
    await NotificationService.onEmployeeJoined(activated);

    return this.completeLogin(activated, ctx);
  }

  static async refresh(refreshToken: string | undefined, ctx: SessionContext): Promise<AuthResult> {
    if (!refreshToken) throw new ApiError(401, INVALID_REFRESH);

    let payload: RefreshTokenPayload;
    try {
      payload = JwtUtil.verifyRefreshToken(refreshToken);
    } catch {
      throw new ApiError(401, INVALID_REFRESH);
    }

    const session = await UserSessionRepo.findByTokenHash(TokenUtil.hash(refreshToken));
    if (!session || session.userId !== payload.userId) throw new ApiError(401, INVALID_REFRESH);

    if (session.replacedAt) {
      if (Date.now() - session.replacedAt.getTime() > REUSE_GRACE_MS) {
        // An old token came back after it was rotated: treat it as stolen.
        await this.revokeAll(session.userId);
        throw new ApiError(401, INVALID_REFRESH);
      }
      throw new ApiError(409, REFRESH_IN_PROGRESS);
    }

    const claimed = await UserSessionRepo.markReplaced(session.id);
    if (!claimed) throw new ApiError(409, REFRESH_IN_PROGRESS);

    const user = await UserRepo.findById(session.userId);
    if (!user || user.status !== "ACTIVE") throw new ApiError(401, INVALID_REFRESH);

    // Re-read on every refresh, so role and permission changes reach the access token.
    return this.issueSession(user, ctx);
  }

  static async logout(refreshToken: string | undefined) {
    if (!refreshToken) return;
    await UserSessionRepo.deleteByTokenHash(TokenUtil.hash(refreshToken));
  }

  /** The signed-in user, plus which sign-in methods they have — the web app
   * uses that to know whether changing the password needs the current one.
   * [permissions] is the effective set, so an admin gets every permission. */
  static async me(userId: string) {
    const user = await UserRepo.findPublicById(userId);
    if (!user) throw new ApiError(404, "Account not found.");
    const providers = await UserAuthRepo.listProviders(userId);
    return { ...user, permissions: PermissionUtil.effective(user.role, user.permissions), providers };
  }

  /**
   * Changes (or, for a Google-only account, sets) the password. Signs out
   * every other device and returns a fresh session for this one.
   */
  static async changePassword(
    userId: string,
    currentPassword: string | undefined,
    newPassword: string,
    ctx: SessionContext,
  ): Promise<AuthResult> {
    const user = await UserRepo.findById(userId);
    if (!user || user.status !== "ACTIVE") throw new ApiError(401, INVALID_REFRESH);

    const local = user.auths.find((a) => a.provider === "LOCAL");
    if (local?.passwordHash) {
      if (!currentPassword || !(await PasswordUtil.compare(currentPassword, local.passwordHash))) {
        throw new ApiError(400, "Your current password is incorrect.");
      }
    }

    await UserAuthRepo.upsertPassword(user.id, await PasswordUtil.hash(newPassword));
    await this.revokeAll(user.id);
    return this.issueSession(user, ctx);
  }
}
