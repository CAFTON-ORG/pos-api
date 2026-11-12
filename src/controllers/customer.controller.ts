import { Request, Response } from "express";
import Joi from "joi";
import CustomerService, { type CustomerViewer } from "../services/customer.service";
import { CUSTOMER_SORTS } from "../repositories/customer.repository";
import PaginationUtil from "../utils/pagination.util";
import PermissionUtil from "../utils/permission.util";
import ApiError from "../utils/api-error.util";

const STATUSES = ["ACTIVE", "ARCHIVED"];

const fields = {
  name: Joi.string().trim().min(1).max(100),
  phone: Joi.string()
    .trim()
    .max(30)
    .pattern(/^\+?[\d\s().-]+$/)
    .message('"phone" can only have digits, spaces, dashes, brackets and a leading +')
    .allow("", null),
  email: Joi.string().trim().email().max(120).allow("", null),
  address: Joi.string().trim().max(200).allow("", null),
  tin: Joi.string().trim().max(30).allow("", null),
  notes: Joi.string().trim().max(500).allow("", null),
};

function viewerOf(req: Request): CustomerViewer {
  const user = req.user!;
  return {
    id: user.id,
    isAdmin: user.role === "ADMIN",
    canManage: PermissionUtil.has(user.role, user.permissions, "CUSTOMERS_MANAGE"),
  };
}

export default class CustomerCtrl {
  static async list(req: Request, res: Response) {
    const schema = Joi.object({
      status: Joi.string()
        .valid(...STATUSES)
        .default("ACTIVE"),
      sort: Joi.string()
        .valid(...CUSTOMER_SORTS)
        .default("name"),
      // Names read A→Z; newest first.
      dir: Joi.string()
        .valid("asc", "desc")
        .default((parent: { sort: string }) => (parent.sort === "name" ? "asc" : "desc")),
    });
    const { status, sort, dir } = req.query;
    const { value, error } = schema.validate({ status, sort, dir });
    if (error) return res.status(400).json({ message: error.message });

    try {
      const result = await CustomerService.list(viewerOf(req), {
        ...PaginationUtil.parse(req.query),
        search: PaginationUtil.parseSearch(req.query.search),
        ...value,
      });
      return res.json({ message: result });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async get(req: Request, res: Response) {
    try {
      return res.json({ message: await CustomerService.get(viewerOf(req), req.params.id) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async create(req: Request, res: Response) {
    const { value, error } = Joi.object({ ...fields, name: fields.name.required() }).validate(req.body ?? {}, {
      stripUnknown: true,
    });
    if (error) return res.status(400).json({ message: error.message });

    try {
      return res.status(201).json({ message: await CustomerService.create(viewerOf(req), value) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async update(req: Request, res: Response) {
    const { value, error } = Joi.object(fields).min(1).validate(req.body ?? {}, { stripUnknown: true });
    if (error) return res.status(400).json({ message: error.message });

    try {
      return res.json({ message: await CustomerService.update(viewerOf(req), req.params.id, value) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async archive(req: Request, res: Response) {
    try {
      return res.json({ message: await CustomerService.setStatus(viewerOf(req), req.params.id, "ARCHIVED") });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async restore(req: Request, res: Response) {
    try {
      return res.json({ message: await CustomerService.setStatus(viewerOf(req), req.params.id, "ACTIVE") });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }
}
