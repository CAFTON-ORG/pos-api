import { Request, Response } from "express";
import Joi from "joi";
import EmployeeService from "../services/employee.service";
import PaginationUtil from "../utils/pagination.util";
import ApiError from "../utils/api-error.util";
import PermissionUtil, { ALL_PERMISSIONS } from "../utils/permission.util";
import { EMPLOYEE_SORTS } from "../repositories/membership.repository";

const ROLES = ["ADMIN", "EMPLOYEE"];
// REMOVED: former members, listed only when asked for.
const STATUSES = ["INVITED", "ACTIVE", "DISABLED", "REMOVED"];

const actorOf = (req: Request) => ({ id: req.user!.id, membershipRole: req.user!.membershipRole });
const locationIdsSchema = Joi.array().items(Joi.string().trim().min(1).max(40)).unique().max(50);

export default class EmployeeCtrl {
  static async list(req: Request, res: Response) {
    const { role, status, sort, dir } = req.query;

    const schema = Joi.object({
      role: Joi.string().valid(...ROLES),
      status: Joi.string().valid(...STATUSES),
      sort: Joi.string()
        .valid(...EMPLOYEE_SORTS)
        .default("created"),
      // Newest first by default; names read A→Z.
      dir: Joi.string()
        .valid("asc", "desc")
        .default((parent: { sort: string }) => (parent.sort === "name" ? "asc" : "desc")),
    });

    const { value, error } = schema.validate({ role, status, sort, dir });
    if (error) return res.status(400).json({ message: error.message });

    try {
      const result = await EmployeeService.list({
        ...PaginationUtil.parse(req.query),
        search: PaginationUtil.parseSearch(req.query.search),
        role: role as any,
        status: status as any,
        sort: value.sort,
        dir: value.dir,
      });
      return res.json({ message: result });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async counts(req: Request, res: Response) {
    const { role } = req.query;

    const { error } = Joi.object({ role: Joi.string().valid(...ROLES) }).validate({ role });
    if (error) return res.status(400).json({ message: error.message });

    try {
      const counts = await EmployeeService.counts({
        search: PaginationUtil.parseSearch(req.query.search),
        role: role as any,
      });
      return res.json({ message: counts });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async get(req: Request, res: Response) {
    try {
      return res.json({ message: await EmployeeService.get(req.params.id) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async invite(req: Request, res: Response) {
    const { email, name, role, permissions, locationIds } = req.body ?? {};

    const schema = Joi.object({
      email: Joi.string().email().required(),
      name: Joi.string().trim().min(1).max(100).required(),
      role: Joi.string()
        .valid(...ROLES)
        .required(),
      // What an employee can do in Inventory from the start; ignored for admins.
      permissions: Joi.array()
        .items(Joi.string().valid(...ALL_PERMISSIONS))
        .unique(),
      // Where an employee works; none means the default location. Ignored for admins.
      locationIds: locationIdsSchema,
    });

    const { error } = schema.validate({ email, name, role, permissions, locationIds });
    if (error) return res.status(400).json({ message: error.message });
    const missing = role === "EMPLOYEE" && permissions ? PermissionUtil.missingRequirement(permissions) : null;
    if (missing) return res.status(400).json({ message: missing });

    try {
      return res
        .status(201)
        .json({ message: await EmployeeService.invite({ email, name, role, permissions, locationIds }) });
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
    const { name, role, permissions, locationIds } = req.body ?? {};

    const schema = Joi.object({
      name: Joi.string().trim().min(1).max(100),
      role: Joi.string().valid(...ROLES),
      // The full set to grant, replacing what they had; [] removes them all.
      permissions: Joi.array()
        .items(Joi.string().valid(...ALL_PERMISSIONS))
        .unique(),
      // The full set of locations, replacing what they had; [] means the default location only.
      locationIds: locationIdsSchema,
    }).or("name", "role", "permissions", "locationIds");

    const { error } = schema.validate({ name, role, permissions, locationIds });
    if (error) return res.status(400).json({ message: error.message });
    const missing = permissions ? PermissionUtil.missingRequirement(permissions) : null;
    if (missing) return res.status(400).json({ message: missing });

    try {
      return res.json({
        message: await EmployeeService.update(actorOf(req), req.params.id, { name, role, permissions, locationIds }),
      });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async disable(req: Request, res: Response) {
    try {
      return res.json({ message: await EmployeeService.disable(actorOf(req), req.params.id) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async enable(req: Request, res: Response) {
    try {
      return res.json({ message: await EmployeeService.enable(actorOf(req), req.params.id) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async forceSignOut(req: Request, res: Response) {
    try {
      await EmployeeService.forceSignOut(actorOf(req), req.params.id);
      return res.json({ message: "Employee signed out of this business on every device." });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  /** Takes them out of the business; their records stay, and they can be invited again. */
  static async remove(req: Request, res: Response) {
    try {
      return res.json({ message: await EmployeeService.remove(actorOf(req), req.params.id) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }
}
