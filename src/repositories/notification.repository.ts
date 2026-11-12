import prisma from "../utils/prisma";
import PaginationUtil, { Page } from "../utils/pagination.util";
import type { NotificationCategory, Permission, Prisma } from "../generated/prisma/client";

type Db = Prisma.TransactionClient | typeof prisma;

/** Who is reading: admins see everything; employees what their grants allow. */
export type NotificationViewer = { id: string; isAdmin: boolean; permissions: Permission[] };

/** The notifications this person may see: not ones they caused, and for an employee only granted ones. */
function visible(viewer: NotificationViewer): Prisma.NotificationWhereInput {
  return {
    OR: [{ actorId: null }, { actorId: { not: viewer.id } }],
    ...(viewer.isAdmin ? {} : { permission: { in: viewer.permissions } }),
  };
}

export default class NotificationRepo {
  static async create(db: Db, data: Prisma.NotificationUncheckedCreateInput) {
    return db.notification.create({ data });
  }

  static async list(
    viewer: NotificationViewer,
    { category, unread, ...page }: { category?: NotificationCategory; unread: boolean } & Page,
  ) {
    const where: Prisma.NotificationWhereInput = {
      AND: [
        visible(viewer),
        category ? { category } : {},
        unread ? { reads: { none: { userId: viewer.id } } } : {},
      ],
    };
    const [items, total] = await prisma.$transaction([
      prisma.notification.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: PaginationUtil.offset(page),
        take: page.pageSize,
        include: { reads: { where: { userId: viewer.id }, select: { readAt: true } } },
      }),
      prisma.notification.count({ where }),
    ]);
    return { items, total };
  }

  static async unreadCount(viewer: NotificationViewer) {
    return prisma.notification.count({ where: { AND: [visible(viewer), { reads: { none: { userId: viewer.id } } }] } });
  }

  /** True when the notification exists and this person may see it. */
  static async isVisible(viewer: NotificationViewer, id: string) {
    return (await prisma.notification.count({ where: { AND: [visible(viewer), { id }] } })) > 0;
  }

  static async markRead(userId: string, notificationId: string) {
    await prisma.notificationRead.upsert({
      where: { notificationId_userId: { notificationId, userId } },
      create: { notificationId, userId },
      update: {},
    });
  }

  /** Marks every notification this person can see as read. Returns how many were unread. */
  static async markAllRead(viewer: NotificationViewer) {
    const unread = await prisma.notification.findMany({
      where: { AND: [visible(viewer), { reads: { none: { userId: viewer.id } } }] },
      select: { id: true },
    });
    if (unread.length > 0) {
      await prisma.notificationRead.createMany({
        data: unread.map((n) => ({ notificationId: n.id, userId: viewer.id })),
        skipDuplicates: true,
      });
    }
    return unread.length;
  }
}
