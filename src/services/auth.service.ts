import UserRepo from "../repositories/user.repository";
import UserAuthRepo from "../repositories/user-auth.repository";
import UserSessionRepo from "../repositories/user-session.repository";
import MembershipRepo, { accessRole } from "../repositories/membership.repository";
import JwtUtil, { RefreshTokenPayload } from "../utils/jwt.util";
import TokenUtil from "../utils/token.util";
import PasswordUtil from "../utils/password.util";
import GoogleUtil, { GoogleProfile } from "../utils/google.util";
import RedisUtil from "../utils/redis.util";
import RedisKeys, { OTP_MAX_ATTEMPTS, OTP_TTL_SECONDS } from "../utils/redis-keys.util";
import durationToMs from "../utils/duration.util";
import ApiError from "../utils/api-error.util";
import PermissionUtil from "../utils/permission.util";
import TenantContext from "../utils/tenant-context";
import EmailTemplates from "../utils/email-templates.util";
import { sendEmail } from "../utils/mailer";
import logger from "../utils/logger";
import NotificationService from "./notification.service";
import { ACCESS_TOKEN_EXPIRY, GOOGLE_ALLOWED_HD, REFRESH_TOKEN_EXPIRY, TERMS_VERSION, WEB_APP_URL, isDev } from "../config";
import type { MembershipRole, Permission, Role, User } from "../generated/prisma/client";

export type SessionContext = { userAgent?: string; ip?: string };

/**
 * The signed-in person in the business the session works in. [role] is for
 * access checks (the owner counts as ADMIN); [membershipRole] is their actual
 * role there. [permissions] is the effective set: every permission for an
 * admin. With no business yet (a new account, or one removed from every
 * business), [business] and [membershipRole] are null and only the account
 * and business routes answer.
 */
export type AuthUser = {
  id: string;
  email: string;
  name: string;
  role: Role;
  membershipRole: MembershipRole | null;
  permissions: Permission[];
  business: { id: string; name: string; slug: string; timezone: string } | null;
};
type SessionMembership = Awaited<ReturnType<typeof MembershipRepo.forSession>>;
export type AuthResult = { accessToken: string; refreshToken: string; user: AuthUser };

const INVALID_CREDENTIALS = "Invalid email or password.";
const INVALID_REFRESH = "Your session has expired. Please sign in again.";
const REFRESH_IN_PROGRESS = "Session refresh already in progress.";
const INVALID_INVITE = "This invite link is invalid or has expired. Ask an admin to send a new one.";
const INVALID_CODE = "Invalid or expired code.";
export const ACCOUNT_BLOCKED = "This account has been blocked. Contact Cafton support if you think this is a mistake.";
export const ACCOUNT_EXISTS = "You already have an account. Sign in, or reset your password if you've forgotten it.";
export const NO_ACCOUNT_YET =
  "There is no Cafton POS account for this Google account yet. Create an account first: it takes a minute.";

/** What an agreement to the Terms of Service and Privacy Policy records on the account. */
const agreedToTerms = () => ({ termsAcceptedAt: new Date(), termsVersion: TERMS_VERSION });

// A rotated refresh token presented again within this window is two requests
// from the same browser racing to refresh — harmless. Later than this, it's a
// replay of an old (likely stolen) token.
const REUSE_GRACE_MS = 30_000;
// Past this, every older access token has expired on its own anyway.
const REVOCATION_TTL_S = () => Math.ceil(durationToMs(ACCESS_TOKEN_EXPIRY) / 1000);

export default class AuthService {
  static normalizeEmail(email: string): string {
    return email.trim().toLowerCase();
  }

  static toAuthUser(user: User, membership: SessionMembership): AuthUser {
    if (!membership) {
      return {
        id: user.id,
        email: user.email,
        name: user.name,
        role: "EMPLOYEE",
        membershipRole: null,
        permissions: [],
        business: null,
      };
    }
    const role = accessRole(membership.role);
    return {
      id: user.id,
      email: user.email,
      name: user.name,
      role,
      membershipRole: membership.role,
      permissions: PermissionUtil.effective(role, membership.permissions),
      business: membership.business,
    };
  }

  /**
   * Opens a session in one of the person's businesses: [businessId] if they
   * can work there, else the one they worked in last; with none, a session
   * without a business (pos-api#56, #57).
   */
  static async issueSession(user: User, ctx: SessionContext, businessId?: string | null): Promise<AuthResult> {
    // Every way in (password, Google, sign-up, invite, reset, refresh, switch)
    // ends here, so a blocked or deleted account is refused in one place.
    if (user.deletedAt) throw new ApiError(401, INVALID_CREDENTIALS);
    if (user.blockedAt) throw new ApiError(403, ACCOUNT_BLOCKED);
    const membership = await MembershipRepo.forSession(user.id, businessId ?? user.lastBusinessId);

    const accessToken = JwtUtil.signAccessToken({
      userId: user.id,
      businessId: membership?.businessId ?? null,
      membershipId: membership?.id ?? null,
      role: membership?.role ?? null,
      permissions: membership?.permissions ?? [],
    });
    const refreshToken = JwtUtil.signRefreshToken(user.id);
    await UserSessionRepo.create({
      userId: user.id,
      businessId: membership?.businessId ?? null,
      tokenHash: TokenUtil.hash(refreshToken),
      expiresAt: new Date(Date.now() + durationToMs(REFRESH_TOKEN_EXPIRY)),
      userAgent: ctx.userAgent?.slice(0, 512),
      ip: ctx.ip,
    });
    if (membership) await MembershipRepo.touch(membership);
    return { accessToken, refreshToken, user: this.toAuthUser(user, membership) };
  }

  /** A fresh sign-in (as opposed to a refresh): also records lastLoginAt. */
  static async completeLogin(user: User, ctx: SessionContext, businessId?: string | null): Promise<AuthResult> {
    await UserRepo.touchLastLogin(user.id);
    return this.issueSession(user, ctx, businessId);
  }

  /**
   * Signs the user out everywhere, immediately: deletes every refresh session
   * and rejects every access token issued before now (see validSession).
   */
  static async revokeAll(userId: string) {
    await UserSessionRepo.deleteAllForUser(userId);
    await RedisUtil.useConnection().set(RedisKeys.revokedBefore(userId), String(Date.now()), {
      EX: REVOCATION_TTL_S(),
    });
  }

  /**
   * Signs someone out of one business: their access tokens for it stop
   * working now, and their sessions there end. Their other businesses are
   * untouched (pos-api#59).
   */
  static async revokeMembership(membership: { id: string; userId: string; businessId: string }) {
    await UserSessionRepo.deleteForBusiness(membership.businessId, membership.userId);
    await RedisUtil.useConnection().set(RedisKeys.membershipRevokedBefore(membership.id), String(Date.now()), {
      EX: REVOCATION_TTL_S(),
    });
  }

  /** Everyone working in a business stops, now: it was deleted (pos-api#58). */
  static async revokeBusiness(businessId: string) {
    await UserSessionRepo.deleteForBusiness(businessId);
    await RedisUtil.useConnection().set(RedisKeys.businessRevokedBefore(businessId), String(Date.now()), {
      EX: REVOCATION_TTL_S(),
    });
  }

  static async login(email: string, password: string, ctx: SessionContext): Promise<AuthResult> {
    const user = await UserRepo.findByEmail(this.normalizeEmail(email));
    const local = user?.auths.find((a) => a.provider === "LOCAL");

    const valid = await PasswordUtil.compareOrDummy(password, local?.passwordHash);
    if (!user || !valid) throw new ApiError(401, INVALID_CREDENTIALS);

    return this.completeLogin(user, ctx);
  }

  /**
   * Google sign-in. A Google email with no account becomes a new account only
   * from the sign-up page, where the person ticked the Terms checkbox
   * (`acceptTerms`); from the sign-in page they're sent to create one.
   */
  static async signInWithGoogle(idToken: string, ctx: SessionContext, acceptTerms = false): Promise<AuthResult> {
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
      const email = this.normalizeEmail(profile.email);
      user = await UserRepo.findByEmail(email);
      if (!user) {
        if (!acceptTerms) throw new ApiError(403, NO_ACCOUNT_YET);
        // Google proved the email: a new account, with no business yet (pos-api#57).
        user = await UserRepo.create({
          email,
          name: profile.name?.trim() || email.split("@")[0],
          emailVerifiedAt: new Date(),
          ...agreedToTerms(),
          auth: { provider: "GOOGLE", providerAccountId: profile.googleId },
        });
      } else {
        if (user.auths.some((a) => a.provider === "GOOGLE")) {
          throw new ApiError(409, "This account is linked to a different Google account.");
        }
        const firstSignIn = user.auths.length === 0;
        await UserAuthRepo.create(user.id, { provider: "GOOGLE", providerAccountId: profile.googleId });
        if (!user.emailVerifiedAt) user = await UserRepo.update(user.id, { emailVerifiedAt: new Date() });
        if (acceptTerms && !user.termsAcceptedAt) user = await UserRepo.update(user.id, agreedToTerms());
        // Invited before they had any way to sign in: Google proved the
        // invited email, so the invites are accepted, as a set-password link would.
        if (firstSignIn) await this.acceptAllInvites(user);
      }
    }

    return this.completeLogin(user, ctx);
  }

  /** Accepts a set-password invite: the link proves the email, the password makes the account usable. */
  static async acceptInvite(token: string, password: string, ctx: SessionContext): Promise<AuthResult> {
    // The controller only lets it through with the Terms checkbox ticked.
    const redis = RedisUtil.useConnection();
    const key = RedisKeys.invite(TokenUtil.hash(token));

    const membershipId = await redis.get(key);
    if (!membershipId) throw new ApiError(400, INVALID_INVITE);
    await redis.del(key);

    const membership = await MembershipRepo.findById(membershipId);
    if (!membership || membership.status !== "INVITED") throw new ApiError(400, INVALID_INVITE);

    await UserAuthRepo.upsertPassword(membership.userId, await PasswordUtil.hash(password));
    const user = await UserRepo.update(membership.userId, { emailVerifiedAt: new Date(), ...agreedToTerms() });
    await this.joined(membership);

    return this.completeLogin(user, ctx, membership.businessId);
  }

  /** An invited member starts working in the business; its admins hear about it. */
  static async joined(membership: {
    id: string;
    businessId: string;
    user: { id: string; name: string; email: string };
  }) {
    await MembershipRepo.update(membership.id, { status: "ACTIVE" });
    await TenantContext.run(membership.businessId, () => NotificationService.onEmployeeJoined(membership.user));
  }

  private static async acceptAllInvites(user: { id: string }) {
    for (const invite of await MembershipRepo.listInvitations(user.id)) {
      const membership = await MembershipRepo.findById(invite.membershipId);
      if (membership) await this.joined(membership);
    }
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
    if (!user) throw new ApiError(401, INVALID_REFRESH);

    // Re-read on every refresh, so role and permission changes reach the access
    // token. Stays in the session's business while the person can work there.
    return this.issueSession(user, ctx, session.businessId);
  }

  static async logout(refreshToken: string | undefined) {
    if (!refreshToken) return;
    await UserSessionRepo.deleteByTokenHash(TokenUtil.hash(refreshToken));
  }

  /**
   * The signed-in person, in the business their session works in (none: a
   * session without a business), plus which sign-in methods they have — the
   * web app uses that to know whether changing the password needs the
   * current one. [permissions] is the effective set.
   */
  static async me(userId: string, businessId: string | null) {
    const account = await UserRepo.findAccount(userId);
    if (!account) throw new ApiError(404, "Account not found.");
    const membership = businessId ? await MembershipRepo.findUsable(userId, businessId) : null;
    const providers = await UserAuthRepo.listProviders(userId);
    const role = membership ? accessRole(membership.role) : "EMPLOYEE";
    return {
      ...account,
      role,
      membershipRole: membership?.role ?? null,
      permissions: membership ? PermissionUtil.effective(role, membership.permissions) : [],
      business: membership?.business ?? null,
      providers,
    };
  }

  /**
   * Changes (or, for a Google-only account, sets) the password. Signs out
   * every other device and returns a fresh session for this one.
   */
  static async changePassword(
    userId: string,
    businessId: string | null,
    currentPassword: string | undefined,
    newPassword: string,
    ctx: SessionContext,
  ): Promise<AuthResult> {
    const user = await UserRepo.findById(userId);
    if (!user) throw new ApiError(401, INVALID_REFRESH);

    const local = user.auths.find((a) => a.provider === "LOCAL");
    if (local?.passwordHash) {
      if (!currentPassword || !(await PasswordUtil.compare(currentPassword, local.passwordHash))) {
        throw new ApiError(400, "Your current password is incorrect.");
      }
    }

    await UserAuthRepo.upsertPassword(user.id, await PasswordUtil.hash(newPassword));
    await this.revokeAll(user.id);
    return this.issueSession(user, ctx, businessId);
  }

  // ─── Sign-up (pos-api#57) ──────────────────────────────────────────────────

  /**
   * Step 1: emails a 6-digit code to prove the address. Nothing is saved, so a
   * stranger's attempt can't touch the account. The reply is the same
   * whether or not the email has an account (no enumeration): an existing
   * account gets a "you already have an account" email instead of a code.
   */
  static async startSignUp(rawEmail: string) {
    const email = this.normalizeEmail(rawEmail);
    const user = await UserRepo.findByEmail(email);
    const registered = !!user && user.auths.length > 0;

    let subject: string;
    let html: string;
    if (registered) {
      subject = "You already have a Cafton POS account";
      html = EmailTemplates.accountExists(`${WEB_APP_URL}/login`, `${WEB_APP_URL}/forgot-password`);
    } else {
      const otp = TokenUtil.generateOtp();
      const redis = RedisUtil.useConnection();
      await redis.set(RedisKeys.signUpOtp(email), otp, { EX: OTP_TTL_SECONDS });
      await redis.del(RedisKeys.signUpOtpAttempts(email));
      subject = "Your Cafton POS sign-up code";
      html = EmailTemplates.signUpOtp(otp);
      if (isDev) logger.info(`[sign-up] dev-only code for ${email}: ${otp}`);
    }

    // Logged, not thrown: a 500 only for some emails would give them away.
    try {
      await sendEmail({ to: email, subject, html });
    } catch (error) {
      logger.error(`[sign-up] could not email ${email}: ${(error as Error).message}`);
    }
  }

  /**
   * Step 2: the code, with the name and password. Creates the account (or
   * finishes one an admin invited, which had no way to sign in yet) and
   * signs them in. With no business yet, the session has none: the web app
   * goes to create-a-business, or to their invitations.
   */
  static async finishSignUp(
    input: { email: string; code: string; name: string; password: string },
    ctx: SessionContext,
  ): Promise<AuthResult> {
    const email = this.normalizeEmail(input.email);
    const redis = RedisUtil.useConnection();
    const otpKey = RedisKeys.signUpOtp(email);
    const attemptsKey = RedisKeys.signUpOtpAttempts(email);

    const attempts = await redis.incr(attemptsKey);
    if (attempts === 1) await redis.expire(attemptsKey, OTP_TTL_SECONDS);
    if (attempts > OTP_MAX_ATTEMPTS) {
      await redis.del(otpKey);
      throw new ApiError(429, "Too many attempts. Request a new code.");
    }
    const stored = await redis.get(otpKey);
    if (!stored || stored !== input.code) throw new ApiError(400, INVALID_CODE);
    await redis.del([otpKey, attemptsKey]);

    const passwordHash = await PasswordUtil.hash(input.password);
    let user = await UserRepo.findByEmail(email);
    if (user && user.auths.length > 0) throw new ApiError(409, ACCOUNT_EXISTS);
    // The controller only lets it through with the Terms checkbox ticked.
    if (user) {
      await UserAuthRepo.upsertPassword(user.id, passwordHash);
      user = await UserRepo.update(user.id, { emailVerifiedAt: new Date(), ...agreedToTerms() });
    } else {
      user = await UserRepo.create({
        email,
        name: input.name.trim(),
        emailVerifiedAt: new Date(),
        ...agreedToTerms(),
        auth: { provider: "LOCAL", passwordHash },
      });
    }
    return this.completeLogin(user, ctx);
  }
}
