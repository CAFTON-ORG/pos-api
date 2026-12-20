import prisma from "../utils/prisma";
import type { AuthProvider, Prisma } from "../generated/prisma/client";

type Db = Prisma.TransactionClient | typeof prisma;

const withAuths = { auths: true } satisfies Prisma.UserInclude;

/** What the signed-in person may see about their own account — never auth rows. */
const accountFields = {
  id: true,
  email: true,
  name: true,
  emailVerifiedAt: true,
  lastLoginAt: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.UserSelect;

/**
 * Accounts: who a person is, across every business. What they can do in a
 * business is their membership there (MembershipRepo).
 */
export default class UserRepo {
  static async findById(id: string, db: Db = prisma) {
    return db.user.findUnique({ where: { id }, include: withAuths });
  }

  static async findByEmail(email: string, db: Db = prisma) {
    return db.user.findUnique({ where: { email }, include: withAuths });
  }

  static async findByProviderAccount(provider: AuthProvider, providerAccountId: string) {
    const auth = await prisma.userAuth.findFirst({
      where: { provider, providerAccountId },
      include: { user: { include: withAuths } },
    });
    return auth?.user ?? null;
  }

  static async findAccount(id: string) {
    return prisma.user.findUnique({ where: { id }, select: accountFields });
  }

  static async create(
    input: {
      email: string;
      name: string;
      emailVerifiedAt?: Date | null;
      termsAcceptedAt?: Date;
      termsVersion?: string;
      auth?: Prisma.UserAuthCreateWithoutUserInput;
    },
    db: Db = prisma,
  ) {
    const { auth, ...user } = input;
    return db.user.create({
      data: { ...user, ...(auth && { auths: { create: auth } }) },
      include: withAuths,
    });
  }

  static async update(
    id: string,
    data: { name?: string; emailVerifiedAt?: Date; termsAcceptedAt?: Date; termsVersion?: string },
    db: Db = prisma,
  ) {
    return db.user.update({ where: { id }, data, include: withAuths });
  }

  static async touchLastLogin(id: string) {
    await prisma.user.update({ where: { id }, data: { lastLoginAt: new Date() } });
  }
}
