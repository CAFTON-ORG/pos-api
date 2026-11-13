import { Request, Response } from "express";
import Joi from "joi";
import PurchaseOrderService from "../services/purchase-order.service";
import GoodsReceiptService from "../services/goods-receipt.service";
import SupplierInvoiceService from "../services/supplier-invoice.service";
import SupplierPaymentService from "../services/supplier-payment.service";
import PurchaseReturnService, { type ReturnViewer } from "../services/purchase-return.service";
import PermissionUtil from "../utils/permission.util";
import PaginationUtil from "../utils/pagination.util";
import ApiError from "../utils/api-error.util";
import { locationIdSchema, locationViewerOf } from "./location.controller";

// ─── Shared pieces ──────────────────────────────────────────────────────────

const id = Joi.string().trim().min(1).max(40);
// Precision against the unit is checked in the services, which know the unit.
const quantity = Joi.string().trim().min(1).max(20);
const optionalQuantity = Joi.string().trim().max(20).allow("", null);
/** Centavos. */
const money = Joi.number().integer().min(0).max(10_000_000_000);
const note = (max: number) => Joi.string().trim().max(max).allow("", null);
const date = Joi.date().iso();

/** Validates against `schema` (unknown keys dropped) or throws a 400 with Joi's message. */
function valid<T = any>(schema: Joi.Schema, value: unknown): T {
  const { value: result, error } = schema.validate(value ?? {}, { stripUnknown: true });
  if (error) throw new ApiError(400, error.message);
  return result;
}

/** Runs a handler and answers `{ message: result }`, or the error. */
const handle =
  (run: (req: Request) => Promise<unknown>, status = 200) =>
  async (req: Request, res: Response) => {
    try {
      return res.status(status).json({ message: await run(req) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  };

/** "" and null → null, for optional text. */
const blank = (v: string | null | undefined) => (v === undefined ? undefined : v || null);

/** A document number from a search box: "PO-000012", "grn 12" or "12" → 12; anything else matches nothing. */
function numberFrom(search: string | undefined) {
  if (!search) return undefined;
  const digits = search.match(/(\d+)\s*$/);
  return digits ? Number(digits[1]) : 0;
}

const listQuery = (req: Request, fields: Record<string, Joi.Schema>) =>
  valid(Joi.object(fields), Object.fromEntries(Object.keys(fields).map((k) => [k, req.query[k]])));

const page = (req: Request) => PaginationUtil.parse(req.query);
const search = (req: Request) => PaginationUtil.parseSearch(req.query.search);

// ─── Purchase orders ────────────────────────────────────────────────────────

const ORDER_STATUSES = ["DRAFT", "ORDERED", "PARTIALLY_RECEIVED", "RECEIVED", "CLOSED", "CANCELLED"];
const orderLines = Joi.array()
  .items(Joi.object({ variantId: id.required(), quantity: quantity.required(), unitCost: money.allow(null) }))
  .min(1)
  .max(200);
const orderFields = {
  supplierId: id,
  locationId: locationIdSchema,
  orderDate: date,
  expectedDate: date.allow(null),
  notes: note(500),
  lines: orderLines,
};
const orderInput = (v: any) => ({ ...v, notes: blank(v.notes), expectedDate: v.expectedDate });

export class PurchaseOrderCtrl {
  static list = handle(async (req) => {
    const q = listQuery(req, {
      status: Joi.string().valid(...ORDER_STATUSES),
      supplierId: id,
      locationId: locationIdSchema,
      outstanding: Joi.boolean(),
      from: date,
      to: date,
    });
    return PurchaseOrderService.list(locationViewerOf(req), { ...page(req), ...q, number: numberFrom(search(req)) });
  });

  static get = handle((req) => PurchaseOrderService.get(locationViewerOf(req), req.params.id));

  static create = handle(async (req) => {
    const v = valid(Joi.object({ ...orderFields, supplierId: id.required(), lines: orderLines.required() }), req.body);
    return PurchaseOrderService.create(locationViewerOf(req), {
      ...orderInput(v),
      expectedDate: v.expectedDate ?? null,
      notes: v.notes || null,
    });
  }, 201);

  static update = handle(async (req) => {
    const v = valid(Joi.object(orderFields).min(1), req.body);
    return PurchaseOrderService.update(locationViewerOf(req), req.params.id, orderInput(v));
  });

  static order = handle((req) => PurchaseOrderService.order(locationViewerOf(req), req.params.id));
  static cancel = handle((req) => PurchaseOrderService.cancel(locationViewerOf(req), req.params.id));
  static close = handle((req) => PurchaseOrderService.close(locationViewerOf(req), req.params.id));
}

// ─── Goods receipts ─────────────────────────────────────────────────────────

const receiptLines = Joi.array()
  .items(
    Joi.object({
      variantId: id.required(),
      quantityReceived: quantity.required(),
      quantityDamaged: optionalQuantity,
      quantityRejected: optionalQuantity,
      unitCost: money.allow(null),
      rejectionReason: note(200),
    }),
  )
  .min(1)
  .max(300);
const receiptInput = (v: any) => ({
  ...v,
  deliveryRef: blank(v.deliveryRef),
  notes: blank(v.notes),
  lines: v.lines?.map((l: any) => ({
    ...l,
    quantityDamaged: l.quantityDamaged || undefined,
    quantityRejected: l.quantityRejected || undefined,
    rejectionReason: l.rejectionReason || null,
  })),
});

export class GoodsReceiptCtrl {
  static list = handle(async (req) => {
    const q = listQuery(req, {
      status: Joi.string().valid("DRAFT", "CONFIRMED", "CANCELLED"),
      supplierId: id,
      purchaseOrderId: id,
      locationId: locationIdSchema,
      from: date,
      to: date,
    });
    return GoodsReceiptService.list(locationViewerOf(req), { ...page(req), ...q, number: numberFrom(search(req)) });
  });

  static get = handle((req) => GoodsReceiptService.get(locationViewerOf(req), req.params.id));

  static create = handle(async (req) => {
    const v = valid(
      Joi.object({
        purchaseOrderId: id.allow(null),
        supplierId: id,
        locationId: locationIdSchema,
        receivedAt: date,
        deliveryRef: note(60),
        notes: note(300),
        lines: receiptLines.required(),
      }),
      req.body,
    );
    const input = receiptInput(v);
    return GoodsReceiptService.create(locationViewerOf(req), {
      ...input,
      deliveryRef: input.deliveryRef ?? null,
      notes: input.notes ?? null,
    });
  }, 201);

  static update = handle(async (req) => {
    const v = valid(
      Joi.object({ receivedAt: date, deliveryRef: note(60), notes: note(300), lines: receiptLines }).min(1),
      req.body,
    );
    return GoodsReceiptService.update(locationViewerOf(req), req.params.id, receiptInput(v));
  });

  static confirm = handle(async (req) => {
    const v = valid(Joi.object({ allowOverReceive: Joi.boolean().default(false) }), req.body);
    return GoodsReceiptService.confirm(locationViewerOf(req), req.params.id, v);
  });

  static cancel = handle((req) => GoodsReceiptService.cancel(locationViewerOf(req), req.params.id));
}

// ─── Supplier invoices ──────────────────────────────────────────────────────

const invoiceLines = Joi.array()
  .items(
    Joi.object({
      purchaseOrderItemId: id.allow(null),
      goodsReceiptItemId: id.allow(null),
      variantId: id.allow(null),
      description: note(200),
      quantity: quantity.required(),
      unitCost: money.required(),
    }),
  )
  .max(300);
const invoiceFields = {
  invoiceNo: Joi.string().trim().min(1).max(40),
  invoiceDate: date,
  dueDate: date
    .allow(null)
    .when("invoiceDate", { is: Joi.exist(), then: Joi.date().min(Joi.ref("invoiceDate")).allow(null) }),
  vat: money,
  subtotal: money.allow(null),
  notes: note(500),
  lines: invoiceLines,
};
const voidSchema = Joi.object({ reason: Joi.string().trim().min(1).max(200).required() });

export class SupplierInvoiceCtrl {
  static list = handle(async (req) => {
    const q = listQuery(req, {
      supplierId: id,
      status: Joi.string().valid("UNPAID", "PARTIALLY_PAID", "PAID", "VOID"),
      open: Joi.boolean(),
      overdue: Joi.boolean(),
      dueBefore: date,
    });
    return SupplierInvoiceService.list({ ...page(req), ...q, search: search(req) });
  });

  static get = handle((req) => SupplierInvoiceService.get(req.params.id));

  static create = handle(async (req) => {
    const v = valid(
      Joi.object({
        ...invoiceFields,
        supplierId: id.required(),
        invoiceNo: invoiceFields.invoiceNo.required(),
        invoiceDate: date.required(),
        vat: money.default(0),
        lines: invoiceLines.default([]),
      }),
      req.body,
    );
    return SupplierInvoiceService.create(req.user!.id, { ...v, notes: v.notes || null });
  }, 201);

  static update = handle(async (req) => {
    const v = valid(Joi.object(invoiceFields).min(1), req.body);
    return SupplierInvoiceService.update(req.params.id, { ...v, notes: blank(v.notes) });
  });

  static void = handle(async (req) => {
    const { reason } = valid(voidSchema, req.body);
    return SupplierInvoiceService.void(req.user!.id, req.params.id, reason);
  });
}

// ─── Supplier payments ──────────────────────────────────────────────────────

const PAYMENT_METHODS = ["CASH", "BANK_TRANSFER", "CHECK", "GCASH", "OTHER"];

export class SupplierPaymentCtrl {
  static list = handle(async (req) => {
    const q = listQuery(req, {
      supplierId: id,
      method: Joi.string().valid(...PAYMENT_METHODS),
      from: date,
      to: date,
      includeVoided: Joi.boolean(),
    });
    return SupplierPaymentService.list({ ...page(req), ...q });
  });

  static get = handle((req) => SupplierPaymentService.get(req.params.id));

  static create = handle(async (req) => {
    const v = valid(
      Joi.object({
        supplierId: id.required(),
        paidAt: date,
        method: Joi.string()
          .valid(...PAYMENT_METHODS)
          .required(),
        reference: note(60),
        amount: money.min(1).required(),
        notes: note(300),
        allocations: Joi.array()
          .items(Joi.object({ invoiceId: id.required(), amount: money.min(1).required() }))
          .min(1)
          .max(100)
          .required(),
      }),
      req.body,
    );
    return SupplierPaymentService.create(req.user!.id, {
      ...v,
      reference: v.reference || null,
      notes: v.notes || null,
    });
  }, 201);

  static void = handle(async (req) => {
    const { reason } = valid(voidSchema, req.body);
    return SupplierPaymentService.void(req.user!.id, req.params.id, reason);
  });
}

// ─── Purchase returns ───────────────────────────────────────────────────────

const RETURN_REASONS = ["DEFECTIVE", "WRONG_ITEM", "EXPIRED", "OVER_DELIVERY", "OTHER"];
const returnLines = Joi.array()
  .items(
    Joi.object({
      variantId: id.required(),
      goodsReceiptItemId: id.allow(null),
      fromStock: Joi.boolean().default(true),
      quantity: quantity.required(),
      unitCost: money.allow(null),
      reason: Joi.string()
        .valid(...RETURN_REASONS)
        .required(),
      note: note(200),
    }),
  )
  .min(1)
  .max(200);

function returnViewerOf(req: Request): ReturnViewer {
  const user = req.user!;
  return { ...locationViewerOf(req), canPay: PermissionUtil.has(user.role, user.permissions, "SUPPLIER_PAYMENTS") };
}

export class PurchaseReturnCtrl {
  static list = handle(async (req) => {
    const q = listQuery(req, {
      status: Joi.string().valid("DRAFT", "SENT", "SETTLED", "CANCELLED"),
      supplierId: id,
      locationId: locationIdSchema,
      goodsReceiptId: id,
    });
    return PurchaseReturnService.list(returnViewerOf(req), { ...page(req), ...q });
  });

  static get = handle((req) => PurchaseReturnService.get(returnViewerOf(req), req.params.id));

  static create = handle(async (req) => {
    const v = valid(
      Joi.object({
        supplierId: id,
        goodsReceiptId: id.allow(null),
        locationId: locationIdSchema,
        notes: note(500),
        lines: returnLines.required(),
      }),
      req.body,
    );
    return PurchaseReturnService.create(returnViewerOf(req), { ...v, notes: v.notes || null });
  }, 201);

  static update = handle(async (req) => {
    const v = valid(Joi.object({ notes: note(500), lines: returnLines }).min(1), req.body);
    return PurchaseReturnService.update(returnViewerOf(req), req.params.id, { ...v, notes: blank(v.notes) });
  });

  static send = handle((req) => PurchaseReturnService.send(returnViewerOf(req), req.params.id));
  static cancel = handle((req) => PurchaseReturnService.cancel(returnViewerOf(req), req.params.id));

  static settle = handle(async (req) => {
    const v = valid(
      Joi.object({
        settlement: Joi.string().valid("CREDIT", "REPLACEMENT", "REFUND").required(),
        amount: money.min(1).allow(null),
        invoiceId: id.allow(null),
      }),
      req.body,
    );
    return PurchaseReturnService.settle(returnViewerOf(req), req.params.id, v);
  });
}
