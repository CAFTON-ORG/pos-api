import prisma from "../utils/prisma";
import TenantContext from "../utils/tenant-context";
import ApiError from "../utils/api-error.util";
import BusinessRepo from "../repositories/business.repository";
import MembershipRepo from "../repositories/membership.repository";
import UserRepo from "../repositories/user.repository";
import AuthService, { AuthResult, SessionContext } from "./auth.service";
import BusinessRequestRepo from "../repositories/business-request.repository";
import type { Prisma } from "../generated/prisma/client";

type Tx = Prisma.TransactionClient;

/**
 * How many businesses someone may own without asking. Another one needs a
 * platform admin's approval (a BusinessRequest). Deleted businesses don't count.
 */
export const FREE_BUSINESSES_PER_USER = 1;

/** The units every new business starts with; admins add their own. */
export const STARTER_UNITS = [
  { name: "Piece", symbol: "pc", precision: 0 },
  { name: "Kilogram", symbol: "kg", precision: 3 },
  { name: "Gram", symbol: "g", precision: 0 },
  { name: "Liter", symbol: "L", precision: 3 },
  { name: "Milliliter", symbol: "mL", precision: 0 },
  { name: "Meter", symbol: "m", precision: 2 },
];

/** Sample categories by kind of business, for a new business that wants a head start. */
export const SAMPLE_CATEGORIES = {
  CAFE: ["Coffee", "Tea", "Pastries", "Sandwiches", "Cold drinks"],
  RETAIL: ["Beverages", "Bakery", "Grocery", "Snacks", "Household", "Apparel", "Hardware"],
  OTHER: ["General"],
} as const;
export type BusinessKind = keyof typeof SAMPLE_CATEGORIES;

export type NewBusiness = {
  name: string;
  timezone?: string;
  /** The store's details, printed on receipts; editable later in Settings. */
  address?: string | null;
  phone?: string | null;
  tin?: string | null;
  vatRegistered?: boolean;
  /** The first location, the default ("Main store" when not given). */
  locationName?: string;
  /** Start with sample categories for this kind of business; none when left out. */
  sampleCategories?: BusinessKind;
};

const NOT_FOUND = "Business not found.";

/** Businesses: making them, moving between them, and giving them up (pos-api#58). */
export default class BusinessService {
  /**
   * Creates a business owned by `ownerId`, with everything it needs to ring
   * its first sale: the owner's membership, its store profile, its default
   * location and units (and sample categories when asked). One transaction:
   * a business is never left half made. The seed scripts make theirs here too.
   */
  static async createBusiness(ownerId: string, input: NewBusiness) {
    return prisma.$transaction(async (tx) => {
      const business = await BusinessRepo.create({ name: input.name.trim(), timezone: input.timezone }, tx);
      await TenantContext.run(business.id, () => this.setUp(tx, business.id, ownerId, input));
      return business;
    });
  }

  private static async setUp(tx: Tx, businessId: string, ownerId: string, input: NewBusiness) {
    await MembershipRepo.create({ userId: ownerId, businessId, role: "OWNER", status: "ACTIVE" }, tx);
    await tx.storeProfile.create({
      data: {
        name: input.name.trim(),
        address: input.address ?? null,
        phone: input.phone ?? null,
        tin: input.tin ?? null,
        vatRegistered: input.vatRegistered ?? false,
      },
    });
    await tx.stockLocation.create({
      data: {
        name: input.locationName?.trim() || "Main store",
        isDefault: true,
        address: input.address ?? null,
        phone: input.phone ?? null,
      },
    });
    await tx.unit.createMany({ data: STARTER_UNITS });
    if (input.sampleCategories) {
      await tx.category.createMany({ data: SAMPLE_CATEGORIES[input.sampleCategories].map((name) => ({ name })) });
    }
  }

  /**
   * POST /businesses. Everyone may own one business without asking: the first
   * is made at once and the person is switched into it (`created`). Past
   * that, the form becomes a request a platform admin approves or rejects in
   * pos-admin (`requested`); approving makes the business exactly as this would.
   */
  static async create(
    userId: string,
    input: NewBusiness,
    ctx: SessionContext,
  ): Promise<{ created: AuthResult } | { requested: Awaited<ReturnType<typeof BusinessRequestRepo.create>> }> {
    const user = await UserRepo.findById(userId);
    if (!user) throw new ApiError(401, "Your session has expired. Please sign in again.");
    if (!user.emailVerifiedAt) throw new ApiError(403, "Confirm your email before creating a business.");

    if ((await MembershipRepo.countOwned(userId)) < FREE_BUSINESSES_PER_USER) {
      const business = await this.createBusiness(userId, input);
      return { created: await AuthService.issueSession(user, ctx, business.id) };
    }

    if (await BusinessRequestRepo.hasPending(userId)) {
      throw new ApiError(409, "You already have a business waiting for approval. Wait for it, or cancel it first.");
    }
    try {
      const request = await BusinessRequestRepo.create({
        userId,
        name: input.name.trim(),
        details: { ...input, name: input.name.trim() },
      });
      return { requested: request };
    } catch (error) {
      // Two submits at once: the database allows one pending request per person.
      if ((error as { code?: string }).code === "P2002") {
        throw new ApiError(409, "You already have a business waiting for approval. Wait for it, or cancel it first.");
      }
      throw error;
    }
  }

  static async listMine(userId: string) {
    return MembershipRepo.listMine(userId);
  }

  /** The person's business requests: waiting, or recently turned down. */
  static async listMyRequests(userId: string) {
    return BusinessRequestRepo.listMine(userId);
  }

  /** Withdraws a request that's still waiting. 404 for anyone else's. */
  static async cancelRequest(userId: string, requestId: string) {
    const request = await BusinessRequestRepo.findById(requestId);
    if (!request || request.userId !== userId) throw new ApiError(404, "Request not found.");
    if (!(await BusinessRequestRepo.decide(requestId, { status: "CANCELLED" }))) {
      throw new ApiError(409, "This request was already decided.");
    }
  }

  /** New tokens working in another of the person's businesses. 404 for one they can't work in. */
  static async switchTo(userId: string, businessId: string, ctx: SessionContext): Promise<AuthResult> {
    const [user, membership] = await Promise.all([
      UserRepo.findById(userId),
      MembershipRepo.findUsable(userId, businessId),
    ]);
    if (!user) throw new ApiError(401, "Your session has expired. Please sign in again.");
    if (!membership) throw new ApiError(404, NOT_FOUND);
    return AuthService.issueSession(user, ctx, businessId);
  }

  static async update(businessId: string, input: { name?: string; timezone?: string }) {
    const business = await BusinessRepo.update(businessId, {
      ...(input.name !== undefined && { name: input.name.trim() }),
      ...(input.timezone !== undefined && { timezone: input.timezone }),
    });
    return { id: business.id, name: business.name, slug: business.slug, timezone: business.timezone };
  }

  /**
   * Hands the business to one of its active admins. The old owner stays on as
   * an admin. Both are signed out of the business so their tokens pick up the
   * new roles; the caller gets a fresh session as an admin.
   */
  static async transferOwnership(
    owner: { userId: string; businessId: string; membershipRole: string | null },
    toMembershipId: string,
    ctx: SessionContext,
  ): Promise<AuthResult> {
    if (owner.membershipRole !== "OWNER") throw new ApiError(403, "Only the owner can hand the business over.");
    const [current, target] = await Promise.all([
      MembershipRepo.find(owner.userId, owner.businessId),
      MembershipRepo.findById(toMembershipId),
    ]);
    if (!current || current.role !== "OWNER") throw new ApiError(403, "Only the owner can hand the business over.");
    if (!target || target.businessId !== owner.businessId || target.status === "REMOVED") {
      throw new ApiError(404, "Member not found.");
    }
    if (target.id === current.id) throw new ApiError(400, "You already own this business.");
    if (target.role !== "ADMIN" || target.status !== "ACTIVE") {
      throw new ApiError(400, "Hand the business to an active admin. Make them an admin first.");
    }

    await prisma.$transaction(async (tx) => {
      // The old owner steps down first: the database allows one owner at a time.
      await MembershipRepo.update(current.id, { role: "ADMIN" }, tx);
      await MembershipRepo.update(target.id, { role: "OWNER", permissions: [] }, tx);
    });
    await AuthService.revokeMembership(target);
    await AuthService.revokeMembership(current);
    return AuthService.issueSession(current.user, ctx, owner.businessId);
  }

  /** The person stops working in the business; the owner can't (hand it over or delete it). */
  static async leave(member: { userId: string; businessId: string }, ctx: SessionContext): Promise<AuthResult> {
    const membership = await MembershipRepo.find(member.userId, member.businessId);
    if (!membership) throw new ApiError(404, NOT_FOUND);
    if (membership.role === "OWNER") {
      throw new ApiError(400, "The owner can't leave. Hand the business to an admin first, or delete it.");
    }
    await MembershipRepo.update(membership.id, { status: "REMOVED" });
    await MembershipRepo.setLocations(membership.id, []);
    await AuthService.revokeMembership(membership);
    return AuthService.issueSession(membership.user, ctx, null);
  }

  /**
   * Deletes the business: nobody can work in it from now on, everyone in it
   * is signed out of it, and its records wait for the purge. The owner types
   * its name to confirm. The caller gets a session in another of their
   * businesses, or none.
   */
  static async remove(
    owner: { userId: string; businessId: string; membershipRole: string | null },
    confirmName: string,
    ctx: SessionContext,
  ): Promise<AuthResult> {
    if (owner.membershipRole !== "OWNER") throw new ApiError(403, "Only the owner can delete the business.");
    const business = await BusinessRepo.findById(owner.businessId);
    if (!business || business.deletedAt) throw new ApiError(404, NOT_FOUND);
    if (confirmName.trim().toLowerCase() !== business.name.trim().toLowerCase()) {
      throw new ApiError(400, "Type the business's name exactly to delete it.");
    }
    await BusinessRepo.archive(business.id);
    await AuthService.revokeBusiness(business.id);
    const user = await UserRepo.findById(owner.userId);
    return AuthService.issueSession(user!, ctx, null);
  }
}
