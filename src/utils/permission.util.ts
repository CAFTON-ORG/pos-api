import { Permission, type Role } from "../generated/prisma/enums";

export const ALL_PERMISSIONS = Object.values(Permission);

export default class PermissionUtil {
  /** What the user can actually do: admins have every permission, whatever is stored. */
  static effective(role: Role, granted: Permission[]): Permission[] {
    return role === "ADMIN" ? ALL_PERMISSIONS : granted;
  }

  static has(role: Role, granted: Permission[], permission: Permission): boolean {
    return this.effective(role, granted).includes(permission);
  }

  static sameSet(a: Permission[], b: Permission[]): boolean {
    return a.length === b.length && a.every((p) => b.includes(p));
  }
}
