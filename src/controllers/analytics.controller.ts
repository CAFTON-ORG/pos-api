import { Request, Response } from "express";
import Joi from "joi";
import AnalyticsService, { RANGES } from "../services/analytics.service";
import PermissionUtil from "../utils/permission.util";
import ApiError from "../utils/api-error.util";
import { DATE_KEY, PRESETS, type PeriodQuery } from "../utils/report-window.util";

/**
 * The period and scope from the query string. A period is one of: `preset`
 * (today, week, month), `from`/`to` (local days, YYYY-MM-DD, inclusive, up to
 * a year), or the older `range` (1d, 7d, 30d, 90d). Left out: this month.
 */
const querySchema = Joi.object({
  preset: Joi.string().valid(...PRESETS),
  from: Joi.string().pattern(DATE_KEY).messages({ "string.pattern.base": '"from" must be a date (YYYY-MM-DD).' }),
  to: Joi.string().pattern(DATE_KEY).messages({ "string.pattern.base": '"to" must be a date (YYYY-MM-DD).' }),
  range: Joi.string().valid(...Object.keys(RANGES)),
  scope: Joi.string().valid("store", "mine").default("store"),
  // One store or warehouse; every location when left out.
  locationId: Joi.string().trim().min(1).max(40),
});

function queryOf(req: Request) {
  const { preset, from, to, range, scope, locationId } = req.query;
  const { value, error } = querySchema.validate({ preset, from, to, range, scope, locationId });
  if (error) throw new ApiError(400, error.message);
  const period: PeriodQuery = { preset: value.preset, from: value.from, to: value.to, range: value.range };
  return { period, scope: value.scope as "store" | "mine", locationId: value.locationId as string | undefined };
}

function viewerOf(req: Request) {
  const { id, role, permissions } = req.user!;
  const has = (p: Parameters<typeof PermissionUtil.has>[2]) => PermissionUtil.has(role, permissions, p);
  return {
    id,
    isAdmin: role === "ADMIN",
    canViewCost: has("COST_VIEW"),
    canViewInventory: has("INVENTORY_VIEW"),
    canViewPurchasing: has("PURCHASING_VIEW"),
  };
}

export default class AnalyticsCtrl {
  static async sales(req: Request, res: Response) {
    try {
      const { period, scope, locationId } = queryOf(req);
      // Kept for older links and the dashboard header: no period means the last 30 days here.
      const asked = period.preset || period.from || period.to || period.range ? period : { range: "30d" as const };
      return res.json({ message: await AnalyticsService.sales(viewerOf(req), asked, scope, locationId) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async overview(req: Request, res: Response) {
    try {
      const { period, scope, locationId } = queryOf(req);
      return res.json({ message: await AnalyticsService.overview(viewerOf(req), period, scope, locationId) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }
}
