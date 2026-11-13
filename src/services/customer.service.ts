import CustomerRepo, { type CustomerInput, type CustomerSort, type CustomerStats } from "../repositories/customer.repository";
import ApiError from "../utils/api-error.util";
import type { Page } from "../utils/pagination.util";
import type { CatalogStatus, Customer } from "../generated/prisma/client";

const NOT_FOUND = "Customer not found.";
const RECENT_SALES = 5;
const NO_SALES: CustomerStats = { visits: 0, spent: 0, lastPurchaseAt: null };

/**
 * Who is asking. Anyone signed in can look customers up and quick-add one at
 * the register; `canManage` (CUSTOMERS_MANAGE) can edit, archive, and see how
 * much each one buys. Their sales list is for admins, who see every sale.
 */
export type CustomerViewer = { id: string; isAdmin: boolean; canManage: boolean };

/** "0917 123-4567" → "09171234567": how phone numbers are stored, compared and searched. */
export const normalizePhone = (phone: string) => phone.replace(/[\s().-]/g, "");

export default class CustomerService {
  static async list(
    viewer: CustomerViewer,
    params: { status: CatalogStatus; search?: string; sort: CustomerSort; dir: "asc" | "desc" } & Page,
  ) {
    const status = viewer.canManage ? params.status : "ACTIVE";
    const { items, total } = await CustomerRepo.listPaginated({ ...params, status });
    const stats = viewer.canManage ? await CustomerRepo.stats(items.map((c) => c.id)) : null;
    return {
      items: items.map((c) => this.toCustomer(c, stats ? (stats.get(c.id) ?? NO_SALES) : null, viewer)),
      total,
      page: params.page,
      pageSize: params.pageSize,
    };
  }

  static async get(viewer: CustomerViewer, id: string) {
    const customer = await CustomerRepo.findById(id);
    if (!customer || (customer.status === "ARCHIVED" && !viewer.canManage)) throw new ApiError(404, NOT_FOUND);
    const stats = viewer.canManage ? ((await CustomerRepo.stats([id])).get(id) ?? NO_SALES) : null;
    return {
      ...this.toCustomer(customer, stats, viewer),
      ...(viewer.isAdmin && { recentSales: await CustomerRepo.recentSales(id, RECENT_SALES) }),
    };
  }

  /** Without CUSTOMERS_MANAGE only a name and phone can be given: the register's quick add. */
  static async create(viewer: CustomerViewer, input: CustomerInput & { name: string }) {
    const data = this.clean(input);
    if (!viewer.canManage && (data.email || data.address || data.tin || data.notes)) {
      throw new ApiError(403, "At the register you can add a name and phone number. Ask an admin for the rest.");
    }
    await this.assertUnique(data);
    const customer = await CustomerRepo.create({ ...(data as CustomerInput & { name: string }), createdById: viewer.id });
    return this.toCustomer(customer, viewer.canManage ? NO_SALES : null, viewer);
  }

  static async update(viewer: CustomerViewer, id: string, input: CustomerInput) {
    await this.find(id);
    const data = this.clean(input);
    await this.assertUnique(data, id);
    return this.get(viewer, (await CustomerRepo.update(id, data)).id);
  }

  static async setStatus(viewer: CustomerViewer, id: string, status: CatalogStatus) {
    await this.find(id);
    await CustomerRepo.update(id, { status });
    return this.get(viewer, id);
  }

  /** The customer a sale is being attached to: they must exist and not be archived. */
  static async assertAttachable(id: string) {
    const customer = await CustomerRepo.findById(id);
    if (!customer) throw new ApiError(400, "That customer no longer exists.");
    if (customer.status === "ARCHIVED") throw new ApiError(400, `${customer.name} is archived. Restore them first.`);
    return customer;
  }

  private static async find(id: string) {
    const customer = await CustomerRepo.findById(id);
    if (!customer) throw new ApiError(404, NOT_FOUND);
    return customer;
  }

  private static clean(input: CustomerInput): CustomerInput {
    const text = (v: string | null | undefined) => (v === undefined ? undefined : v?.trim() || null);
    return {
      name: input.name?.trim(),
      phone: input.phone === undefined ? undefined : input.phone ? normalizePhone(input.phone) || null : null,
      email: input.email === undefined ? undefined : input.email?.trim().toLowerCase() || null,
      address: text(input.address),
      tin: text(input.tin),
      notes: text(input.notes),
    };
  }

  private static async assertUnique(data: CustomerInput, exceptId?: string) {
    if (data.phone) {
      const existing = await CustomerRepo.findByPhone(data.phone);
      if (existing && existing.id !== exceptId) throw new ApiError(409, `${existing.name} already has that phone number.`);
    }
    if (data.email) {
      const existing = await CustomerRepo.findByEmail(data.email);
      if (existing && existing.id !== exceptId) throw new ApiError(409, `${existing.name} already has that email.`);
    }
  }

  private static toCustomer(customer: Customer, stats: CustomerStats | null, viewer: CustomerViewer) {
    return {
      id: customer.id,
      name: customer.name,
      phone: customer.phone,
      email: customer.email,
      address: customer.address,
      tin: customer.tin,
      notes: customer.notes,
      status: customer.status,
      createdAt: customer.createdAt,
      ...(viewer.canManage && stats && { visits: stats.visits, spent: stats.spent, lastPurchaseAt: stats.lastPurchaseAt }),
    };
  }
}
