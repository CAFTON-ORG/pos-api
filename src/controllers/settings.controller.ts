import { Request, Response } from "express";
import Joi from "joi";
import SettingsService from "../services/settings.service";
import ApiError from "../utils/api-error.util";

const optional = (max: number) => Joi.string().trim().max(max).allow("", null);

export default class SettingsCtrl {
  static async get(_req: Request, res: Response) {
    try {
      return res.json({ message: await SettingsService.get() });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async updateStore(req: Request, res: Response) {
    const schema = Joi.object({
      name: Joi.string().trim().min(1).max(100).required(),
      address: optional(300),
      // Philippine TINs look like 123-456-789-00000; kept as typed.
      tin: optional(30),
      phone: optional(40),
      receiptHeader: optional(300),
      receiptFooter: optional(300),
      // A File id from POST /api/uploads/store-logo; null removes the logo, leaving it out keeps it.
      logoFileId: Joi.string().max(64).allow(null),
    });

    const { value, error } = schema.validate(req.body ?? {}, { stripUnknown: true });
    if (error) return res.status(400).json({ message: error.message });

    try {
      const store = await SettingsService.updateStore({
        name: value.name,
        address: value.address || null,
        tin: value.tin || null,
        phone: value.phone || null,
        receiptHeader: value.receiptHeader || null,
        receiptFooter: value.receiptFooter || null,
        logoFileId: value.logoFileId,
      });
      return res.json({ message: store });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }
}
