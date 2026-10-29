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
} satisfies Prisma.UserSelect;

export type PublicUser = Prisma.UserGetPayload<{ select: typeof publicFields }>;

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
    return prisma.user.findUnique({ where: { id }, select: publicFields });
  }

  static async listPaginated({
    page,
    pageSize,
    search,
    role,
    status,
  }: {
    page: number;
    pageSize: number;
    search?: string;
    role?: Role;
    status?: UserStatus;
  }) {
    const where: Prisma.UserWhereInput = {
      role,
      status,
      ...(search && {
        OR: [
          { email: { contains: search, mode: "insensitive" } },
          { name: { contains: search, mode: "insensitive" } },
        ],
      }),
    };

    const [items, total] = await prisma.$transaction([
      prisma.user.findMany({
        where,
        select: publicFields,
        orderBy: { createdAt: "desc" },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      prisma.user.count({ where }),
    ]);

    return { items, total };
  }

  static async create(input: {
    email: string;
    name: string;
    role: Role;
    status: UserStatus;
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
