import { Request, Response } from "express";
import Joi from "joi";
import CatalogService from "../services/catalog.service";
import ApiError from "../utils/api-error.util";
import PaginationUtil from "../utils/pagination.util";

export const CATALOG_STATUSES = ["ACTIVE", "ARCHIVED"];

const categoryName = Joi.string().trim().min(1).max(60);

export default class CatalogCtrl {
  static async listUnits(_req: Request, res: Response) {
    try {
      return res.json({ message: await CatalogService.listUnits() });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async listCategories(req: Request, res: Response) {
    const { status = "ACTIVE" } = req.query;

    const { error } = Joi.string()
      .valid(...CATALOG_STATUSES)
      .validate(status);
    if (error) return res.status(400).json({ message: error.message });

    try {
      const result = await CatalogService.listCategories({
        ...PaginationUtil.parse(req.query),
        status: status as any,
        search: PaginationUtil.parseSearch(req.query.search),
      });
      return res.json({ message: result });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async createCategory(req: Request, res: Response) {
    const { name } = req.body ?? {};

    const { error } = Joi.object({ name: categoryName.required() }).validate({ name });
    if (error) return res.status(400).json({ message: error.message });

    try {
      return res.status(201).json({ message: await CatalogService.createCategory(name) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async updateCategory(req: Request, res: Response) {
    const { name, status } = req.body ?? {};

    const schema = Joi.object({
      name: categoryName,
      status: Joi.string().valid(...CATALOG_STATUSES),
    }).or("name", "status");

    const { error } = schema.validate({ name, status });
    if (error) return res.status(400).json({ message: error.message });

    try {
      return res.json({ message: await CatalogService.updateCategory(req.params.id, { name, status }) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }
}
