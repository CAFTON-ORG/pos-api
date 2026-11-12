import UserRepo, { type EmployeeSort } from "../repositories/user.repository";
import AuthService from "./auth.service";
import RedisUtil from "../utils/redis.util";
import RedisKeys, { INVITE_TTL_SECONDS } from "../utils/redis-keys.util";
import TokenUtil from "../utils/token.util";
import EmailTemplates from "../utils/email-templates.util";
import { sendEmail } from "../utils/mailer";
import ApiError from "../utils/api-error.util";
import logger from "../utils/logger";
import { isDev, WEB_APP_URL } from "../config";
import PermissionUtil from "../utils/permission.util";
import LocationService from "./location.service";
import StockLocationRepo from "../repositories/stock-location.repository";
import type { Permission, Role, User, UserStatus } from "../generated/prisma/client";

const NOT_FOUND = "Employee not found.";

export default class EmployeeService {
  static async list(params: {
    page: number;
    pageSize: number;
    search?: string;
    role?: Role;
    status?: UserStatus;
    sort?: EmployeeSort;
    dir?: "asc" | "desc";
  }) {
    const { items, total } = await UserRepo.listPaginated(params);
    return { items, total, page: params.page, pageSize: params.pageSize };
  }

  /** `{ INVITED, ACTIVE, DISABLED }` for the same search and role as the list, for the status filter. */
  static async counts(params: { search?: string; role?: Role }) {
    return UserRepo.countByStatus(params);
  }

  static async get(id: string) {
    const user = await UserRepo.findPublicById(id);
    if (!user) throw new ApiError(404, NOT_FOUND);
    return user;
  }

  /**
   * Creates an INVITED account and emails them a set-password link.
   * `permissions` only means something for an employee; admins have everything.
   */
  static async invite(input: {
    email: string;
    name: string;
    role: Role;
    permissions?: Permission[];
    locationIds?: string[];
  }) {
    const email = AuthService.normalizeEmail(input.email);
    if (await UserRepo.findByEmail(email)) throw new ApiError(409, "An account with that email already exists.");
    const locationIds =
      input.role === "EMPLOYEE" && input.locationIds?.length ? await LocationService.assertAssignable(input.locationIds) : [];

    const user = await UserRepo.create({
      email,
      name: input.name.trim(),
      role: input.role,
      status: "INVITED",
      permissions: input.role === "EMPLOYEE" ? (input.permissions ?? []) : [],
    });
    if (locationIds.length > 0) await StockLocationRepo.setAssigned(user.id, locationIds);
    const inviteSent = await this.sendInvite(user);

    return { user: await UserRepo.findPublicById(user.id), inviteSent };
  }

  static async resendInvite(id: string) {
    const user = await UserRepo.findById(id);
    if (!user) throw new ApiError(404, NOT_FOUND);
    if (user.status !== "INVITED") throw new ApiError(400, "This employee has already activated their account.");

    return { inviteSent: await this.sendInvite(user) };
  }

  static async update(
    actingAdminId: string,
    id: string,
    input: { name?: string; role?: Role; permissions?: Permission[]; locationIds?: string[] },
  ) {
    const user = await UserRepo.findById(id);
    if (!user) throw new ApiError(404, NOT_FOUND);
    const role = input.role ?? user.role;
    // Admins work everywhere and have no assigned locations; becoming one clears them.
    const locationIds =
      role === "ADMIN"
        ? input.role === "ADMIN" || input.locationIds !== undefined
          ? []
          : undefined
        : input.locationIds && (await LocationService.assertAssignable(input.locationIds));

    const roleChanged = input.role !== undefined && input.role !== user.role;
    if (roleChanged && user.role === "ADMIN") {
      if (actingAdminId === id) throw new ApiError(400, "You can't change your own role.");
      await this.assertNotLastActiveAdmin(user);
    }

    const permissionsChanged =
      input.permissions !== undefined && !PermissionUtil.sameSet(input.permissions, user.permissions);

    await UserRepo.update(id, { name: input.name?.trim(), role: input.role, permissions: input.permissions });
    if (locationIds !== undefined) await StockLocationRepo.setAssigned(id, locationIds);
    // Old access tokens still carry the old role and permissions; make them sign in again.
    if (roleChanged || permissionsChanged) await AuthService.revokeAll(id);

    return UserRepo.findPublicById(id);
  }

  static async disable(actingAdminId: string, id: string) {
    if (actingAdminId === id) throw new ApiError(400, "You can't disable your own account.");

    const user = await UserRepo.findById(id);
    if (!user) throw new ApiError(404, NOT_FOUND);
    if (user.status === "DISABLED") return UserRepo.findPublicById(id);
    await this.assertNotLastActiveAdmin(user);

    await UserRepo.update(id, { status: "DISABLED" });
    await AuthService.revokeAll(id);

    return UserRepo.findPublicById(id);
  }

  static async enable(id: string) {
    const user = await UserRepo.findById(id);
    if (!user) throw new ApiError(404, NOT_FOUND);
    if (user.status !== "DISABLED") return UserRepo.findPublicById(id);

    // Someone disabled before they ever set a password or used Google goes
    // back to INVITED, not ACTIVE — they still have no way to sign in.
    await UserRepo.update(id, { status: user.auths.length > 0 ? "ACTIVE" : "INVITED" });
    return UserRepo.findPublicById(id);
  }

  static async forceSignOut(id: string) {
    const user = await UserRepo.findById(id);
    if (!user) throw new ApiError(404, NOT_FOUND);
    await AuthService.revokeAll(id);
  }

  private static async assertNotLastActiveAdmin(user: User) {
    if (user.role !== "ADMIN" || user.status !== "ACTIVE") return;
    if ((await UserRepo.countActiveAdmins()) <= 1) throw new ApiError(400, "Keep at least one active admin.");
  }

  /**
   * Issues a new invite token (only its hash is stored) and emails the link.
   * Returns false instead of throwing when the email can't be sent, so the
   * account still exists and the admin can resend.
   */
  private static async sendInvite(user: User): Promise<boolean> {
    const token = TokenUtil.generateInviteToken();
    await RedisUtil.useConnection().set(RedisKeys.invite(TokenUtil.hash(token)), user.id, { EX: INVITE_TTL_SECONDS });

    const link = `${WEB_APP_URL}/accept-invite?token=${token}`;
    try {
      await sendEmail({
        to: user.email,
        subject: "Set up your Cafton POS account",
        html: EmailTemplates.employeeInvite(user.name, link, INVITE_TTL_SECONDS / 3600),
      });
      return true;
    } catch (error) {
      logger.error(`[invite] could not email ${user.email}: ${(error as Error).message}`);
      // Local development usually has no mail server; surface the link instead.
      if (isDev) logger.info(`[invite] dev-only invite link for ${user.email}: ${link}`);
      return false;
    }
  }
}
