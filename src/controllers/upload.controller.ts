import { Request, Response } from "express";
import Joi from "joi";
import UploadService, { MAX_PRODUCT_IMAGE_BYTES, PRODUCT_IMAGE_TYPES } from "../services/upload.service";
import ApiError from "../utils/api-error.util";
import type { FilePurpose } from "../generated/prisma/client";

const imageSchema = Joi.object({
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

/** A presigned upload URL for one image of this purpose. */
function image(purpose: FilePurpose) {
  return async (req: Request, res: Response) => {
    const { contentType, size } = req.body ?? {};
    const { error } = imageSchema.validate({ contentType, size });
    if (error) return res.status(400).json({ message: error.message });

    try {
      return res.status(201).json({ message: await UploadService.presignImage(purpose, req.user!.id, contentType, size) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  };
}

export default class UploadCtrl {
  static productImage = image("PRODUCT_IMAGE");
  static storeLogo = image("STORE_LOGO");
}
