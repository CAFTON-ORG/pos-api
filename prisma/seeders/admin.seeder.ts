import prisma from "../../src/utils/prisma";
import PasswordUtil from "../../src/utils/password.util";

/**
 * Creates the first admin (the store owner). With ADMIN_PASSWORD set, the
 * account is ACTIVE with a password. Without it, the account is INVITED and
 * the owner activates it by signing in with Google using ADMIN_EMAIL.
 * Does nothing if the email already exists.
 */
export async function seedAdmin() {
  const email = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  const name = process.env.ADMIN_NAME || "Store Admin";
  const password = process.env.ADMIN_PASSWORD;

  if (!email) throw new Error("Set ADMIN_EMAIL in .env to seed the first admin.");
  if (password && password.length < 8) throw new Error("ADMIN_PASSWORD must be at least 8 characters.");

  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) {
    process.stdout.write(`Admin ${email} already exists, skipping.\n`);
    return;
  }

  await prisma.user.create({
    data: {
      email,
      name,
      role: "ADMIN",
      status: password ? "ACTIVE" : "INVITED",
      ...(password && {
        auths: { create: { provider: "LOCAL", passwordHash: await PasswordUtil.hash(password) } },
      }),
    },
  });

  process.stdout.write(
    password
      ? `Created admin ${email} with a password.\n`
      : `Created admin ${email}. Sign in with Google using that email to activate it.\n`,
  );
}
