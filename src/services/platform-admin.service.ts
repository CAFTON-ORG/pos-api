import prisma from "../utils/prisma";
import ApiError from "../utils/api-error.util";
import JwtUtil from "../utils/jwt.util";
import PasswordUtil from "../utils/password.util";
import RedisUtil from "../utils/redis.util";
import RedisKeys from "../utils/redis-keys.util";
import durationToMs from "../utils/duration.util";
import EmailTemplates from "../utils/email-templates.util";
import { sendEmail } from "../utils/mailer";
import logger from "../utils/logger";
import BusinessRequestRepo from "../repositories/business-request.repository";
import AuthService from "./auth.service";
import BusinessService, { NewBusiness } from "./business.service";
import { PLATFORM_ADMIN_TOKEN_EXPIRY, WEB_APP_URL } from "../config";
import type { BusinessRequestStatus, BusinessStatus, Prisma } from "../generated/prisma/client";

type Page = { page: number; pageSize: number };

const INVALID_CREDENTIALS = "Invalid email or password.";
const USER_NOT_FOUND = "User not found.";

/** Every account the platform admin lists: never auth rows, never deleted accounts. */
const userFields = {
  id: true,
  name: true,
  email: true,
  emailVerifiedAt: true,
  lastLoginAt: true,
  blockedAt: true,
  createdAt: true,
  auths: { select: { provider: true } },
  memberships: {
    where: { status: { not: "REMOVED" }, business: { deletedAt: null } },
    select: { role: true },
  },
} satisfies Prisma.UserSelect;

type UserRow = Prisma.UserGetPayload<{ select: typeof userFields }>;

const toUser = ({ auths, memberships, ...user }: UserRow) => ({
  ...user,
  status: user.blockedAt ? ("BLOCKED" as const) : ("ACTIVE" as const),
  providers: auths.map((a) => a.provider),
  businessesOwned: memberships.filter((m) => m.role === "OWNER").length,
  businessesJoined: memberships.filter((m) => m.role !== "OWNER").length,
});

/** Logged, not thrown: the decision stands whether or not the email goes out. */
async function notify(to: string, subject: string, html: string) {
  try {
    await sendEmail({ to, subject, html });
  } catch (error) {
    logger.error(`[platform] could not email ${to}: ${(error as Error).message}`);
  }
}

/**
 * The platform itself, for the pos-admin app: its admins sign in here, and see
 * and manage every account and business. Nothing here runs inside a business
 * (no TenantContext), so it never touches a business's own records directly.
 */
export default class PlatformAdminService {
  // ─── Sign-in ───────────────────────────────────────────────────────────────

  static async login(rawEmail: string, password: string) {
    const email = rawEmail.trim().toLowerCase();
    const admin = await prisma.platformAdmin.findUnique({ where: { email } });
    const valid = await PasswordUtil.compareOrDummy(password, admin?.passwordHash);
    if (!admin || !valid) throw new ApiError(401, INVALID_CREDENTIALS);

    await prisma.platformAdmin.update({ where: { id: admin.id }, data: { lastLoginAt: new Date() } });
    return {
      accessToken: JwtUtil.signPlatformAdminToken(admin.id),
      admin: { id: admin.id, name: admin.name, email: admin.email },
    };
  }

  /** Every token this admin holds stops working now. */
  static async logout(adminId: string) {
    await RedisUtil.useConnection().set(RedisKeys.platformAdminRevokedBefore(adminId), String(Date.now()), {
      EX: Math.ceil(durationToMs(PLATFORM_ADMIN_TOKEN_EXPIRY) / 1000),
    });
  }

  static async me(adminId: string) {
    const admin = await prisma.platformAdmin.findUnique({
      where: { id: adminId },
      select: { id: true, name: true, email: true, lastLoginAt: true },
    });
    if (!admin) throw new ApiError(401, "Unauthorized");
    return admin;
  }

  // ─── Overview ──────────────────────────────────────────────────────────────

  static async stats() {
    const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const live = { deletedAt: null };
    const [users, blocked, newUsers, businesses, archived, pending] = await prisma.$transaction([
      prisma.user.count({ where: live }),
      prisma.user.count({ where: { ...live, blockedAt: { not: null } } }),
      prisma.user.count({ where: { ...live, createdAt: { gte: weekAgo } } }),
      prisma.business.count({ where: { status: "ACTIVE" } }),
      prisma.business.count({ where: { status: "ARCHIVED" } }),
      prisma.businessRequest.count({ where: { status: "PENDING" } }),
    ]);
    return {
      users: { total: users, blocked, newThisWeek: newUsers },
      businesses: { active: businesses, archived },
      requests: { pending },
    };
  }

  // ─── Users ─────────────────────────────────────────────────────────────────

  static async listUsers({
    page,
    pageSize,
    search,
    status,
  }: Page & { search?: string; status?: "ACTIVE" | "BLOCKED" }) {
    const where: Prisma.UserWhereInput = {
      deletedAt: null,
      ...(status === "BLOCKED" && { blockedAt: { not: null } }),
      ...(status === "ACTIVE" && { blockedAt: null }),
      ...(search && {
        OR: [{ email: { contains: search, mode: "insensitive" } }, { name: { contains: search, mode: "insensitive" } }],
      }),
    };
    const [rows, total] = await prisma.$transaction([
      prisma.user.findMany({
        where,
        select: userFields,
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      prisma.user.count({ where }),
    ]);
    return { items: rows.map(toUser), total, page, pageSize };
  }

  /** One account, with every business they're part of and their business requests. */
  static async getUser(userId: string) {
    const row = await prisma.user.findFirst({ where: { id: userId, deletedAt: null }, select: userFields });
    if (!row) throw new ApiError(404, USER_NOT_FOUND);
    const [memberships, requests] = await Promise.all([
      prisma.membership.findMany({
        where: { userId },
        orderBy: { createdAt: "asc" },
        select: {
          id: true,
          role: true,
          status: true,
          createdAt: true,
          business: { select: { id: true, name: true, slug: true, status: true } },
        },
      }),
      prisma.businessRequest.findMany({
        where: { userId },
        orderBy: { createdAt: "desc" },
        take: 20,
        select: { id: true, name: true, status: true, createdAt: true, decidedAt: true, rejectionReason: true },
      }),
    ]);
    return { ...toUser(row), memberships, requests };
  }

  private static async findLiveUser(userId: string) {
    const user = await prisma.user.findFirst({ where: { id: userId, deletedAt: null } });
    if (!user) throw new ApiError(404, USER_NOT_FOUND);
    return user;
  }

  /** Blocks the account everywhere and signs it out at once. Their businesses keep working for their staff. */
  static async blockUser(userId: string) {
    const user = await this.findLiveUser(userId);
    if (!user.blockedAt) await prisma.user.update({ where: { id: userId }, data: { blockedAt: new Date() } });
    await AuthService.revokeAll(userId);
    return this.getUser(userId);
  }

  static async unblockUser(userId: string) {
    await this.findLiveUser(userId);
    await prisma.user.update({ where: { id: userId }, data: { blockedAt: null } });
    return this.getUser(userId);
  }

  /**
   * Deletes an account. The row stays, because sales and other records point
   * at it (its name keeps showing on them), but it can never sign in again:
   * its sign-in methods and sessions go, its email is scrubbed (so the address
   * is free to sign up again), it leaves every business, its waiting requests
   * are cancelled, and the businesses it owns are deleted (archived, as when
   * an owner deletes one), signing everyone out of them.
   */
  static async deleteUser(userId: string) {
    await this.findLiveUser(userId);
    const owned = await prisma.membership.findMany({
      where: { userId, role: "OWNER", business: { deletedAt: null } },
      select: { businessId: true },
    });
    const ownedIds = owned.map((m) => m.businessId);
    const now = new Date();

    await prisma.$transaction(async (tx) => {
      await tx.business.updateMany({
        where: { id: { in: ownedIds } },
        data: { status: "ARCHIVED", deletedAt: now },
      });
      await tx.membership.updateMany({ where: { userId }, data: { status: "REMOVED" } });
      await tx.membershipLocation.deleteMany({ where: { membership: { userId } } });
      await tx.businessRequest.updateMany({
        where: { userId, status: "PENDING" },
        data: { status: "CANCELLED", decidedAt: now },
      });
      await tx.userAuth.deleteMany({ where: { userId } });
      await tx.user.update({
        where: { id: userId },
        data: { email: `deleted-${userId}@deleted.invalid`, deletedAt: now, lastBusinessId: null },
      });
    });

    await AuthService.revokeAll(userId);
    for (const businessId of ownedIds) await AuthService.revokeBusiness(businessId);
    return { id: userId, businessesDeleted: ownedIds.length };
  }

  // ─── Businesses ────────────────────────────────────────────────────────────

  static async listBusinesses({
    page,
    pageSize,
    search,
    status,
  }: Page & { search?: string; status?: BusinessStatus }) {
    const where: Prisma.BusinessWhereInput = {
      ...(status && { status }),
      ...(search && {
        OR: [
          { name: { contains: search, mode: "insensitive" } },
          { slug: { contains: search, mode: "insensitive" } },
          {
            memberships: {
              some: { role: "OWNER", user: { email: { contains: search, mode: "insensitive" } } },
            },
          },
        ],
      }),
    };
    const [rows, total] = await prisma.$transaction([
      prisma.business.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
        skip: (page - 1) * pageSize,
        take: pageSize,
        select: {
          id: true,
          name: true,
          slug: true,
          status: true,
          timezone: true,
          createdAt: true,
          deletedAt: true,
          memberships: {
            where: { status: { not: "REMOVED" } },
            select: { role: true, user: { select: { id: true, name: true, email: true, deletedAt: true } } },
          },
          request: { select: { id: true } },
        },
      }),
      prisma.business.count({ where }),
    ]);
    const items = rows.map(({ memberships, request, ...business }) => {
      const owner = memberships.find((m) => m.role === "OWNER")?.user ?? null;
      return {
        ...business,
        owner: owner && { id: owner.id, name: owner.name, email: owner.email, deleted: !!owner.deletedAt },
        members: memberships.length,
        approvedRequestId: request?.id ?? null,
      };
    });
    return { items, total, page, pageSize };
  }

  // ─── Business requests ─────────────────────────────────────────────────────

  static async listRequests(query: Page & { search?: string; status?: BusinessRequestStatus }) {
    const { items, total } = await BusinessRequestRepo.list(query);
    return { items, total, page: query.page, pageSize: query.pageSize };
  }

  /**
   * Approves a request: the business is made for the person, exactly as
   * creating it themselves would (owner membership, store, units…), and they
   * hear by email. The request is claimed first, so two admins approving at
   * once can't make two businesses.
   */
  static async approveRequest(adminId: string, requestId: string) {
    const request = await BusinessRequestRepo.findById(requestId);
    if (!request) throw new ApiError(404, "Request not found.");
    if (request.status !== "PENDING") throw new ApiError(409, "This request was already decided.");
    if (request.user.deletedAt) throw new ApiError(409, "This account was deleted. Reject the request instead.");
    if (request.user.blockedAt) throw new ApiError(409, "This account is blocked. Unblock it first, or reject.");

    if (!(await BusinessRequestRepo.decide(requestId, { status: "APPROVED", decidedById: adminId }))) {
      throw new ApiError(409, "This request was already decided.");
    }
    let businessId: string;
    try {
      const business = await BusinessService.createBusiness(request.userId, request.details as NewBusiness);
      businessId = business.id;
    } catch (error) {
      // Nothing was made: put it back for another try.
      await prisma.businessRequest.update({
        where: { id: requestId },
        data: { status: "PENDING", decidedById: null, decidedAt: null },
      });
      throw error;
    }
    await prisma.businessRequest.update({ where: { id: requestId }, data: { businessId } });

    await notify(
      request.user.email,
      `${request.name} is approved`,
      EmailTemplates.businessRequestApproved(request.user.name, request.name, `${WEB_APP_URL}/businesses`),
    );
    return { id: requestId, status: "APPROVED" as const, businessId };
  }

  static async rejectRequest(adminId: string, requestId: string, reason: string | null) {
    const request = await BusinessRequestRepo.findById(requestId);
    if (!request) throw new ApiError(404, "Request not found.");
    const decided = await BusinessRequestRepo.decide(requestId, {
      status: "REJECTED",
      decidedById: adminId,
      rejectionReason: reason,
    });
    if (!decided) throw new ApiError(409, "This request was already decided.");

    if (!request.user.deletedAt) {
      await notify(
        request.user.email,
        "Business request not approved",
        EmailTemplates.businessRequestRejected(request.user.name, request.name, reason),
      );
    }
    return { id: requestId, status: "REJECTED" as const };
  }
}
