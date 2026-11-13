import prisma from "../utils/prisma";
import SupplierPaymentRepo, {
  type PaymentDetail,
  type PaymentFilters,
} from "../repositories/supplier-payment.repository";
import SupplierInvoiceRepo from "../repositories/supplier-invoice.repository";
import SupplierRepo from "../repositories/supplier.repository";
import { invoiceStatus } from "./supplier-invoice.service";
import ApiError from "../utils/api-error.util";
import type { Page } from "../utils/pagination.util";
import { paymentLabel, pesos } from "../utils/purchasing.util";
import type { SupplierPaymentMethod } from "../generated/prisma/client";

const NOT_FOUND = "Payment not found.";

export type PaymentInput = {
  supplierId: string;
  paidAt?: Date;
  method: SupplierPaymentMethod;
  reference: string | null;
  /** Centavos. Must equal the allocations: nothing is left unallocated. */
  amount: number;
  notes: string | null;
  allocations: { invoiceId: string; amount: number }[];
};

/**
 * Money paid to suppliers. One payment can settle several invoices, or part of
 * one; each invoice's paid amount and status change in the same transaction,
 * with the invoices locked, so two payments can't both use up one balance.
 * Voiding (with a reason) gives the invoices their balance back; nothing is
 * ever deleted. Needs SUPPLIER_PAYMENTS.
 */
export default class SupplierPaymentService {
  static async list(params: PaymentFilters & Page) {
    const { items, total } = await SupplierPaymentRepo.listPaginated(params);
    return { items: items.map((p) => this.toPayment(p)), total, page: params.page, pageSize: params.pageSize };
  }

  static async get(id: string) {
    return this.toPayment(await this.find(id));
  }

  static async create(userId: string, input: PaymentInput) {
    const supplier = await SupplierRepo.findById(input.supplierId);
    if (!supplier) throw new ApiError(400, "That supplier no longer exists.");
    if (input.allocations.length === 0) throw new ApiError(400, "Choose the invoices this pays.");
    const ids = input.allocations.map((a) => a.invoiceId);
    if (new Set(ids).size !== ids.length) throw new ApiError(400, "An invoice is listed more than once.");
    const allocated = input.allocations.reduce((sum, a) => sum + a.amount, 0);
    if (allocated !== input.amount) {
      throw new ApiError(
        400,
        allocated < input.amount
          ? `${pesos(input.amount - allocated)} of this payment isn't allocated to an invoice. Allocate all of it.`
          : `The allocations add up to ${pesos(allocated)}, more than the ${pesos(input.amount)} paid.`,
      );
    }

    const id = await prisma.$transaction(async (tx) => {
      await SupplierInvoiceRepo.lock(tx, ids);
      for (const allocation of input.allocations) {
        const invoice = await SupplierInvoiceRepo.findById(allocation.invoiceId, tx);
        if (!invoice || invoice.supplierId !== supplier.id)
          throw new ApiError(400, `An invoice isn't from ${supplier.name}.`);
        if (invoice.status === "VOID") throw new ApiError(409, `Invoice ${invoice.invoiceNo} was voided.`);
        const balance = invoice.total - invoice.amountPaid - invoice.amountCredited;
        if (allocation.amount > balance) {
          throw new ApiError(409, `Invoice ${invoice.invoiceNo} only has ${pesos(balance)} left to pay.`);
        }
        const amountPaid = invoice.amountPaid + allocation.amount;
        await SupplierInvoiceRepo.update(tx, invoice.id, {
          amountPaid,
          status: invoiceStatus(invoice.total, amountPaid, invoice.amountCredited),
        });
      }
      const payment = await SupplierPaymentRepo.create(tx, {
        supplierId: supplier.id,
        paidAt: input.paidAt ?? new Date(),
        method: input.method,
        reference: input.reference,
        amount: input.amount,
        notes: input.notes,
        createdById: userId,
        allocations: input.allocations,
      });
      return payment.id;
    });
    return this.get(id);
  }

  /** Takes a payment back: every invoice it paid gets that balance back. */
  static async void(userId: string, id: string, reason: string) {
    const visible = await this.find(id);
    await prisma.$transaction(async (tx) => {
      await SupplierInvoiceRepo.lock(
        tx,
        visible.allocations.map((a) => a.invoiceId),
      );
      await SupplierPaymentRepo.lock(tx, id);
      const payment = (await SupplierPaymentRepo.findById(id, tx))!;
      if (payment.voidedAt) throw new ApiError(409, "This payment was already voided.");
      for (const allocation of payment.allocations) {
        const invoice = (await SupplierInvoiceRepo.findById(allocation.invoiceId, tx))!;
        const amountPaid = invoice.amountPaid - allocation.amount;
        await SupplierInvoiceRepo.update(tx, invoice.id, {
          amountPaid,
          status: invoice.status === "VOID" ? "VOID" : invoiceStatus(invoice.total, amountPaid, invoice.amountCredited),
        });
      }
      await SupplierPaymentRepo.update(tx, id, { voidedAt: new Date(), voidedById: userId, voidReason: reason });
    });
    return this.get(id);
  }

  private static async find(id: string) {
    const payment = await SupplierPaymentRepo.findById(id);
    if (!payment) throw new ApiError(404, NOT_FOUND);
    return payment;
  }

  static toPayment(p: PaymentDetail) {
    return {
      id: p.id,
      number: p.number,
      label: paymentLabel(p.number),
      supplier: p.supplier,
      paidAt: p.paidAt,
      method: p.method,
      reference: p.reference,
      amount: p.amount,
      notes: p.notes,
      createdBy: p.createdBy,
      createdAt: p.createdAt,
      voided: !!p.voidedAt,
      voidedAt: p.voidedAt,
      voidedBy: p.voidedBy,
      voidReason: p.voidReason,
      allocations: p.allocations.map((a) => ({
        invoiceId: a.invoice.id,
        invoiceNo: a.invoice.invoiceNo,
        amount: a.amount,
      })),
    };
  }
}
