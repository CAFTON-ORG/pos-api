import StockLocationRepo, { type LocationInput } from "../repositories/stock-location.repository";
import MembershipRepo from "../repositories/membership.repository";
import TenantContext from "../utils/tenant-context";
import ApiError from "../utils/api-error.util";
import SettingsService from "./settings.service";
import type { Page } from "../utils/pagination.util";
import type { CatalogStatus, StockLocation } from "../generated/prisma/client";

const NOT_FOUND = "Location not found.";

/** Who is asking. Admins work everywhere; an employee at the locations assigned to them. */
export type LocationViewer = { id: string; isAdmin: boolean; canViewInventory: boolean; canViewCost: boolean };

/**
 * What a location is wanted for:
 * - `read`: look at its stock or sales (archived locations still have history);
 * - `stock`: change its stock (it must be active);
 * - `sell`: ring up a sale there (active, and a store, not a warehouse).
 */
export type LocationPurpose = "read" | "stock" | "sell";

type LocationWithCount = StockLocation & { _count: { members: number } };

/** Stores and warehouses, and who may use which. */
export default class LocationService {
  /**
   * The ids of the locations this person works at. Admins: every location.
   * Employees: the ones assigned to them, or just the default when none are.
   */
  static async accessibleIds(viewer: LocationViewer): Promise<string[] | "all"> {
    if (viewer.isAdmin) return "all";
    const assigned = await MembershipRepo.assignedLocationIds(viewer.id, TenantContext.businessId());
    return assigned.length > 0 ? assigned : [(await StockLocationRepo.findDefault()).id];
  }

  /**
   * The location a request is about. Without an id: the default location, or
   * for an employee who doesn't work there, the first one they do. Refuses
   * locations the person doesn't work at, and ones that can't be used for
   * `purpose` (see LocationPurpose).
   */
  static async resolve(viewer: LocationViewer, locationId: string | undefined, purpose: LocationPurpose) {
    const accessible = await this.accessibleIds(viewer);
    const allowed = (id: string) => accessible === "all" || accessible.includes(id);

    let location: StockLocation | null;
    if (locationId) {
      location = await StockLocationRepo.findById(locationId);
      if (!location) throw new ApiError(404, NOT_FOUND);
      if (!allowed(location.id)) throw new ApiError(403, "You don't have access to that location.");
    } else {
      const fallback = await StockLocationRepo.findDefault();
      location = allowed(fallback.id) ? fallback : await StockLocationRepo.findById((accessible as string[])[0]);
      if (!location) throw new ApiError(404, NOT_FOUND);
    }

    if (purpose !== "read" && location.status === "ARCHIVED") {
      throw new ApiError(400, `${location.name} is archived. Restore it first.`);
    }
    if (purpose === "sell" && location.type === "WAREHOUSE") {
      throw new ApiError(400, `${location.name} is a warehouse. Sales are rung up at a store.`);
    }
    return location;
  }

  /**
   * Where a purchase order or delivery goes when none is picked: the store's
   * receiving location (Settings), when it's active and this person works
   * there; otherwise as resolve() picks.
   */
  static async resolveReceiving(viewer: LocationViewer, locationId: string | undefined) {
    if (!locationId) {
      const { defaultReceivingLocationId: id } = await SettingsService.preferences();
      if (id) {
        const accessible = await this.accessibleIds(viewer);
        const location = await StockLocationRepo.findById(id);
        if (location?.status === "ACTIVE" && (accessible === "all" || accessible.includes(id))) return location;
      }
    }
    return this.resolve(viewer, locationId, "stock");
  }

  /** Admins see every location (filtered by status); employees the active ones they work at. */
  static async list(viewer: LocationViewer, params: { status: CatalogStatus; search?: string } & Page) {
    const accessible = await this.accessibleIds(viewer);
    const status = viewer.isAdmin ? params.status : "ACTIVE";
    const { items, total } = await StockLocationRepo.listPaginated({
      ...params,
      status,
      ids: accessible === "all" ? undefined : accessible,
    });
    const totals = viewer.canViewInventory ? await StockLocationRepo.stockTotals(items.map((l) => l.id)) : null;
    return {
      items: items.map((l) => this.toLocation(l, viewer, totals?.get(l.id))),
      total,
      page: params.page,
      pageSize: params.pageSize,
    };
  }

  static async get(viewer: LocationViewer, id: string) {
    const location = await StockLocationRepo.findById(id);
    const accessible = await this.accessibleIds(viewer);
    if (!location || (accessible !== "all" && !accessible.includes(id))) throw new ApiError(404, NOT_FOUND);
    const totals = viewer.canViewInventory ? await StockLocationRepo.stockTotals([id]) : null;
    return this.toLocation(location, viewer, totals?.get(id));
  }

  static async create(viewer: LocationViewer, input: LocationInput & { name: string }) {
    const data = this.clean(input);
    await this.assertUnique(data);
    return this.toLocation(await StockLocationRepo.create(data as LocationInput & { name: string }), viewer);
  }

  static async update(viewer: LocationViewer, id: string, input: LocationInput) {
    const location = await this.find(id);
    const data = this.clean(input);
    await this.assertUnique(data, id);
    if (data.type === "WAREHOUSE" && location.isDefault) {
      throw new ApiError(400, "The default location has to be a store. Make another store the default first.");
    }
    return this.toLocation(await StockLocationRepo.update(id, data), viewer);
  }

  /** Hidden but kept. Not the default, and not while anything is in stock (or below zero) there. */
  static async archive(viewer: LocationViewer, id: string) {
    const location = await this.find(id);
    if (location.status === "ARCHIVED") return this.toLocation(location, viewer);
    if (location.isDefault) throw new ApiError(400, "This is the default location. Make another store the default first.");

    const stocked = await StockLocationRepo.countNonZeroLevels(id);
    if (stocked > 0) {
      throw new ApiError(
        409,
        `${stocked} ${stocked === 1 ? "item still has" : "items still have"} stock at ${location.name}. Move it out or count it to zero first.`,
      );
    }
    return this.toLocation(await StockLocationRepo.update(id, { status: "ARCHIVED" }), viewer);
  }

  static async restore(viewer: LocationViewer, id: string) {
    await this.find(id);
    return this.toLocation(await StockLocationRepo.update(id, { status: "ACTIVE" }), viewer);
  }

  /** Where sales and stock changes go when none is named. Has to be an active store. */
  static async makeDefault(viewer: LocationViewer, id: string) {
    const location = await this.find(id);
    if (location.status === "ARCHIVED") throw new ApiError(400, `${location.name} is archived. Restore it first.`);
    if (location.type !== "STORE") throw new ApiError(400, "The default location has to be a store, not a warehouse.");
    await StockLocationRepo.makeDefault(id);
    return this.toLocation((await StockLocationRepo.findById(id))!, viewer);
  }

  /**
   * Checks the locations an admin is assigning to an employee: each must exist
   * and be active. Returns them deduplicated.
   */
  static async assertAssignable(ids: string[]) {
    const unique = [...new Set(ids)];
    const found = await StockLocationRepo.findManyByIds(unique);
    if (found.length !== unique.length) throw new ApiError(400, "One of those locations no longer exists.");
    const archived = found.find((l) => l.status === "ARCHIVED");
    if (archived) throw new ApiError(400, `${archived.name} is archived.`);
    return unique;
  }

  private static async find(id: string) {
    const location = await StockLocationRepo.findById(id);
    if (!location) throw new ApiError(404, NOT_FOUND);
    return location;
  }

  private static clean(input: LocationInput): LocationInput {
    const blankToNull = (v: string | null | undefined) => (v === undefined ? undefined : v?.trim() || null);
    return {
      name: input.name?.trim(),
      code: input.code === undefined ? undefined : input.code?.trim().toUpperCase() || null,
      type: input.type,
      address: blankToNull(input.address),
      phone: blankToNull(input.phone),
    };
  }

  private static async assertUnique(data: LocationInput, exceptId?: string) {
    if (data.name) {
      const existing = await StockLocationRepo.findByName(data.name);
      if (existing && existing.id !== exceptId) throw new ApiError(409, `A location named "${existing.name}" already exists.`);
    }
    if (data.code) {
      const existing = await StockLocationRepo.findByCode(data.code);
      if (existing && existing.id !== exceptId) throw new ApiError(409, `${existing.name} already uses the code ${data.code}.`);
    }
  }

  private static toLocation(
    location: LocationWithCount,
    viewer: LocationViewer,
    totals?: { stockedItems: number; stockValue: number },
  ) {
    return {
      id: location.id,
      name: location.name,
      code: location.code,
      type: location.type,
      address: location.address,
      phone: location.phone,
      status: location.status,
      isDefault: location.isDefault,
      createdAt: location.createdAt,
      ...(viewer.isAdmin && { staffCount: location._count.members }),
      ...(viewer.canViewInventory && { stockedItems: totals?.stockedItems ?? 0 }),
      ...(viewer.canViewCost && viewer.canViewInventory && { stockValue: totals?.stockValue ?? 0 }),
    };
  }
}
