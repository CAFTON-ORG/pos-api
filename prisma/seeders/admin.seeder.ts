import prisma from "../../src/utils/prisma";
import PasswordUtil from "../../src/utils/password.util";
import BusinessRepo from "../../src/repositories/business.repository";
import MembershipRepo from "../../src/repositories/membership.repository";
import TenantContext from "../../src/utils/tenant-context";

/**
 * The first admin's account (the store owner), from ADMIN_EMAIL. With
 * ADMIN_PASSWORD set, it gets that password; without it, the owner signs in
 * with Google using ADMIN_EMAIL. An existing account is reused. Returns its id.
 *
 * Inside a business (TenantContext.run) the admin also joins it: as its OWNER
 * when it has none (and `owner` isn't false), else as an ADMIN.
 */
export async function seedAdmin({ owner = true }: { owner?: boolean } = {}): Promise<string> {
  const email = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  const name = process.env.ADMIN_NAME || "Store Admin";
  const password = process.env.ADMIN_PASSWORD;

  if (!email) throw new Error("Set ADMIN_EMAIL in .env to seed the first admin.");
  if (password && password.length < 8) throw new Error("ADMIN_PASSWORD must be at least 8 characters.");

  let user = await prisma.user.findUnique({ where: { email } });
  if (!user) {
    user = await prisma.user.create({
      data: {
        email,
        name,
        ...(password && {
          emailVerifiedAt: new Date(),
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

  const { scoped, businessId } = TenantContext.current();
  if (scoped && businessId && !(await MembershipRepo.find(user.id, businessId))) {
    const asOwner = owner && !(await BusinessRepo.hasOwner(businessId));
    await MembershipRepo.create({
      userId: user.id,
      businessId,
      role: asOwner ? "OWNER" : "ADMIN",
      // Without a password they become ACTIVE on their first Google sign-in.
      status: password ? "ACTIVE" : "INVITED",
    });
    process.stdout.write(`${email} joined the business as its ${asOwner ? "owner" : "admin"}.\n`);
  }
  return user.id;
}
