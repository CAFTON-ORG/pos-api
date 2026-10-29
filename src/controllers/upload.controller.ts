import { Request, Response } from "express";
import Joi from "joi";
import UploadService, { MAX_PRODUCT_IMAGE_BYTES, PRODUCT_IMAGE_TYPES } from "../services/upload.service";
import ApiError from "../utils/api-error.util";

export default class UploadCtrl {
  static async productImage(req: Request, res: Response) {
    const { contentType, size } = req.body ?? {};

    const schema = Joi.object({
      contentType: Joi.string()
        .valid(...Object.keys(PRODUCT_IMAGE_TYPES))
        .required()
        .messages({ "any.only": "Use a JPEG, PNG or WebP image." }),
      size: Joi.number()
        .integer()
        .min(1)
        .max(MAX_PRODUCT_IMAGE_BYTES)
        .required()
        .messages({ "number.max": "Images can be at most 2 MB." }),
    });

    const { error } = schema.validate({ contentType, size });
    if (error) return res.status(400).json({ message: error.message });

    try {
      return res.status(201).json({
        message: await UploadService.presignProductImage(req.user!.id, contentType, size),
      });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }
}
