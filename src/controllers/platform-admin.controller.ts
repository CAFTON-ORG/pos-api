import { Request, Response } from "express";
import Joi from "joi";
import PlatformAdminService from "../services/platform-admin.service";
import PaginationUtil from "../utils/pagination.util";
import ApiError from "../utils/api-error.util";

const id = Joi.string().trim().min(1).max(64);

/** Validates `value` against `schema`; answers 400 and returns null when it doesn't fit. */
function check<T>(res: Response, schema: Joi.Schema, value: unknown): T | null {
  const result = schema.validate(value);
  if (result.error) {
    res.status(400).json({ message: result.error.message });
    return null;
  }
  return result.value as T;
}

const listQuery = (req: Request) => ({
  ...PaginationUtil.parse(req.query),
  search: PaginationUtil.parseSearch(req.query.search),
});

/** The pos-admin app's API (/api/platform). Every route but login needs a platform admin. */
export default class PlatformAdminCtrl {
  static async login(req: Request, res: Response) {
    const body = check<{ email: string; password: string }>(
      res,
      Joi.object({ email: Joi.string().email().required(), password: Joi.string().max(128).required() }),
      { email: req.body?.email, password: req.body?.password },
    );
    if (!body) return;
    try {
      return res.json({ message: await PlatformAdminService.login(body.email, body.password) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async logout(req: Request, res: Response) {
    try {
      await PlatformAdminService.logout(req.platformAdmin!.id);
      return res.json({ message: "Signed out." });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async me(req: Request, res: Response) {
    try {
      return res.json({ message: await PlatformAdminService.me(req.platformAdmin!.id) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async stats(_req: Request, res: Response) {
    try {
      return res.json({ message: await PlatformAdminService.stats() });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async listUsers(req: Request, res: Response) {
    const query = check<{ status?: "ACTIVE" | "BLOCKED" }>(res, Joi.object({ status: Joi.string().valid("ACTIVE", "BLOCKED") }), {
      status: req.query.status,
    });
    if (!query) return;
    try {
      return res.json({ message: await PlatformAdminService.listUsers({ ...listQuery(req), ...query }) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async getUser(req: Request, res: Response) {
    if (!check(res, id, req.params.id)) return;
    try {
      return res.json({ message: await PlatformAdminService.getUser(req.params.id) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async blockUser(req: Request, res: Response) {
    if (!check(res, id, req.params.id)) return;
    try {
      return res.json({ message: await PlatformAdminService.blockUser(req.params.id) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async unblockUser(req: Request, res: Response) {
    if (!check(res, id, req.params.id)) return;
    try {
      return res.json({ message: await PlatformAdminService.unblockUser(req.params.id) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async deleteUser(req: Request, res: Response) {
    if (!check(res, id, req.params.id)) return;
    try {
      return res.json({ message: await PlatformAdminService.deleteUser(req.params.id) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async listBusinesses(req: Request, res: Response) {
    const query = check<{ status?: "ACTIVE" | "ARCHIVED" }>(
      res,
      Joi.object({ status: Joi.string().valid("ACTIVE", "ARCHIVED") }),
      { status: req.query.status },
    );
    if (!query) return;
    try {
      return res.json({ message: await PlatformAdminService.listBusinesses({ ...listQuery(req), ...query }) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async listRequests(req: Request, res: Response) {
    const query = check<{ status?: "PENDING" | "APPROVED" | "REJECTED" | "CANCELLED" }>(
      res,
      Joi.object({ status: Joi.string().valid("PENDING", "APPROVED", "REJECTED", "CANCELLED") }),
      { status: req.query.status },
    );
    if (!query) return;
    try {
      return res.json({ message: await PlatformAdminService.listRequests({ ...listQuery(req), ...query }) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async approveRequest(req: Request, res: Response) {
    if (!check(res, id, req.params.id)) return;
    try {
      return res.json({ message: await PlatformAdminService.approveRequest(req.platformAdmin!.id, req.params.id) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async rejectRequest(req: Request, res: Response) {
    if (!check(res, id, req.params.id)) return;
    const body = check<{ reason?: string | null }>(
      res,
      Joi.object({ reason: Joi.string().trim().max(500).allow("", null) }),
      { reason: req.body?.reason },
    );
    if (!body) return;
    try {
      return res.json({
        message: await PlatformAdminService.rejectRequest(req.platformAdmin!.id, req.params.id, body.reason || null),
      });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }
}
