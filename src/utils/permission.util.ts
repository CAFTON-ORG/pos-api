import { Permission, type Role } from "../generated/prisma/enums";

export const ALL_PERMISSIONS = Object.values(Permission);

/**
 * Grants that only make sense with others: you can't restock what you can't
 * see, and paying suppliers means seeing their purchases and what they cost.
 * Checked whenever an admin saves an employee's permissions.
 */
export const PERMISSION_REQUIRES: Partial<Record<Permission, Permission[]>> = {
  INVENTORY_RESTOCK: ["INVENTORY_VIEW"],
  INVENTORY_ADJUST: ["INVENTORY_VIEW"],
  INVENTORY_TRANSFER: ["INVENTORY_VIEW"],
  PURCHASING_MANAGE: ["PURCHASING_VIEW"],
  SUPPLIER_PAYMENTS: ["PURCHASING_VIEW", "COST_VIEW"],
};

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

  /** Why this set of grants can't be saved ("SUPPLIER_PAYMENTS needs COST_VIEW."), or null when it can. */
  static missingRequirement(granted: Permission[]): string | null {
    for (const permission of granted) {
      const missing = (PERMISSION_REQUIRES[permission] ?? []).filter((p) => !granted.includes(p));
      if (missing.length > 0) return `${permission} needs ${missing.join(" and ")}.`;
    }
    return null;
  }
}
