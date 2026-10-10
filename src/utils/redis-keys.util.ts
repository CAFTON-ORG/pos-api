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

  static resetPasswordVerificationToken(token: string): string {
    return `verify:reset:${token}`;
  }

  /** Keyed by the SHA-256 of the invite token — the raw token is only in the email. */
  static invite(tokenHash: string): string {
    return `invite:${tokenHash}`;
  }

  /** Access tokens for this user issued before the stored time (ms) are rejected. */
  static revokedBefore(userId: string): string {
    return `auth:revoked-before:${userId}`;
  }
}
