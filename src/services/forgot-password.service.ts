import UserRepo from "../repositories/user.repository";
import UserAuthRepo from "../repositories/user-auth.repository";
import AuthService, { AuthResult, SessionContext } from "./auth.service";
import RedisUtil from "../utils/redis.util";
import RedisKeys, { OTP_MAX_ATTEMPTS, OTP_TTL_SECONDS, VERIFICATION_TOKEN_TTL_SECONDS } from "../utils/redis-keys.util";
import TokenUtil from "../utils/token.util";
import PasswordUtil from "../utils/password.util";
import EmailTemplates from "../utils/email-templates.util";
import { sendEmail } from "../utils/mailer";
import ApiError from "../utils/api-error.util";
import logger from "../utils/logger";

export default class ForgotPasswordService {
  /**
   * Emails a reset code to an account whose email has been confirmed. Deliberately silent either way —
   * the caller always gets the same reply, so it can't be used to find out
   * which emails have accounts.
   */
  static async sendOtp(rawEmail: string) {
    const email = AuthService.normalizeEmail(rawEmail);
    const user = await UserRepo.findByEmail(email);
    if (!user || !user.emailVerifiedAt) return;

    const otp = TokenUtil.generateOtp();
    const redis = RedisUtil.useConnection();
    await redis.set(RedisKeys.resetPasswordOtp(email), otp, { EX: OTP_TTL_SECONDS });
    await redis.del(RedisKeys.resetPasswordOtpAttempts(email));

    // Logged, not thrown: a 500 only for real accounts would give them away.
    try {
      await sendEmail({ to: email, subject: "Reset your password", html: EmailTemplates.resetPasswordOtp(otp) });
    } catch (error) {
      logger.error(`[forgot-password] could not email ${email}: ${(error as Error).message}`);
    }
  }

  static async verifyOtp(rawEmail: string, otp: string): Promise<string> {
    const email = AuthService.normalizeEmail(rawEmail);
    const redis = RedisUtil.useConnection();
    const otpKey = RedisKeys.resetPasswordOtp(email);
    const attemptsKey = RedisKeys.resetPasswordOtpAttempts(email);

    const attempts = await redis.incr(attemptsKey);
    if (attempts === 1) await redis.expire(attemptsKey, OTP_TTL_SECONDS);
    if (attempts > OTP_MAX_ATTEMPTS) {
      await redis.del(otpKey);
      throw new ApiError(429, "Too many attempts. Request a new code.");
    }

    const stored = await redis.get(otpKey);
    if (!stored || stored !== otp) throw new ApiError(400, "Invalid or expired code.");
    await redis.del([otpKey, attemptsKey]);

    const verificationToken = TokenUtil.generateVerificationToken();
    await redis.set(RedisKeys.resetPasswordVerificationToken(verificationToken), email, {
      EX: VERIFICATION_TOKEN_TTL_SECONDS,
    });

    return verificationToken;
  }

  static async resetPassword(verificationToken: string, password: string, ctx: SessionContext): Promise<AuthResult> {
    const redis = RedisUtil.useConnection();
    const tokenKey = RedisKeys.resetPasswordVerificationToken(verificationToken);

    const email = await redis.get(tokenKey);
    if (!email) throw new ApiError(401, "Your reset session has expired. Request a new code.");
    await redis.del(tokenKey);

    const user = await UserRepo.findByEmail(email);
    if (!user || !user.emailVerifiedAt) throw new ApiError(401, "Your reset session has expired. Request a new code.");

    await UserAuthRepo.upsertPassword(user.id, await PasswordUtil.hash(password));
    await AuthService.revokeAll(user.id);

    return AuthService.completeLogin(user, ctx);
  }
}
