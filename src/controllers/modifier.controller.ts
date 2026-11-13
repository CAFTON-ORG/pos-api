import { Request, Response } from "express";
import Joi from "joi";
import ModifierService, { type ModifierGroupInput, type ModifierViewer } from "../services/modifier.service";
import { CATALOG_STATUSES } from "./catalog.controller";
import PaginationUtil from "../utils/pagination.util";
import PermissionUtil from "../utils/permission.util";
import ApiError from "../utils/api-error.util";
import type { CatalogStatus } from "../generated/prisma/client";

// Centavos, like product prices: ₱100,000.00 at most.
const money = Joi.number().integer().min(0).max(10_000_000);

const groupSchema = Joi.object({
  name: Joi.string().trim().min(1).max(60).required(),
  minSelect: Joi.number().integer().min(0).max(20).default(0),
  maxSelect: Joi.number().integer().min(1).max(20).default(1),
  modifiers: Joi.array()
    .items(
      Joi.object({
        id: Joi.string(),
        name: Joi.string().trim().min(1).max(60).required(),
        priceDelta: money.default(0),
        costDelta: money.allow(null).default(null),
        variantId: Joi.string().max(40).allow(null).default(null),
        // Precision against the item's unit is checked in the service.
        stockQuantity: Joi.string().trim().max(20).allow("", null).default(null),
      }),
    )
    .min(1)
    .max(40)
    .required(),
});

function viewerOf(req: Request): ModifierViewer {
  const user = req.user!;
  return { canViewCost: PermissionUtil.has(user.role, user.permissions, "COST_VIEW") };
}

export default class ModifierCtrl {
  static async list(req: Request, res: Response) {
    const { value: status, error } = Joi.string()
      .valid(...CATALOG_STATUSES)
      .default("ACTIVE")
      .validate(req.query.status);
    if (error) return res.status(400).json({ message: error.message });

    try {
      const groups = await ModifierService.list(viewerOf(req), {
        status: status as CatalogStatus,
        search: PaginationUtil.parseSearch(req.query.search),
      });
      return res.json({ message: groups });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async get(req: Request, res: Response) {
    try {
      return res.json({ message: await ModifierService.get(viewerOf(req), req.params.id) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async create(req: Request, res: Response) {
    const { value, error } = groupSchema.validate(req.body ?? {}, { stripUnknown: true });
    if (error) return res.status(400).json({ message: error.message });
    if (value.modifiers.some((m: any) => m.id)) {
      return res.status(400).json({ message: "A new group can't reference existing options." });
    }

    try {
      return res
        .status(201)
        .json({ message: await ModifierService.create(viewerOf(req), value as ModifierGroupInput) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async update(req: Request, res: Response) {
    const { value, error } = groupSchema.validate(req.body ?? {}, { stripUnknown: true });
    if (error) return res.status(400).json({ message: error.message });

    try {
      return res.json({
        message: await ModifierService.update(viewerOf(req), req.params.id, value as ModifierGroupInput),
      });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async archive(req: Request, res: Response) {
    try {
      return res.json({ message: await ModifierService.setStatus(viewerOf(req), req.params.id, "ARCHIVED") });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async restore(req: Request, res: Response) {
    try {
      return res.json({ message: await ModifierService.setStatus(viewerOf(req), req.params.id, "ACTIVE") });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }
}
