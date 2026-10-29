import { Request, Response, NextFunction } from "express";
import type { Permission } from "../generated/prisma/client";
import PermissionUtil from "../utils/permission.util";

/** Use after validSession. Passes admins, and employees granted every listed permission. */
export default function requirePermission(...permissions: Permission[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    const user = req.user;
    if (!user || !permissions.every((p) => PermissionUtil.has(user.role, user.permissions, p))) {
      return res.status(403).json({ message: "Forbidden" });
    }
    next();
  };
}
