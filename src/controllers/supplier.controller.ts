import { Request, Response } from "express";
import Joi from "joi";
import SupplierService from "../services/supplier.service";
import { SUPPLIER_SORTS } from "../repositories/supplier.repository";
import PaginationUtil from "../utils/pagination.util";
import ApiError from "../utils/api-error.util";
import PermissionUtil from "../utils/permission.util";

const STATUSES = ["ACTIVE", "ARCHIVED"];

const fields = {
  code: Joi.string()
    .trim()
    .max(12)
    .pattern(/^[A-Za-z0-9-]+$/)
    .message('"code" can only have letters, numbers and dashes')
    .allow("", null),
  name: Joi.string().trim().min(1).max(100),
  contactName: Joi.string().trim().max(100).allow("", null),
  email: Joi.string().trim().email().max(120).allow("", null),
  phone: Joi.string().trim().max(40).allow("", null),
  address: Joi.string().trim().max(200).allow("", null),
  tin: Joi.string().trim().max(30).allow("", null),
  // Days to pay an invoice: 0 is cash on delivery, 30 is "net 30".
  paymentTermsDays: Joi.number().integer().min(0).max(365).allow(null),
  notes: Joi.string().trim().max(500).allow("", null),
};

export default class SupplierCtrl {
  static async list(req: Request, res: Response) {
    const schema = Joi.object({
      status: Joi.string()
        .valid(...STATUSES)
        .default("ACTIVE"),
      sort: Joi.string()
        .valid(...SUPPLIER_SORTS)
        .default("name"),
      dir: Joi.string()
        .valid("asc", "desc")
        .default((parent: { sort: string }) => (parent.sort === "name" ? "asc" : "desc")),
    });
    const { status, sort, dir } = req.query;
    const { value, error } = schema.validate({ status, sort, dir });
    if (error) return res.status(400).json({ message: error.message });

    try {
      const result = await SupplierService.list({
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
      const canPay = PermissionUtil.has(req.user!.role, req.user!.permissions, "SUPPLIER_PAYMENTS");
      return res.json({ message: await SupplierService.get(req.params.id, { canPay }) });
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
      return res.status(201).json({ message: await SupplierService.create(value) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async update(req: Request, res: Response) {
    const { value, error } = Joi.object(fields)
      .min(1)
      .validate(req.body ?? {}, { stripUnknown: true });
    if (error) return res.status(400).json({ message: error.message });

    try {
      return res.json({ message: await SupplierService.update(req.params.id, value) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async archive(req: Request, res: Response) {
    try {
      return res.json({ message: await SupplierService.setStatus(req.params.id, "ARCHIVED") });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async restore(req: Request, res: Response) {
    try {
      return res.json({ message: await SupplierService.setStatus(req.params.id, "ACTIVE") });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }
}
