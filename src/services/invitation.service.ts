import MembershipRepo from "../repositories/membership.repository";
import UserRepo from "../repositories/user.repository";
import ApiError from "../utils/api-error.util";
import AuthService, { AuthResult, SessionContext } from "./auth.service";

const NOT_FOUND = "Invitation not found.";

/**
 * Businesses inviting someone who already has an account: they see the
 * invitations once signed in, and accept or decline each (pos-api#59).
 */
export default class InvitationService {
  static async list(userId: string) {
    return MembershipRepo.listInvitations(userId);
  }

  /** One of this person's pending invitations, from a business still in use; 404 for anything else. */
  private static async pending(userId: string, membershipId: string) {
    const invited = (await MembershipRepo.listInvitations(userId)).some((i) => i.membershipId === membershipId);
    const membership = invited ? await MembershipRepo.findById(membershipId) : null;
    if (!membership) throw new ApiError(404, NOT_FOUND);
    return membership;
  }

  /** Joins the business and switches the session into it. */
  static async accept(userId: string, membershipId: string, ctx: SessionContext): Promise<AuthResult> {
    const membership = await this.pending(userId, membershipId);
    await AuthService.joined(membership);
    const user = await UserRepo.findById(userId);
    return AuthService.issueSession(user!, ctx, membership.businessId);
  }

  /** Says no: set aside as if removed; the business can invite them again. */
  static async decline(userId: string, membershipId: string) {
    const membership = await this.pending(userId, membershipId);
    await MembershipRepo.update(membership.id, { status: "REMOVED" });
  }
}
