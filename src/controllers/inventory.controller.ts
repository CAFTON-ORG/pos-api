import { Request, Response } from "express";
import Joi from "joi";
import InventoryService, { InventoryViewer } from "../services/inventory.service";
import { INVENTORY_SORTS } from "../repositories/inventory.repository";
import PaginationUtil from "../utils/pagination.util";
import PermissionUtil from "../utils/permission.util";
import ApiError from "../utils/api-error.util";

// Precision against the unit is checked in the service, which knows the unit.
const quantity = Joi.string().trim().min(1).max(20);
const reason = Joi.string().trim().max(200);

function viewerOf(req: Request): InventoryViewer {
  const user = req.user!;
  return {
    id: user.id,
    isAdmin: user.role === "ADMIN",
    canViewCost: PermissionUtil.has(user.role, user.permissions, "COST_VIEW"),
  };
}

export default class InventoryCtrl {
  static async summary(req: Request, res: Response) {
    try {
      return res.json({ message: await InventoryService.summary(viewerOf(req)) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async list(req: Request, res: Response) {
    const { filter = "all", categoryId, sort, dir } = req.query;

    const schema = Joi.object({
      filter: Joi.string().valid("all", "low", "out"),
      categoryId: Joi.string(),
      sort: Joi.string()
        .valid(...INVENTORY_SORTS)
        .default("urgency"),
      dir: Joi.string().valid("asc", "desc").default("asc"),
    });

    const { value, error } = schema.validate({ filter, categoryId, sort, dir });
    if (error) return res.status(400).json({ message: error.message });

    try {
      const result = await InventoryService.list(viewerOf(req), {
        ...PaginationUtil.parse(req.query),
        search: PaginationUtil.parseSearch(req.query.search),
        categoryId: categoryId as string | undefined,
        filter: filter as any,
        sort: value.sort,
        dir: value.dir,
      });
      return res.json({ message: result });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async movements(req: Request, res: Response) {
    try {
      const page = PaginationUtil.parse(req.query);
      return res.json({ message: await InventoryService.movements(viewerOf(req), req.params.id, page) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async restock(req: Request, res: Response) {
    const schema = Joi.object({
      quantity: quantity.required(),
      // Centavos per unit, the same cap as a product's cost.
      unitCost: Joi.number().integer().min(0).max(10_000_000).allow(null),
      reason: reason.allow("", null),
    });

    const { value, error } = schema.validate(req.body ?? {}, { stripUnknown: true });
    if (error) return res.status(400).json({ message: error.message });

    try {
      const movement = await InventoryService.restock(viewerOf(req), req.params.id, {
        quantity: value.quantity,
        unitCost: value.unitCost ?? null,
        reason: value.reason || null,
      });
      return res.status(201).json({ message: movement });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async receive(req: Request, res: Response) {
    const schema = Joi.object({
      reference: Joi.string().trim().max(60).allow("", null),
      note: Joi.string().trim().max(200).allow("", null),
      lines: Joi.array()
        .items(
          Joi.object({
            variantId: Joi.string().required(),
            quantity: quantity.required(),
            unitCost: Joi.number().integer().min(0).max(10_000_000).allow(null),
          }),
        )
        .min(1)
        .max(200)
        .required(),
    });

    const { value, error } = schema.validate(req.body ?? {}, { stripUnknown: true });
    if (error) return res.status(400).json({ message: error.message });

    try {
      const result = await InventoryService.receive(viewerOf(req), {
        reference: value.reference || null,
        note: value.note || null,
        lines: value.lines.map((l: any) => ({ ...l, unitCost: l.unitCost ?? null })),
      });
      return res.status(201).json({ message: result });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async count(req: Request, res: Response) {
    const schema = Joi.object({
      reason: reason.min(1).required(),
      lines: Joi.array()
        .items(Joi.object({ variantId: Joi.string().required(), countedQty: quantity.required() }))
        .min(1)
        .max(500)
        .required(),
    });

    const { value, error } = schema.validate(req.body ?? {}, { stripUnknown: true });
    if (error) return res.status(400).json({ message: error.message });

    try {
      return res.status(201).json({ message: await InventoryService.count(viewerOf(req), value) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async adjust(req: Request, res: Response) {
    const schema = Joi.object({
      type: Joi.string().valid("ADJUSTMENT", "WASTE", "COUNT").required(),
      quantity: quantity.when("type", { is: "COUNT", then: Joi.forbidden(), otherwise: Joi.required() }),
      countedQty: quantity.when("type", { is: "COUNT", then: Joi.required(), otherwise: Joi.forbidden() }),
      // Every manual change says why; it's what the history is for.
      reason: reason.min(1).required(),
      override: Joi.boolean().default(false),
    });

    const { value, error } = schema.validate(req.body ?? {}, { stripUnknown: true });
    if (error) return res.status(400).json({ message: error.message });

    try {
      return res.status(201).json({ message: await InventoryService.adjust(viewerOf(req), req.params.id, value) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }
}
