export const OTP_TTL_SECONDS = 10 * 60;
export const OTP_MAX_ATTEMPTS = 5;
export const VERIFICATION_TOKEN_TTL_SECONDS = 15 * 60;
export const INVITE_TTL_SECONDS = 72 * 60 * 60;

export default class RedisKeys {
  static resetPasswordOtp(email: string): string {
    return `otp:reset:${email}`;
  }

  static resetPasswordOtpAttempts(email: string): string {
    return `otp:reset:attempts:${email}`;
  }

  /** A sign-up code for an email (pos-api#57). */
  static signUpOtp(email: string): string {
    return `otp:signup:${email}`;
  }

  static signUpOtpAttempts(email: string): string {
    return `otp:signup:attempts:${email}`;
  }

  static resetPasswordVerificationToken(token: string): string {
    return `verify:reset:${token}`;
  }

  /**
   * Keyed by the SHA-256 of the invite token — the raw token is only in the
   * email. Holds the id of the membership it invites to.
   */
  static invite(tokenHash: string): string {
    return `invite:${tokenHash}`;
  }

  /** Access tokens for this user issued before the stored time (ms) are rejected. */
  static revokedBefore(userId: string): string {
    return `auth:revoked-before:${userId}`;
  }

  /** The same for one membership: its role, permissions or status changed, or it was removed (pos-api#59). */
  static membershipRevokedBefore(membershipId: string): string {
    return `auth:revoked-before:membership:${membershipId}`;
  }

  /** Platform admin tokens issued before the stored time (ms) are rejected: they signed out. */
  static platformAdminRevokedBefore(adminId: string): string {
    return `auth:revoked-before:platform-admin:${adminId}`;
  }

  /** The same for everyone working in a business: it was deleted (pos-api#58). */
  static businessRevokedBefore(businessId: string): string {
    return `auth:revoked-before:business:${businessId}`;
  }
}
