import { Request, Response } from "express";
import Joi from "joi";
import SettingsService from "../services/settings.service";
import ApiError from "../utils/api-error.util";
import { Prisma } from "../generated/prisma/client";

const optional = (max: number) => Joi.string().trim().max(max).allow("", null);
// Left out (undefined) keeps what's saved; blank clears it.
const blankToNull = (value: string | null | undefined) => (value === undefined ? undefined : value || null);
// The same instant in the form the service compares (any ISO date in, toISOString out); null and undefined as they are.
const toIso = (value: string | null | undefined) => (value ? new Date(value).toISOString() : value);

// Every field optional, so each Settings section saves only its own.
const storeSchema = Joi.object({
  name: Joi.string().trim().min(1).max(100).messages({ "string.empty": "The store needs a name." }),
  address: optional(300),
  // Philippine TINs look like 123-456-789-00000; kept as typed.
  tin: optional(30),
  phone: optional(40),
  receiptHeader: optional(300),
  receiptFooter: optional(300),
  // A File id from POST /api/uploads/store-logo; null removes the logo.
  logoFileId: Joi.string().max(64).allow(null),
  // BIR registration details, as the store's registration words them.
  invoiceTitle: optional(40),
  machineId: optional(40),
  serialNo: optional(40),
  ptuNo: optional(60),
  ptuDateIssued: optional(40),
  providerDetails: optional(500),
  invoiceNotice: optional(300),
  showZeroRated: Joi.boolean(),
  // When the editor's copy was saved (null: never). Left out: no conflict check.
  expectedUpdatedAt: Joi.string().isoDate().allow(null),
});

const TEXT_FIELDS = [
  "address",
  "tin",
  "phone",
  "receiptHeader",
  "receiptFooter",
  "invoiceTitle",
  "machineId",
  "serialNo",
  "ptuNo",
  "ptuDateIssued",
  "providerDetails",
  "invoiceNotice",
] as const;

const setupSchema = Joi.object({
  vatRegistered: Joi.boolean(),
  allowNegativeStock: Joi.boolean(),
})
  .or("vatRegistered", "allowNegativeStock")
  .messages({ "object.missing": "Say which setting to change." });

const preferencesSchema = Joi.object({
  // Days after the invoice date, for suppliers without their own terms; null: due on the invoice date.
  defaultPaymentTermsDays: Joi.number().integer().min(0).max(365).allow(null),
  defaultReceivingLocationId: Joi.string().max(40).allow(null),
  allowOverReceive: Joi.boolean(),
  // A quantity like 5 or 2.5; null: new items start without a low-stock line.
  defaultLowStockThreshold: Joi.string()
    .trim()
    .pattern(/^\d{1,9}(\.\d{1,3})?$/)
    .allow(null)
    .messages({ "string.pattern.base": "The low-stock line must be a number, like 5 or 2.5." }),
  slowMoverDays: Joi.number().integer().min(1).max(365),
  defaultReturnDisposition: Joi.string().valid("RESTOCK", "ASK"),
  expectedUpdatedAt: Joi.string().isoDate().allow(null),
})
  .or(
    "defaultPaymentTermsDays",
    "defaultReceivingLocationId",
    "allowOverReceive",
    "defaultLowStockThreshold",
    "slowMoverDays",
    "defaultReturnDisposition",
  )
  .messages({ "object.missing": "Say which setting to change." });

export default class SettingsCtrl {
  /** Purchasing & inventory defaults. Admin only; used by new documents, never past ones. */
  static async updatePreferences(req: Request, res: Response) {
    const { value, error } = preferencesSchema.validate(req.body ?? {}, { stripUnknown: true });
    if (error) return res.status(400).json({ message: error.message });

    try {
      const { defaultLowStockThreshold, expectedUpdatedAt, ...rest } = value;
      return res.json({
        message: await SettingsService.updatePreferences(req.user!.id, {
          ...rest,
          ...(defaultLowStockThreshold !== undefined && {
            defaultLowStockThreshold:
              defaultLowStockThreshold === null ? null : new Prisma.Decimal(defaultLowStockThreshold),
          }),
          expectedUpdatedAt: toIso(expectedUpdatedAt),
        }),
      });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async get(_req: Request, res: Response) {
    try {
      return res.json({ message: await SettingsService.get() });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async updateStore(req: Request, res: Response) {
    const { value, error } = storeSchema.validate(req.body ?? {}, { stripUnknown: true });
    if (error) return res.status(400).json({ message: error.message });

    try {
      const store = await SettingsService.updateStore(req.user!.id, {
        name: value.name,
        ...Object.fromEntries(TEXT_FIELDS.map((key) => [key, blankToNull(value[key])])),
        logoFileId: value.logoFileId,
        showZeroRated: value.showZeroRated,
        expectedUpdatedAt: toIso(value.expectedUpdatedAt),
      });
      return res.json({ message: store });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  /** How the store sells (VAT, stock below zero). Admin only; takes effect from the next sale. */
  static async updateSetup(req: Request, res: Response) {
    const { value, error } = setupSchema.validate(req.body ?? {}, { stripUnknown: true });
    if (error) return res.status(400).json({ message: error.message });

    try {
      return res.json({ message: await SettingsService.updateSetup(req.user!.id, value) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }
}
