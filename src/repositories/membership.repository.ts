import prisma from "../utils/prisma";
import type { MembershipRole, MembershipStatus, Permission, Prisma, Role } from "../generated/prisma/client";

type Db = Prisma.TransactionClient | typeof prisma;

const withBusiness = { business: { select: { id: true, name: true, slug: true, timezone: true } } } as const;

/** A business someone can work in right now: in use, and their membership active. */
const usableIn = { status: "ACTIVE", business: { status: "ACTIVE", deletedAt: null } } as const;

/** What a membership role can do in the access checks that speak ADMIN / EMPLOYEE: the owner is an admin. */
export function accessRole(role: MembershipRole): Role {
  return role === "EMPLOYEE" ? "EMPLOYEE" : "ADMIN";
}

export const EMPLOYEE_SORTS = ["created", "name", "lastLogin"] as const;
export type EmployeeSort = (typeof EMPLOYEE_SORTS)[number];

// Everything the employee screens show about a member — never auth rows.
const memberFields = {
  id: true,
  role: true,
  status: true,
  permissions: true,
  createdAt: true,
  updatedAt: true,
  user: { select: { id: true, email: true, name: true, lastLoginAt: true } },
  // The locations an employee works at (none: the default location only).
  locations: { select: { location: { select: { id: true, name: true } } }, orderBy: { createdAt: "asc" } },
} satisfies Prisma.MembershipSelect;

type MemberRow = Prisma.MembershipGetPayload<{ select: typeof memberFields }>;

/**
 * A person as the employee screens see them, in one business. [id] is their
 * account's id (the screens' routes use it); [role] is for access (the owner
 * is ADMIN), [membershipRole] their actual role.
 */
export type Member = {
  id: string;
  membershipId: string;
  email: string;
  name: string;
  role: Role;
  membershipRole: MembershipRole;
  status: MembershipStatus;
  permissions: Permission[];
  lastLoginAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  locations: { id: string; name: string }[];
};

const toMember = (m: MemberRow): Member => ({
  id: m.user.id,
  membershipId: m.id,
  email: m.user.email,
  name: m.user.name,
  role: accessRole(m.role),
  membershipRole: m.role,
  status: m.status,
  permissions: m.permissions,
  lastLoginAt: m.user.lastLoginAt,
  createdAt: m.createdAt,
  updatedAt: m.updatedAt,
  locations: m.locations.map((l) => l.location),
});

type MemberFilters = { businessId: string; search?: string; role?: Role; status?: MembershipStatus };

/** Members matching the filters. Former members (REMOVED) only when asked for by status. */
function memberWhere({ businessId, search, role, status }: MemberFilters): Prisma.MembershipWhereInput {
  return {
    businessId,
    status: status ?? { not: "REMOVED" },
    ...(role && { role: role === "ADMIN" ? { in: ["OWNER", "ADMIN"] } : "EMPLOYEE" }),
    ...(search && {
      user: {
        OR: [{ email: { contains: search, mode: "insensitive" } }, { name: { contains: search, mode: "insensitive" } }],
      },
    }),
  };
}

export default class MembershipRepo {
  /**
   * The membership a new session works in: the preferred business if the
   * person is an active member of it and it is in use, else the one they
   * worked in last. Null when they don't belong to any business in use.
   */
  static async forSession(userId: string, preferredBusinessId?: string | null) {
    const usable = { userId, ...usableIn };
    if (preferredBusinessId) {
      const preferred = await prisma.membership.findFirst({
        where: { ...usable, businessId: preferredBusinessId },
        include: withBusiness,
      });
      if (preferred) return preferred;
    }
    return prisma.membership.findFirst({
      where: usable,
      orderBy: [{ lastActiveAt: { sort: "desc", nulls: "last" } }, { createdAt: "asc" }],
      include: withBusiness,
    });
  }

  /** An active membership in a business in use, or null. */
  static async findUsable(userId: string, businessId: string) {
    return prisma.membership.findFirst({ where: { userId, businessId, ...usableIn }, include: withBusiness });
  }

  static async find(userId: string, businessId: string, db: Db = prisma) {
    return db.membership.findUnique({
      where: { userId_businessId: { userId, businessId } },
      include: { ...withBusiness, user: { include: { auths: { select: { provider: true } } } } },
    });
  }

  static async findById(id: string, db: Db = prisma) {
    return db.membership.findUnique({
      where: { id },
      include: { ...withBusiness, user: { include: { auths: { select: { provider: true } } } } },
    });
  }

  /** Records that the person is working in this business now, and lands them here next time. */
  static async touch(membership: { id: string; userId: string; businessId: string }) {
    await prisma.$transaction([
      prisma.membership.update({ where: { id: membership.id }, data: { lastActiveAt: new Date() } }),
      prisma.user.update({ where: { id: membership.userId }, data: { lastBusinessId: membership.businessId } }),
    ]);
  }

  /** The businesses someone can work in, most recently used first. */
  static async listMine(userId: string) {
    const rows = await prisma.membership.findMany({
      where: { userId, ...usableIn },
      orderBy: [{ lastActiveAt: { sort: "desc", nulls: "last" } }, { createdAt: "asc" }],
      include: withBusiness,
    });
    return rows.map((m) => ({
      ...m.business,
      membershipId: m.id,
      role: m.role,
      lastActiveAt: m.lastActiveAt,
    }));
  }

  /** Businesses that invited someone and are waiting for an answer. */
  static async listInvitations(userId: string) {
    const rows = await prisma.membership.findMany({
      where: { userId, status: "INVITED", business: { status: "ACTIVE", deletedAt: null } },
      orderBy: { createdAt: "desc" },
      include: withBusiness,
    });
    return rows.map((m) => ({ membershipId: m.id, role: m.role, invitedAt: m.updatedAt, business: m.business }));
  }

  // ─── The employee screens ────────────────────────────────────────────────

  static async listMembers({
    page,
    pageSize,
    sort = "created",
    dir = "desc",
    ...filters
  }: MemberFilters & { page: number; pageSize: number; sort?: EmployeeSort; dir?: "asc" | "desc" }) {
    const where = memberWhere(filters);
    // Every sort ends on the id, so pages never overlap or skip someone.
    const orderBy: Prisma.MembershipOrderByWithRelationInput[] =
      sort === "name"
        ? [{ user: { name: dir } }, { id: "asc" }]
        : sort === "lastLogin"
          ? // Never signed in goes last either way: it's the least useful end of the list.
            [{ user: { lastLoginAt: { sort: dir, nulls: "last" } } }, { id: "asc" }]
          : [{ createdAt: dir }, { id: "asc" }];
    const [rows, total] = await prisma.$transaction([
      prisma.membership.findMany({
        where,
        select: memberFields,
        orderBy,
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      prisma.membership.count({ where }),
    ]);
    return { items: rows.map(toMember), total };
  }

  /** How many members are in each status, among those matching `search` and `role`. */
  static async countByStatus(filters: Omit<MemberFilters, "status">) {
    const { status: _all, ...where } = memberWhere(filters);
    const rows = await prisma.membership.groupBy({ by: ["status"], where, _count: { _all: true } });
    const counts: Record<MembershipStatus, number> = { INVITED: 0, ACTIVE: 0, DISABLED: 0, REMOVED: 0 };
    for (const row of rows) counts[row.status] = row._count._all;
    return counts;
  }

  /** A member of the business as the employee screens show them; null for anyone else. */
  static async findMember(businessId: string, userId: string): Promise<Member | null> {
    const row = await prisma.membership.findUnique({
      where: { userId_businessId: { userId, businessId } },
      select: memberFields,
    });
    return row && toMember(row);
  }

  static async create(
    data: {
      userId: string;
      businessId: string;
      role: MembershipRole;
      status: MembershipStatus;
      permissions?: Permission[];
    },
    db: Db = prisma,
  ) {
    return db.membership.create({ data });
  }

  static async update(
    id: string,
    data: { role?: MembershipRole; status?: MembershipStatus; permissions?: Permission[] },
    db: Db = prisma,
  ) {
    return db.membership.update({ where: { id }, data });
  }

  /** Replaces a member's assigned locations. */
  static async setLocations(membershipId: string, locationIds: string[]) {
    await prisma.$transaction([
      prisma.membershipLocation.deleteMany({ where: { membershipId } }),
      prisma.membershipLocation.createMany({ data: locationIds.map((locationId) => ({ membershipId, locationId })) }),
    ]);
  }

  /** The locations someone was assigned in a business. Empty means its default location only. */
  static async assignedLocationIds(userId: string, businessId: string) {
    const rows = await prisma.membershipLocation.findMany({
      where: { membership: { userId, businessId } },
      select: { locationId: true },
    });
    return rows.map((r) => r.locationId);
  }

  static async countOwned(userId: string) {
    return prisma.membership.count({
      where: { userId, role: "OWNER", business: { deletedAt: null } },
    });
  }
}
