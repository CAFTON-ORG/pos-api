import prisma from "../utils/prisma";

export default class UserSessionRepo {
  static async create(data: {
    userId: string;
    businessId: string | null;
    tokenHash: string;
    expiresAt: Date;
    userAgent?: string;
    ip?: string;
  }) {
    return prisma.userSession.create({ data });
  }

  static async findByTokenHash(tokenHash: string) {
    return prisma.userSession.findUnique({ where: { tokenHash } });
  }

  /**
   * Marks a session as rotated. Only one caller can win: returns false if the
   * session was already replaced (or deleted) by a concurrent refresh.
   */
  static async markReplaced(id: string): Promise<boolean> {
    const { count } = await prisma.userSession.updateMany({
      where: { id, replacedAt: null },
      data: { replacedAt: new Date() },
    });
    return count === 1;
  }

  static async deleteByTokenHash(tokenHash: string) {
    await prisma.userSession.deleteMany({ where: { tokenHash } });
  }

  static async deleteAllForUser(userId: string) {
    await prisma.userSession.deleteMany({ where: { userId } });
  }

  /** Ends the sessions working in a business: everyone's, or one person's. */
  static async deleteForBusiness(businessId: string, userId?: string) {
    await prisma.userSession.deleteMany({ where: { businessId, ...(userId && { userId }) } });
  }

  /** Sessions past their expiry, and sessions working in a deleted business. */
  static async deleteExpired() {
    const { count } = await prisma.userSession.deleteMany({
      where: { OR: [{ expiresAt: { lt: new Date() } }, { business: { deletedAt: { not: null } } }] },
    });
    return count;
  }
}
