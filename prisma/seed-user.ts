import prisma from "../src/utils/prisma";
import PasswordUtil from "../src/utils/password.util";

/**
 * yarn db:seed:user: a ready-to-use account for the web app, from
 * SEED_USER_EMAIL and SEED_USER_PASSWORD (and SEED_USER_NAME). It's verified
 * and signs in with that password; with no business yet, it lands on "Set up
 * your business" like any new account. Safe to re-run: an existing account
 * keeps its id and businesses, and gets the password from the environment
 * when it changed (that's how to change it).
 */
async function main() {
  const email = (process.env.SEED_USER_EMAIL || "").trim().toLowerCase();
  const password = process.env.SEED_USER_PASSWORD || "";
  const name = process.env.SEED_USER_NAME || "Cafton";

  if (!email) throw new Error("Set SEED_USER_EMAIL in .env.");
  if (password.length < 8) throw new Error("Set SEED_USER_PASSWORD in .env (at least 8 characters).");

  const existing = await prisma.user.findUnique({
    where: { email },
    include: { auths: true },
  });
  if (!existing) {
    await prisma.user.create({
      data: {
        email,
        name,
        emailVerifiedAt: new Date(),
        auths: {
          create: {
            provider: "LOCAL",
            passwordHash: await PasswordUtil.hash(password),
          },
        },
      },
    });
    process.stdout.write(`Created ${email}.\n`);
    return;
  }

  const local = existing.auths.find((auth) => auth.provider === "LOCAL");
  if (!local?.passwordHash) {
    const passwordHash = await PasswordUtil.hash(password);
    await prisma.userAuth.upsert({
      where: { userId_provider: { userId: existing.id, provider: "LOCAL" } },
      create: { userId: existing.id, provider: "LOCAL", passwordHash },
      update: { passwordHash },
    });
    process.stdout.write(`Added a password to ${email}.\n`);
  } else if (!(await PasswordUtil.compare(password, local.passwordHash))) {
    await prisma.userAuth.update({
      where: { id: local.id },
      data: { passwordHash: await PasswordUtil.hash(password) },
    });
    process.stdout.write(`Updated the password of ${email}.\n`);
  } else {
    process.stdout.write(`${email} already exists.\n`);
  }
  if (!existing.emailVerifiedAt) {
    await prisma.user.update({
      where: { id: existing.id },
      data: { emailVerifiedAt: new Date() },
    });
  }
  if (existing.blockedAt) process.stdout.write(`Note: ${email} is blocked. Unblock it in pos-admin to sign in.\n`);
}

main()
  .catch((error) => {
    process.stderr.write(`Seeding the user failed: ${error}\n`);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
