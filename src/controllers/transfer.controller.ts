import { Request, Response } from "express";
import Joi from "joi";
import TransferService from "../services/transfer.service";
import PaginationUtil from "../utils/pagination.util";
import ApiError from "../utils/api-error.util";
import { locationIdSchema, locationViewerOf } from "./location.controller";

const STATUSES = ["DRAFT", "DISPATCHED", "RECEIVED", "PARTIALLY_RECEIVED", "CANCELLED"];
// Precision against the unit is checked in the service, which knows the unit.
const quantity = Joi.string().trim().min(1).max(20);
const note = Joi.string().trim().max(300).allow("", null);
const lines = Joi.array()
  .items(Joi.object({ variantId: Joi.string().required(), quantity: quantity.required() }))
  .min(1)
  .max(200);

export default class TransferCtrl {
  static async list(req: Request, res: Response) {
    const { value, error } = Joi.object({
      status: Joi.string().valid(...STATUSES),
      locationId: locationIdSchema,
    }).validate({ status: req.query.status, locationId: req.query.locationId });
    if (error) return res.status(400).json({ message: error.message });

    try {
      const result = await TransferService.list(locationViewerOf(req), { ...PaginationUtil.parse(req.query), ...value });
      return res.json({ message: result });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async get(req: Request, res: Response) {
    try {
      return res.json({ message: await TransferService.get(locationViewerOf(req), req.params.id) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async create(req: Request, res: Response) {
    const schema = Joi.object({
      fromLocationId: locationIdSchema.required(),
      toLocationId: locationIdSchema.required(),
      note,
      lines: lines.required(),
    });
    const { value, error } = schema.validate(req.body ?? {}, { stripUnknown: true });
    if (error) return res.status(400).json({ message: error.message });

    try {
      const transfer = await TransferService.create(locationViewerOf(req), { ...value, note: value.note || null });
      return res.status(201).json({ message: transfer });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async update(req: Request, res: Response) {
    const schema = Joi.object({ toLocationId: locationIdSchema, note, lines }).min(1);
    const { value, error } = schema.validate(req.body ?? {}, { stripUnknown: true });
    if (error) return res.status(400).json({ message: error.message });

    try {
      const input = { ...value, ...(value.note !== undefined && { note: value.note || null }) };
      return res.json({ message: await TransferService.update(locationViewerOf(req), req.params.id, input) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async dispatch(req: Request, res: Response) {
    try {
      return res.json({ message: await TransferService.dispatch(locationViewerOf(req), req.params.id) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async receive(req: Request, res: Response) {
    const schema = Joi.object({
      lines: Joi.array()
        .items(
          Joi.object({
            itemId: Joi.string().required(),
            quantityReceived: quantity.required(),
            discrepancyReason: Joi.string().trim().max(200).allow("", null),
          }),
        )
        .max(200)
        .default([]),
    });
    const { value, error } = schema.validate(req.body ?? {}, { stripUnknown: true });
    if (error) return res.status(400).json({ message: error.message });

    try {
      const input = {
        lines: value.lines.map((l: any) => ({ ...l, discrepancyReason: l.discrepancyReason || null })),
      };
      return res.json({ message: await TransferService.receive(locationViewerOf(req), req.params.id, input) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async cancel(req: Request, res: Response) {
    try {
      return res.json({ message: await TransferService.cancel(locationViewerOf(req), req.params.id) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }
}
