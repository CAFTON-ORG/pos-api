import { Request, Response } from "express";
import Joi from "joi";
import LocationService, { type LocationViewer } from "../services/location.service";
import PaginationUtil from "../utils/pagination.util";
import PermissionUtil from "../utils/permission.util";
import ApiError from "../utils/api-error.util";

const TYPES = ["STORE", "WAREHOUSE"];
const STATUSES = ["ACTIVE", "ARCHIVED"];

const fields = {
  name: Joi.string().trim().min(1).max(60),
  code: Joi.string()
    .trim()
    .max(12)
    .pattern(/^[A-Za-z0-9-]+$/)
    .message('"code" can only have letters, numbers and dashes')
    .allow("", null),
  type: Joi.string().valid(...TYPES),
  address: Joi.string().trim().max(200).allow("", null),
  phone: Joi.string().trim().max(40).allow("", null),
};

/** Who is asking, for location access (see LocationService). Shared by every controller that takes a location. */
export function locationViewerOf(req: Request): LocationViewer {
  const user = req.user!;
  return {
    id: user.id,
    isAdmin: user.role === "ADMIN",
    canViewInventory: PermissionUtil.has(user.role, user.permissions, "INVENTORY_VIEW"),
    canViewCost: PermissionUtil.has(user.role, user.permissions, "COST_VIEW"),
  };
}

/** `?locationId=` / `{ locationId }`: optional, a non-empty string when given. */
export const locationIdSchema = Joi.string().trim().min(1).max(40);

export default class LocationCtrl {
  static async list(req: Request, res: Response) {
    const { status = "ACTIVE" } = req.query;
    const { error } = Joi.string()
      .valid(...STATUSES)
      .validate(status);
    if (error) return res.status(400).json({ message: error.message });

    try {
      const result = await LocationService.list(locationViewerOf(req), {
        ...PaginationUtil.parse(req.query),
        status: status as any,
        search: PaginationUtil.parseSearch(req.query.search),
      });
      return res.json({ message: result });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async get(req: Request, res: Response) {
    try {
      return res.json({ message: await LocationService.get(locationViewerOf(req), req.params.id) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async create(req: Request, res: Response) {
    const schema = Joi.object({ ...fields, name: fields.name.required(), type: fields.type.default("STORE") });
    const { value, error } = schema.validate(req.body ?? {}, { stripUnknown: true });
    if (error) return res.status(400).json({ message: error.message });

    try {
      return res.status(201).json({ message: await LocationService.create(locationViewerOf(req), value) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async update(req: Request, res: Response) {
    const schema = Joi.object(fields).min(1);
    const { value, error } = schema.validate(req.body ?? {}, { stripUnknown: true });
    if (error) return res.status(400).json({ message: error.message });

    try {
      return res.json({ message: await LocationService.update(locationViewerOf(req), req.params.id, value) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async archive(req: Request, res: Response) {
    try {
      return res.json({ message: await LocationService.archive(locationViewerOf(req), req.params.id) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async restore(req: Request, res: Response) {
    try {
      return res.json({ message: await LocationService.restore(locationViewerOf(req), req.params.id) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async makeDefault(req: Request, res: Response) {
    try {
      return res.json({ message: await LocationService.makeDefault(locationViewerOf(req), req.params.id) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }
}
