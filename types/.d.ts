import type { Permission, Role } from "../src/generated/prisma/client";

declare global {
  namespace Express {
    interface Request {
      user?: {
        id: string;
        role: Role;
        /** As granted, not effective — check through PermissionUtil.has. */
        permissions: Permission[];
      };
    }
  }
}

export {};
