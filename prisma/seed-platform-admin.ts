import prisma from "../src/utils/prisma";
import PasswordUtil from "../src/utils/password.util";

/**
 * yarn db:seed:platform-admin: the one platform admin account, for signing in
 * to pos-admin, from PLATFORM_ADMIN_EMAIL and PLATFORM_ADMIN_PASSWORD. Safe to
 * re-run: an existing account keeps its id, and gets the password from the
 * environment when it changed (that's how to change it).
 */
async function main() {
  const email = (process.env.PLATFORM_ADMIN_EMAIL || "").trim().toLowerCase();
  const password = process.env.PLATFORM_ADMIN_PASSWORD || "";
  const name = process.env.PLATFORM_ADMIN_NAME || "Cafton Admin";

  if (!email) throw new Error("Set PLATFORM_ADMIN_EMAIL in .env.");
  if (password.length < 12) throw new Error("Set PLATFORM_ADMIN_PASSWORD in .env (at least 12 characters).");

  const existing = await prisma.platformAdmin.findUnique({ where: { email } });
  if (!existing) {
    await prisma.platformAdmin.create({ data: { email, name, passwordHash: await PasswordUtil.hash(password) } });
    process.stdout.write(`Created platform admin ${email}.\n`);
  } else if (!(await PasswordUtil.compare(password, existing.passwordHash))) {
    await prisma.platformAdmin.update({
      where: { id: existing.id },
      data: { passwordHash: await PasswordUtil.hash(password) },
    });
    process.stdout.write(`Updated the password of platform admin ${email}.\n`);
  } else {
    process.stdout.write(`Platform admin ${email} already exists.\n`);
  }
}

main()
  .catch((error) => {
    process.stderr.write(`Seeding the platform admin failed: ${error}\n`);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
