import { Request, Response } from "express";
import Joi from "joi";
import AnalyticsService, { RANGES } from "../services/analytics.service";
import PermissionUtil from "../utils/permission.util";
import ApiError from "../utils/api-error.util";

export default class AnalyticsCtrl {
  static async sales(req: Request, res: Response) {
    const schema = Joi.object({
      range: Joi.string()
        .valid(...Object.keys(RANGES))
        .default("30d"),
      scope: Joi.string().valid("store", "mine").default("store"),
      // One store or warehouse's sales; every location when left out.
      locationId: Joi.string().trim().min(1).max(40),
    });

    const { range, scope, locationId } = req.query;
    const { value, error } = schema.validate({ range, scope, locationId });
    if (error) return res.status(400).json({ message: error.message });

    const user = req.user!;
    try {
      const report = await AnalyticsService.sales(
        {
          id: user.id,
          isAdmin: user.role === "ADMIN",
          canViewCost: PermissionUtil.has(user.role, user.permissions, "COST_VIEW"),
        },
        value.range,
        value.scope,
        value.locationId,
      );
      return res.json({ message: report });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }
}
