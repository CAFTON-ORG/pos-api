import SupplierRepo, { type SupplierInput, type SupplierSort } from "../repositories/supplier.repository";
import PurchaseOrderRepo from "../repositories/purchase-order.repository";
import SupplierInvoiceRepo from "../repositories/supplier-invoice.repository";
import ApiError from "../utils/api-error.util";
import type { Page } from "../utils/pagination.util";
import type { CatalogStatus, Supplier } from "../generated/prisma/client";

const NOT_FOUND = "Supplier not found.";

/**
 * Who the store buys from. Reading needs PURCHASING_VIEW and changing needs
 * PURCHASING_MANAGE (both checked on the routes). One supplier's detail also
 * says how many orders are open and what's owed (see `get`).
 */
export default class SupplierService {
  static async list(
    params: { status: CatalogStatus; search?: string; sort: SupplierSort; dir: "asc" | "desc" } & Page,
  ) {
    const { items, total } = await SupplierRepo.listPaginated(params);
    return { items: items.map(this.toSupplier), total, page: params.page, pageSize: params.pageSize };
  }

  /**
   * One supplier, with where purchasing stands: how many orders are still open,
   * and (with SUPPLIER_PAYMENTS) what the store owes them, net of unapplied credits.
   */
  static async get(id: string, viewer: { canPay: boolean } = { canPay: false }) {
    const supplier = this.toSupplier(await this.find(id));
    const [openOrders, balance] = await Promise.all([
      PurchaseOrderRepo.countOpen(id),
      viewer.canPay ? SupplierInvoiceRepo.outstanding(id) : null,
    ]);
    return {
      ...supplier,
      purchasing: {
        openOrders,
        ...(balance && {
          owed: balance.owed,
          unappliedCredit: balance.unappliedCredit,
          net: balance.owed - balance.unappliedCredit,
        }),
      },
    };
  }

  static async create(input: SupplierInput & { name: string }) {
    const data = this.clean(input);
    await this.assertUnique(data);
    return this.toSupplier(await SupplierRepo.create(data as SupplierInput & { name: string }));
  }

  static async update(id: string, input: SupplierInput) {
    await this.find(id);
    const data = this.clean(input);
    await this.assertUnique(data, id);
    return this.toSupplier(await SupplierRepo.update(id, data));
  }

  static async setStatus(id: string, status: CatalogStatus) {
    await this.find(id);
    return this.toSupplier(await SupplierRepo.update(id, { status }));
  }

  private static async find(id: string) {
    const supplier = await SupplierRepo.findById(id);
    if (!supplier) throw new ApiError(404, NOT_FOUND);
    return supplier;
  }

  private static clean(input: SupplierInput): SupplierInput {
    const text = (v: string | null | undefined) => (v === undefined ? undefined : v?.trim() || null);
    return {
      name: input.name?.trim(),
      code: input.code === undefined ? undefined : input.code?.trim().toUpperCase() || null,
      contactName: text(input.contactName),
      email: input.email === undefined ? undefined : input.email?.trim().toLowerCase() || null,
      phone: text(input.phone),
      address: text(input.address),
      tin: text(input.tin),
      paymentTermsDays: input.paymentTermsDays,
      notes: text(input.notes),
    };
  }

  private static async assertUnique(data: SupplierInput, exceptId?: string) {
    if (data.name) {
      const existing = await SupplierRepo.findByName(data.name);
      if (existing && existing.id !== exceptId)
        throw new ApiError(409, `A supplier named "${existing.name}" already exists.`);
    }
    if (data.code) {
      const existing = await SupplierRepo.findByCode(data.code);
      if (existing && existing.id !== exceptId)
        throw new ApiError(409, `${existing.name} already uses the code ${data.code}.`);
    }
  }

  private static toSupplier(supplier: Supplier) {
    return {
      id: supplier.id,
      code: supplier.code,
      name: supplier.name,
      contactName: supplier.contactName,
      email: supplier.email,
      phone: supplier.phone,
      address: supplier.address,
      tin: supplier.tin,
      paymentTermsDays: supplier.paymentTermsDays,
      notes: supplier.notes,
      status: supplier.status,
      createdAt: supplier.createdAt,
      updatedAt: supplier.updatedAt,
    };
  }
}
