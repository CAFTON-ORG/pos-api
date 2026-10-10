import { Request, Response, NextFunction } from "express";
import type { Role } from "../generated/prisma/client";

/** Use after validSession. This is the real authorization check — frontends may also gate on role. */
export default function requireRole(...roles: Role[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ message: "Forbidden" });
    }
    next();
  };
}
