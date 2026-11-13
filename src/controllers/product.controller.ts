import { Request, Response } from "express";
import Joi from "joi";
import ProductService, { CatalogViewer } from "../services/product.service";
import { PRODUCT_SORTS } from "../repositories/product.repository";
import { CATALOG_STATUSES } from "./catalog.controller";
import PaginationUtil from "../utils/pagination.util";
import PermissionUtil from "../utils/permission.util";
import ApiError from "../utils/api-error.util";

// Centavos: ₱100,000.00 at most, the same cap as the web form.
const money = Joi.number().integer().min(0).max(10_000_000);
// Precision against the unit is checked in the service, which knows the unit.
const quantity = Joi.string().trim().allow("", null);
const code = Joi.string().trim().max(64).allow("", null);
// Quick keys on the Register: two rows on a tablet is plenty.
const MAX_PINNED = 24;

const variantSchema = Joi.object({
  id: Joi.string(),
  name: Joi.string().trim().min(1).max(60).required(),
  unitId: Joi.string().required(),
  sku: code,
  barcode: code,
  price: money.required(),
  cost: money.allow(null),
  trackStock: Joi.boolean().required(),
  initialStock: quantity,
  lowStockThreshold: quantity,
});

const productSchema = Joi.object({
  name: Joi.string().trim().min(1).max(120).required(),
  description: Joi.string().trim().max(500).allow("", null),
  categoryId: Joi.string().allow(null),
  // A File id from POST /api/uploads/product-image, or null for no photo.
  imageFileId: Joi.string().max(64).allow(null),
  variants: Joi.array().items(variantSchema).min(1).max(50).required(),
  // Left out: the product keeps the groups it has.
  modifierGroupIds: Joi.array().items(Joi.string().max(40)).max(20),
});

function viewerOf(req: Request): CatalogViewer {
  const user = req.user!;
  return { id: user.id, canViewCost: PermissionUtil.has(user.role, user.permissions, "COST_VIEW") };
}

function productInput(body: any) {
  return {
    name: body.name,
    description: body.description ?? null,
    categoryId: body.categoryId ?? null,
    imageFileId: body.imageFileId ?? null,
    variants: body.variants.map((v: any) => ({
      id: v.id,
      name: v.name,
      unitId: v.unitId,
      sku: v.sku ?? null,
      barcode: v.barcode ?? null,
      price: v.price,
      cost: v.cost ?? null,
      trackStock: v.trackStock,
      initialStock: v.initialStock ?? null,
      lowStockThreshold: v.lowStockThreshold ?? null,
    })),
    modifierGroupIds: body.modifierGroupIds,
  };
}

export default class ProductCtrl {
  static async list(req: Request, res: Response) {
    const { status = "ACTIVE", categoryId, sort, dir } = req.query;

    const schema = Joi.object({
      status: Joi.string().valid(...CATALOG_STATUSES),
      categoryId: Joi.string(),
      sort: Joi.string()
        .valid(...PRODUCT_SORTS)
        .default("name"),
      dir: Joi.string().valid("asc", "desc").default("asc"),
    });

    const { value, error } = schema.validate({ status, categoryId, sort, dir });
    if (error) return res.status(400).json({ message: error.message });

    try {
      const result = await ProductService.list(viewerOf(req), {
        ...PaginationUtil.parse(req.query),
        search: PaginationUtil.parseSearch(req.query.search),
        categoryId: categoryId as string | undefined,
        status: status as any,
        sort: value.sort,
        dir: value.dir,
      });
      return res.json({ message: result });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async get(req: Request, res: Response) {
    try {
      return res.json({ message: await ProductService.get(viewerOf(req), req.params.id) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async create(req: Request, res: Response) {
    const { value, error } = productSchema.validate(req.body ?? {}, { stripUnknown: true });
    if (error) return res.status(400).json({ message: error.message });
    if (value.variants.some((v: any) => v.id)) {
      return res.status(400).json({ message: "New products can't reference existing variants." });
    }

    try {
      return res.status(201).json({ message: await ProductService.create(viewerOf(req), productInput(value)) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async update(req: Request, res: Response) {
    const { value, error } = productSchema.validate(req.body ?? {}, { stripUnknown: true });
    if (error) return res.status(400).json({ message: error.message });

    try {
      return res.json({ message: await ProductService.update(viewerOf(req), req.params.id, productInput(value)) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async listPinned(req: Request, res: Response) {
    try {
      return res.json({ message: await ProductService.listPinned(viewerOf(req)) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async setPinned(req: Request, res: Response) {
    const schema = Joi.object({
      productIds: Joi.array().items(Joi.string()).unique().max(MAX_PINNED).required().messages({
        "array.max": `The Register has room for ${MAX_PINNED} quick keys.`,
        "array.unique": "List each product once.",
      }),
    });
    const { value, error } = schema.validate(req.body ?? {});
    if (error) return res.status(400).json({ message: error.message });

    try {
      return res.json({ message: await ProductService.setPinned(viewerOf(req), value.productIds) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async archive(req: Request, res: Response) {
    try {
      return res.json({ message: await ProductService.setStatus(viewerOf(req), req.params.id, "ARCHIVED") });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async restore(req: Request, res: Response) {
    try {
      return res.json({ message: await ProductService.setStatus(viewerOf(req), req.params.id, "ACTIVE") });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }
}
