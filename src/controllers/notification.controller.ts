import { Request, Response } from "express";
import Joi from "joi";
import NotificationService from "../services/notification.service";
import type { NotificationViewer } from "../repositories/notification.repository";
import PaginationUtil from "../utils/pagination.util";
import PermissionUtil from "../utils/permission.util";
import ApiError from "../utils/api-error.util";

const CATEGORIES = ["STOCK", "SALES", "SYSTEM"];

function viewerOf(req: Request): NotificationViewer {
  const user = req.user!;
  return {
    id: user.id,
    isAdmin: user.role === "ADMIN",
    permissions: PermissionUtil.effective(user.role, user.permissions),
  };
}

export default class NotificationCtrl {
  static async list(req: Request, res: Response) {
    const schema = Joi.object({
      category: Joi.string().valid(...CATEGORIES),
      unread: Joi.boolean().default(false),
    });
    const { value, error } = schema.validate({ category: req.query.category, unread: req.query.unread });
    if (error) return res.status(400).json({ message: error.message });

    try {
      const result = await NotificationService.list(viewerOf(req), { ...PaginationUtil.parse(req.query), ...value });
      return res.json({ message: result });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async markRead(req: Request, res: Response) {
    try {
      return res.json({ message: await NotificationService.markRead(viewerOf(req), req.params.id) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async markAllRead(req: Request, res: Response) {
    try {
      return res.json({ message: await NotificationService.markAllRead(viewerOf(req)) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }
}
