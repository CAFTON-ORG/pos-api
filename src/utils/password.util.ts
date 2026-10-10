import bcrypt from "bcrypt";

const SALT_ROUNDS = 10;

// A real bcrypt hash of a random string, compared against when there is no
// stored hash, so a sign-in for an unknown email takes as long as a real one.
let dummyHash: Promise<string> | null = null;

export default class PasswordUtil {
  static hash(password: string): Promise<string> {
    return bcrypt.hash(password, SALT_ROUNDS);
  }

  static compare(password: string, hash: string): Promise<boolean> {
    return bcrypt.compare(password, hash);
  }

  /** Like `compare`, but still spends the bcrypt time when `hash` is missing. */
  static async compareOrDummy(password: string, hash: string | null | undefined): Promise<boolean> {
    if (hash) return bcrypt.compare(password, hash);
    dummyHash ??= bcrypt.hash(Math.random().toString(36), SALT_ROUNDS);
    await bcrypt.compare(password, await dummyHash);
    return false;
  }
}
