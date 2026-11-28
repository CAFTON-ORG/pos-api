import UserRepo from "../repositories/user.repository";
import MembershipRepo, { type EmployeeSort } from "../repositories/membership.repository";
import BusinessRepo from "../repositories/business.repository";
import AuthService from "./auth.service";
import RedisUtil from "../utils/redis.util";
import RedisKeys, { INVITE_TTL_SECONDS } from "../utils/redis-keys.util";
import TokenUtil from "../utils/token.util";
import EmailTemplates from "../utils/email-templates.util";
import { sendEmail } from "../utils/mailer";
import ApiError from "../utils/api-error.util";
import logger from "../utils/logger";
import TenantContext from "../utils/tenant-context";
import { isDev, WEB_APP_URL } from "../config";
import PermissionUtil from "../utils/permission.util";
import LocationService from "./location.service";
import type { MembershipStatus, Permission, Role } from "../generated/prisma/client";

const NOT_FOUND = "Employee not found.";

/** Who is acting on the employee screens: their account and role in the business. */
export type Actor = { id: string; membershipRole: string | null };

type Membership = NonNullable<Awaited<ReturnType<typeof MembershipRepo.find>>>;

/**
 * The people of the current business (see TenantContext): its members, each
 * with a role, status, permissions and locations here and nowhere else
 * (pos-api#59). An account can belong to many businesses.
 */
export default class EmployeeService {
  private static business() {
    return TenantContext.businessId();
  }

  static async list(params: {
    page: number;
    pageSize: number;
    search?: string;
    role?: Role;
    status?: MembershipStatus;
    sort?: EmployeeSort;
    dir?: "asc" | "desc";
  }) {
    const { items, total } = await MembershipRepo.listMembers({ businessId: this.business(), ...params });
    return { items, total, page: params.page, pageSize: params.pageSize };
  }

  /** `{ INVITED, ACTIVE, DISABLED, REMOVED }` for the same search and role as the list, for the status filter. */
  static async counts(params: { search?: string; role?: Role }) {
    return MembershipRepo.countByStatus({ businessId: this.business(), ...params });
  }

  static async get(id: string) {
    const member = await MembershipRepo.findMember(this.business(), id);
    if (!member) throw new ApiError(404, NOT_FOUND);
    return member;
  }

  /**
   * Invites someone by email. A new email gets an account (no password yet)
   * and a set-password link; an existing account gets a "join this business"
   * email and accepts from their invitations once signed in. Someone who left
   * or was removed can be invited again. `permissions` only means something
   * for an employee; admins have everything.
   */
  static async invite(input: {
    email: string;
    name: string;
    role: Role;
    permissions?: Permission[];
    locationIds?: string[];
  }) {
    const businessId = this.business();
    const email = AuthService.normalizeEmail(input.email);
    const locationIds =
      input.role === "EMPLOYEE" && input.locationIds?.length
        ? await LocationService.assertAssignable(input.locationIds)
        : [];
    const access = {
      role: input.role,
      status: "INVITED" as const,
      permissions: input.role === "EMPLOYEE" ? input.permissions ?? [] : [],
    };

    let user = await UserRepo.findByEmail(email);
    let membership = user ? await MembershipRepo.find(user.id, businessId) : null;
    if (membership && membership.status !== "REMOVED") {
      throw new ApiError(409, "That person is already part of this business.");
    }
    if (!user) user = await UserRepo.create({ email, name: input.name.trim() });
    const membershipId = membership
      ? (await MembershipRepo.update(membership.id, access)).id
      : (await MembershipRepo.create({ userId: user.id, businessId, ...access })).id;
    await MembershipRepo.setLocations(membershipId, locationIds);
    membership = (await MembershipRepo.findById(membershipId))!;

    const inviteSent = await this.sendInvite(membership);
    return { user: await MembershipRepo.findMember(businessId, user.id), inviteSent };
  }

  static async resendInvite(id: string) {
    const membership = await this.membership(id);
    if (membership.status !== "INVITED") throw new ApiError(400, "This employee has already joined.");
    return { inviteSent: await this.sendInvite(membership) };
  }

  static async update(
    actor: Actor,
    id: string,
    input: { name?: string; role?: Role; permissions?: Permission[]; locationIds?: string[] },
  ) {
    const membership = await this.membership(id);
    this.assertCanManage(actor, membership);
    const role = input.role ?? (membership.role === "EMPLOYEE" ? "EMPLOYEE" : "ADMIN");
    // Admins work everywhere and have no assigned locations; becoming one clears them.
    const locationIds =
      role === "ADMIN"
        ? input.role === "ADMIN" || input.locationIds !== undefined
          ? []
          : undefined
        : input.locationIds && (await LocationService.assertAssignable(input.locationIds));

    const roleChanged = input.role !== undefined && input.role !== membership.role;
    if (roleChanged && actor.id === id) throw new ApiError(400, "You can't change your own role.");
    const permissionsChanged =
      input.permissions !== undefined && !PermissionUtil.sameSet(input.permissions, membership.permissions);

    // A name belongs to the account: an admin can fix it only before the person has signed in.
    const name = input.name?.trim();
    if (name !== undefined && name !== membership.user.name) {
      if (membership.user.auths.length > 0) throw new ApiError(400, "They manage their own name in their account.");
      await UserRepo.update(membership.userId, { name });
    }
    await MembershipRepo.update(membership.id, { role: input.role, permissions: input.permissions });
    if (locationIds !== undefined) await MembershipRepo.setLocations(membership.id, locationIds);
    // Old access tokens still carry the old role and permissions; make them sign in here again.
    if (roleChanged || permissionsChanged) await AuthService.revokeMembership(membership);

    return MembershipRepo.findMember(membership.businessId, id);
  }

  /** Blocks them in this business only; they keep working in their others. */
  static async disable(actor: Actor, id: string) {
    if (actor.id === id) throw new ApiError(400, "You can't disable your own account.");
    const membership = await this.membership(id);
    this.assertCanManage(actor, membership);
    if (membership.status !== "DISABLED") {
      await MembershipRepo.update(membership.id, { status: "DISABLED" });
      await AuthService.revokeMembership(membership);
    }
    return MembershipRepo.findMember(membership.businessId, id);
  }

  static async enable(actor: Actor, id: string) {
    const membership = await this.membership(id);
    this.assertCanManage(actor, membership);
    if (membership.status === "DISABLED") {
      // Someone disabled before they ever set a password or used Google goes
      // back to INVITED, not ACTIVE — they still have no way to sign in.
      await MembershipRepo.update(membership.id, {
        status: membership.user.auths.length > 0 ? "ACTIVE" : "INVITED",
      });
    }
    return MembershipRepo.findMember(membership.businessId, id);
  }

  /**
   * Takes them out of the business. Their sales and other records keep their
   * name; they show as a former member and can be invited again.
   */
  static async remove(actor: Actor, id: string) {
    if (actor.id === id) throw new ApiError(400, "To leave the business, use Leave business in Settings.");
    const membership = await this.membership(id);
    this.assertCanManage(actor, membership);
    await MembershipRepo.update(membership.id, { status: "REMOVED" });
    await MembershipRepo.setLocations(membership.id, []);
    await AuthService.revokeMembership(membership);
    return MembershipRepo.findMember(membership.businessId, id);
  }

  static async forceSignOut(actor: Actor, id: string) {
    const membership = await this.membership(id);
    this.assertCanManage(actor, membership);
    await AuthService.revokeMembership(membership);
  }

  private static async membership(userId: string): Promise<Membership> {
    const membership = await MembershipRepo.find(userId, this.business());
    if (!membership || membership.status === "REMOVED") throw new ApiError(404, NOT_FOUND);
    return membership;
  }

  /** Nobody changes the owner here (see transfer ownership); only the owner changes an admin. */
  private static assertCanManage(actor: Actor, target: Membership) {
    if (target.role === "OWNER") {
      throw new ApiError(403, "The owner can't be changed here. They can hand the business over in Settings.");
    }
    if (target.role === "ADMIN" && actor.membershipRole !== "OWNER" && actor.id !== target.userId) {
      throw new ApiError(403, "Only the owner can change an admin.");
    }
  }

  /**
   * Emails the invite. An account that can't sign in yet gets a set-password
   * link (a token, only its hash stored, naming the membership); one that can
   * gets a "join this business" email pointing at their invitations. Returns
   * false instead of throwing when the email can't be sent, so the admin can
   * resend.
   */
  private static async sendInvite(membership: Membership): Promise<boolean> {
    const { user } = membership;
    let subject: string;
    let html: string;
    let link: string;
    if (user.auths.length === 0) {
      const token = TokenUtil.generateInviteToken();
      await RedisUtil.useConnection().set(RedisKeys.invite(TokenUtil.hash(token)), membership.id, {
        EX: INVITE_TTL_SECONDS,
      });
      link = `${WEB_APP_URL}/accept-invite?token=${token}`;
      subject = `Set up your Cafton POS account for ${membership.business.name}`;
      html = EmailTemplates.employeeInvite(user.name, membership.business.name, link, INVITE_TTL_SECONDS / 3600);
    } else {
      const business = await BusinessRepo.findById(membership.businessId);
      link = `${WEB_APP_URL}/businesses`;
      subject = `Join ${business?.name ?? "a business"} on Cafton POS`;
      html = EmailTemplates.joinBusiness(user.name, business?.name ?? "A business", link);
    }
    try {
      await sendEmail({ to: user.email, subject, html });
      return true;
    } catch (error) {
      logger.error(`[invite] could not email ${user.email}: ${(error as Error).message}`);
      // Local development usually has no mail server; surface the link instead.
      if (isDev) logger.info(`[invite] dev-only invite link for ${user.email}: ${link}`);
      return false;
    }
  }
}
