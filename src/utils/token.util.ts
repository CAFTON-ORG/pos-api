import crypto from "crypto";

export default class TokenUtil {
  static generateOtp(): string {
    return crypto.randomInt(0, 1_000_000).toString().padStart(6, "0");
  }

  static generateVerificationToken(): string {
    return crypto.randomUUID();
  }

  // Higher-entropy than the UUID above, for tokens with a much longer
  // lifetime (employee invites) — deliberately opaque, not a UUID shape.
  static generateInviteToken(): string {
    return crypto.randomBytes(32).toString("hex");
  }

  static hash(value: string): string {
    return crypto.createHash("sha256").update(value).digest("hex");
  }
}
