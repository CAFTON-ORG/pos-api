import prisma from "../utils/prisma";
import type { BusinessRequestStatus, Prisma } from "../generated/prisma/client";

type Db = Prisma.TransactionClient | typeof prisma;

/** What the person asking sees about their own request. */
const ownFields = {
  id: true,
  name: true,
  status: true,
  rejectionReason: true,
  createdAt: true,
  decidedAt: true,
} satisfies Prisma.BusinessRequestSelect;

/** What a platform admin sees: who asked, what for, and who decided. */
const adminFields = {
  id: true,
  name: true,
  details: true,
  status: true,
  rejectionReason: true,
  createdAt: true,
  decidedAt: true,
  businessId: true,
  user: { select: { id: true, name: true, email: true, blockedAt: true, deletedAt: true } },
  decidedBy: { select: { id: true, name: true, email: true } },
} satisfies Prisma.BusinessRequestSelect;

/** Requests to own another business (see BusinessRequest in the schema). Not business-owned rows. */
export default class BusinessRequestRepo {
  static async create(data: { userId: string; name: string; details: Prisma.InputJsonValue }) {
    return prisma.businessRequest.create({ data, select: ownFields });
  }

  static async findById(id: string, db: Db = prisma) {
    return db.businessRequest.findUnique({ where: { id }, include: { user: true } });
  }

  static async hasPending(userId: string) {
    return (await prisma.businessRequest.count({ where: { userId, status: "PENDING" } })) > 0;
  }

  /** The person's requests still worth showing: waiting, or turned down in the last 30 days. */
  static async listMine(userId: string) {
    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    return prisma.businessRequest.findMany({
      where: { userId, OR: [{ status: "PENDING" }, { status: "REJECTED", decidedAt: { gte: since } }] },
      orderBy: { createdAt: "desc" },
      select: ownFields,
    });
  }

  /**
   * Moves a request on from PENDING. Conditional on it still being pending, so
   * two admins deciding at once can't both win: false for the one who lost.
   */
  static async decide(
    id: string,
    data: {
      status: Exclude<BusinessRequestStatus, "PENDING">;
      decidedById?: string;
      rejectionReason?: string | null;
      businessId?: string;
    },
    db: Db = prisma,
  ) {
    const { count } = await db.businessRequest.updateMany({
      where: { id, status: "PENDING" },
      data: { ...data, decidedAt: new Date() },
    });
    return count === 1;
  }

  static async list({
    page,
    pageSize,
    status,
    search,
  }: {
    page: number;
    pageSize: number;
    status?: BusinessRequestStatus;
    search?: string;
  }) {
    const where: Prisma.BusinessRequestWhereInput = {
      ...(status && { status }),
      ...(search && {
        OR: [
          { name: { contains: search, mode: "insensitive" } },
          { user: { email: { contains: search, mode: "insensitive" } } },
          { user: { name: { contains: search, mode: "insensitive" } } },
        ],
      }),
    };
    const [items, total] = await prisma.$transaction([
      prisma.businessRequest.findMany({
        where,
        // Oldest first while waiting (first come, first served); newest first otherwise.
        orderBy: [{ createdAt: status === "PENDING" ? "asc" : "desc" }, { id: "asc" }],
        skip: (page - 1) * pageSize,
        take: pageSize,
        select: adminFields,
      }),
      prisma.businessRequest.count({ where }),
    ]);
    return { items, total };
  }

  static async countPending() {
    return prisma.businessRequest.count({ where: { status: "PENDING" } });
  }
}
