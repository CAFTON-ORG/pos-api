import type { MembershipRole, Permission, Role } from "../src/generated/prisma/client";

declare global {
  namespace Express {
    interface Request {
      user?: {
        id: string;
        /** For access checks: the owner counts as ADMIN. */
        role: Role;
        /** Their actual role in the business, OWNER included. Null without a business. */
        membershipRole: MembershipRole | null;
        /** As granted, not effective — check through PermissionUtil.has. */
        permissions: Permission[];
        /**
         * The business the request works in (see TenantContext), and the
         * person's membership there. Null only on the routes that accept a
         * session without a business (validAccountSession).
         */
        businessId: string | null;
        membershipId: string | null;
      };
      /** A signed-in platform admin (pos-admin), on the /api/platform routes only. */
      platformAdmin?: { id: string };
    }
  }
}

export {};
