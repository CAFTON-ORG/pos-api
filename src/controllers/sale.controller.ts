import { Request, Response } from "express";
import Joi from "joi";
import SaleService, { SalesViewer } from "../services/sale.service";
import type { SaleFilters } from "../repositories/sale.repository";
import PaginationUtil from "../utils/pagination.util";
import PermissionUtil from "../utils/permission.util";
import ApiError from "../utils/api-error.util";
import LocationService from "../services/location.service";
import { locationIdSchema, locationViewerOf } from "./location.controller";

const METHODS = ["CASH", "GCASH", "CARD", "OTHER"];
const STATUSES = ["COMPLETED", "PARTIALLY_REFUNDED", "REFUNDED", "VOIDED"];
// Centavos; ₱10,000,000 is far beyond any one sale and keeps sums well inside Int.
const MAX_CENTAVOS = 1_000_000_000;
const money = Joi.number().integer().min(0).max(MAX_CENTAVOS);
const reason = Joi.string().trim().min(1).max(200);
// Precision against the unit is checked in the service, which knows the unit.
const quantity = Joi.string().trim().min(1).max(20);

const checkoutSchema = Joi.object({
  clientRequestId: Joi.string().guid().allow(null),
  // The store it's rung up at; the cashier's default location when left out.
  locationId: locationIdSchema,
  customerId: Joi.string().trim().min(1).max(40).allow(null),
  items: Joi.array()
    .items(
      Joi.object({
        variantId: Joi.string().required(),
        quantity: quantity.required(),
        lineDiscount: money.default(0),
        special: Joi.boolean().default(false),
      }),
    )
    .min(1)
    .max(200)
    .required(),
  orderDiscount: Joi.object({
    type: Joi.string().valid("AMOUNT", "PERCENT").required(),
    value: Joi.when("type", {
      is: "PERCENT",
      then: Joi.number().integer().min(0).max(100).required(),
      otherwise: money.required(),
    }),
    reason: reason.required(),
  }).allow(null),
  specialDiscount: Joi.object({
    type: Joi.string().valid("SENIOR", "PWD").required(),
    idNumber: Joi.string().trim().min(1).max(40).required(),
    name: Joi.string().trim().min(1).max(100).required(),
  }).allow(null),
  // Empty only when everything was discounted to zero.
  payments: Joi.array()
    .items(
      Joi.object({
        method: Joi.string()
          .valid(...METHODS)
          .required(),
        amount: money.min(1).required(),
        reference: Joi.string().trim().max(60).allow("", null),
      }),
    )
    .max(5)
    .required(),
});

const filtersSchema = Joi.object({
  status: Joi.string().valid(...STATUSES),
  cashierId: Joi.string(),
  locationId: Joi.string(),
  customerId: Joi.string(),
  method: Joi.string().valid(...METHODS),
  from: Joi.date().iso(),
  to: Joi.date().iso(),
});

/** The filters the list, its summary and its export share, from the query string. */
function filtersOf(req: Request): { value: SaleFilters; error?: Joi.ValidationError } {
  const { status, cashierId, locationId, customerId, method, from, to } = req.query;
  return filtersSchema.validate({ status, cashierId, locationId, customerId, method, from, to });
}

function viewerOf(req: Request): SalesViewer {
  const user = req.user!;
  return {
    id: user.id,
    isAdmin: user.role === "ADMIN",
    canViewCost: PermissionUtil.has(user.role, user.permissions, "COST_VIEW"),
  };
}

export default class SaleCtrl {
  static async checkout(req: Request, res: Response) {
    const { value, error } = checkoutSchema.validate(req.body ?? {}, { stripUnknown: true });
    if (error) return res.status(400).json({ message: error.message });

    try {
      const location = await LocationService.resolve(locationViewerOf(req), value.locationId, "sell");
      const sale = await SaleService.checkout(viewerOf(req), {
        clientRequestId: value.clientRequestId ?? null,
        locationId: location.id,
        customerId: value.customerId ?? null,
        items: value.items,
        orderDiscount: value.orderDiscount ?? null,
        specialDiscount: value.specialDiscount ?? null,
        payments: value.payments.map((p: any) => ({ ...p, reference: p.reference || null })),
      });
      return res.status(201).json({ message: sale });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  /** Admin only: attach, change or (null) remove a past sale's customer. */
  static async setCustomer(req: Request, res: Response) {
    const { value, error } = Joi.object({ customerId: Joi.string().trim().min(1).max(40).allow(null).required() }).validate(
      req.body ?? {},
      { stripUnknown: true },
    );
    if (error) return res.status(400).json({ message: error.message });

    try {
      return res.json({ message: await SaleService.setCustomer(viewerOf(req), req.params.id, value.customerId) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async list(req: Request, res: Response) {
    const { value, error } = filtersOf(req);
    if (error) return res.status(400).json({ message: error.message });

    try {
      const result = await SaleService.list(viewerOf(req), { ...PaginationUtil.parse(req.query), ...value });
      return res.json({ message: result });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  /** Totals for the same filters as the list. */
  static async summary(req: Request, res: Response) {
    const { value, error } = filtersOf(req);
    if (error) return res.status(400).json({ message: error.message });

    try {
      return res.json({ message: await SaleService.summary(viewerOf(req), value) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  /** Every sale matching the filters (up to a limit), as rows for a CSV. */
  static async export(req: Request, res: Response) {
    const { value, error } = filtersOf(req);
    if (error) return res.status(400).json({ message: error.message });

    try {
      return res.json({ message: await SaleService.export(viewerOf(req), value) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async getByReceiptNo(req: Request, res: Response) {
    // "000123" as printed, or 123.
    const { value, error } = Joi.number().integer().min(1).max(2_147_483_647).validate(req.params.receiptNo);
    if (error) return res.status(400).json({ message: "Enter a receipt number." });

    try {
      return res.json({ message: await SaleService.getByReceiptNo(viewerOf(req), value) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async get(req: Request, res: Response) {
    try {
      return res.json({ message: await SaleService.get(viewerOf(req), req.params.id) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async void(req: Request, res: Response) {
    const { error, value } = Joi.object({ reason: reason.required() }).validate(req.body ?? {}, { stripUnknown: true });
    if (error) return res.status(400).json({ message: error.message });

    try {
      return res.json({ message: await SaleService.void(viewerOf(req), req.params.id, value.reason) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async refund(req: Request, res: Response) {
    const schema = Joi.object({
      items: Joi.array()
        .items(Joi.object({ saleItemId: Joi.string().required(), quantity: quantity.required() }))
        .min(1)
        .max(200)
        .required(),
      reason: reason.required(),
      method: Joi.string()
        .valid(...METHODS)
        .default("CASH"),
    });

    const { error, value } = schema.validate(req.body ?? {}, { stripUnknown: true });
    if (error) return res.status(400).json({ message: error.message });

    try {
      return res.status(201).json({ message: await SaleService.refund(viewerOf(req), req.params.id, value) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }
}
