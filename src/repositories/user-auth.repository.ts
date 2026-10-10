import prisma from "../utils/prisma";
import type { AuthProvider } from "../generated/prisma/client";

export default class UserAuthRepo {
  static async create(userId: string, data: { provider: AuthProvider; passwordHash?: string; providerAccountId?: string }) {
    return prisma.userAuth.create({ data: { userId, ...data } });
  }

  static async listProviders(userId: string): Promise<AuthProvider[]> {
    const auths = await prisma.userAuth.findMany({ where: { userId }, select: { provider: true } });
    return auths.map((a) => a.provider);
  }

  /** Sets the LOCAL password, adding the LOCAL auth row if the user only had Google. */
  static async upsertPassword(userId: string, passwordHash: string) {
    return prisma.userAuth.upsert({
      where: { userId_provider: { userId, provider: "LOCAL" } },
      create: { userId, provider: "LOCAL", passwordHash },
      update: { passwordHash },
    });
  }
}
