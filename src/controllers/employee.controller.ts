import { Request, Response } from "express";
import Joi from "joi";
import EmployeeService from "../services/employee.service";
import PaginationUtil from "../utils/pagination.util";
import ApiError from "../utils/api-error.util";
import { ALL_PERMISSIONS } from "../utils/permission.util";

const ROLES = ["ADMIN", "EMPLOYEE"];
const STATUSES = ["INVITED", "ACTIVE", "DISABLED"];

export default class EmployeeCtrl {
  static async list(req: Request, res: Response) {
    const { role, status } = req.query;

    const schema = Joi.object({
      role: Joi.string().valid(...ROLES),
      status: Joi.string().valid(...STATUSES),
    });

    const { error } = schema.validate({ role, status });
    if (error) return res.status(400).json({ message: error.message });

    try {
      const result = await EmployeeService.list({
        ...PaginationUtil.parse(req.query),
        search: PaginationUtil.parseSearch(req.query.search),
        role: role as any,
        status: status as any,
      });
      return res.json({ message: result });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async invite(req: Request, res: Response) {
    const { email, name, role } = req.body ?? {};

    const schema = Joi.object({
      email: Joi.string().email().required(),
      name: Joi.string().trim().min(1).max(100).required(),
      role: Joi.string()
        .valid(...ROLES)
        .required(),
    });

    const { error } = schema.validate({ email, name, role });
    if (error) return res.status(400).json({ message: error.message });

    try {
      return res.status(201).json({ message: await EmployeeService.invite({ email, name, role }) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async resendInvite(req: Request, res: Response) {
    try {
      return res.json({ message: await EmployeeService.resendInvite(req.params.id) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async update(req: Request, res: Response) {
    const { name, role, permissions } = req.body ?? {};

    const schema = Joi.object({
      name: Joi.string().trim().min(1).max(100),
      role: Joi.string().valid(...ROLES),
      // The full set to grant, replacing what they had; [] removes them all.
      permissions: Joi.array()
        .items(Joi.string().valid(...ALL_PERMISSIONS))
        .unique(),
    }).or("name", "role", "permissions");

    const { error } = schema.validate({ name, role, permissions });
    if (error) return res.status(400).json({ message: error.message });

    try {
      return res.json({
        message: await EmployeeService.update(req.user!.id, req.params.id, { name, role, permissions }),
      });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async disable(req: Request, res: Response) {
    try {
      return res.json({ message: await EmployeeService.disable(req.user!.id, req.params.id) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async enable(req: Request, res: Response) {
    try {
      return res.json({ message: await EmployeeService.enable(req.params.id) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async forceSignOut(req: Request, res: Response) {
    try {
      await EmployeeService.forceSignOut(req.params.id);
      return res.json({ message: "Employee signed out on every device." });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }
}
