import prisma from "../utils/prisma";
import type { AuthProvider, Permission, Prisma, Role, UserStatus } from "../generated/prisma/client";

const withAuths = { auths: true } satisfies Prisma.UserInclude;

// Everything an API response may show about a user — never auth rows.
const publicFields = {
  id: true,
  email: true,
  name: true,
  role: true,
  status: true,
  permissions: true,
  lastLoginAt: true,
  createdAt: true,
  updatedAt: true,
  // The locations an employee works at (none: the default location only).
  locations: { select: { location: { select: { id: true, name: true } } }, orderBy: { createdAt: "asc" } },
} satisfies Prisma.UserSelect;

type PublicUserRow = Prisma.UserGetPayload<{ select: typeof publicFields }>;
export type PublicUser = Omit<PublicUserRow, "locations"> & { locations: { id: string; name: string }[] };

const toPublic = (user: PublicUserRow): PublicUser => ({ ...user, locations: user.locations.map((l) => l.location) });

export const EMPLOYEE_SORTS = ["created", "name", "lastLogin"] as const;
export type EmployeeSort = (typeof EMPLOYEE_SORTS)[number];

/** Name or email contains the term, ignoring case. */
function searchWhere(search?: string): Prisma.UserWhereInput {
  return search
    ? {
        OR: [
          { email: { contains: search, mode: "insensitive" } },
          { name: { contains: search, mode: "insensitive" } },
        ],
      }
    : {};
}

export default class UserRepo {
  static async findById(id: string) {
    return prisma.user.findUnique({ where: { id }, include: withAuths });
  }

  static async findByEmail(email: string) {
    return prisma.user.findUnique({ where: { email }, include: withAuths });
  }

  static async findByProviderAccount(provider: AuthProvider, providerAccountId: string) {
    const auth = await prisma.userAuth.findFirst({
      where: { provider, providerAccountId },
      include: { user: { include: withAuths } },
    });
    return auth?.user ?? null;
  }

  static async findPublicById(id: string): Promise<PublicUser | null> {
    const user = await prisma.user.findUnique({ where: { id }, select: publicFields });
    return user && toPublic(user);
  }

  static async listPaginated({
    page,
    pageSize,
    search,
    role,
    status,
    sort = "created",
    dir = "desc",
  }: {
    page: number;
    pageSize: number;
    search?: string;
    role?: Role;
    status?: UserStatus;
    sort?: EmployeeSort;
    dir?: "asc" | "desc";
  }) {
    const where: Prisma.UserWhereInput = { role, status, ...searchWhere(search) };

    // Every sort ends on the id, so pages never overlap or skip someone.
    const orderBy: Prisma.UserOrderByWithRelationInput[] =
      sort === "name"
        ? [{ name: dir }, { id: "asc" }]
        : sort === "lastLogin"
          ? // Never signed in goes last either way: it's the least useful end of the list.
            [{ lastLoginAt: { sort: dir, nulls: "last" } }, { id: "asc" }]
          : [{ createdAt: dir }, { id: "asc" }];

    const [items, total] = await prisma.$transaction([
      prisma.user.findMany({
        where,
        select: publicFields,
        orderBy,
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      prisma.user.count({ where }),
    ]);

    return { items: items.map(toPublic), total };
  }

  /** How many accounts are in each status, among those matching `search` and `role`. */
  static async countByStatus({ search, role }: { search?: string; role?: Role }) {
    const rows = await prisma.user.groupBy({
      by: ["status"],
      where: { role, ...searchWhere(search) },
      _count: { _all: true },
    });
    const counts: Record<UserStatus, number> = { INVITED: 0, ACTIVE: 0, DISABLED: 0 };
    for (const row of rows) counts[row.status] = row._count._all;
    return counts;
  }

  static async create(input: {
    email: string;
    name: string;
    role: Role;
    status: UserStatus;
    permissions?: Permission[];
    auth?: Prisma.UserAuthCreateWithoutUserInput;
  }) {
    const { auth, ...user } = input;
    return prisma.user.create({
      data: { ...user, ...(auth && { auths: { create: auth } }) },
      include: withAuths,
    });
  }

  static async update(
    id: string,
    data: { name?: string; role?: Role; status?: UserStatus; permissions?: Permission[] },
  ) {
    return prisma.user.update({ where: { id }, data, include: withAuths });
  }

  static async touchLastLogin(id: string) {
    await prisma.user.update({ where: { id }, data: { lastLoginAt: new Date() } });
  }

  static async countActiveAdmins() {
    return prisma.user.count({ where: { role: "ADMIN", status: "ACTIVE" } });
  }
}
