import { Request, Response } from "express";
import Joi from "joi";
import BusinessService, { SAMPLE_CATEGORIES } from "../services/business.service";
import InvitationService from "../services/invitation.service";
import ApiError from "../utils/api-error.util";
import { replaceSession, sessionContext } from "./auth.controller";

/** An IANA zone the server knows ("Asia/Manila"). */
const timezone = Joi.string()
  .max(64)
  .custom((value: string, helpers) => {
    try {
      new Intl.DateTimeFormat("en", { timeZone: value });
      return value;
    } catch {
      return helpers.message({ custom: "Pick a valid time zone." });
    }
  });
const name = Joi.string().trim().min(1).max(100);

/** The current business of the request (validSession guarantees one). */
const current = (req: Request) => ({
  userId: req.user!.id,
  businessId: req.user!.businessId!,
  membershipRole: req.user!.membershipRole,
});

export default class BusinessCtrl {
  static async listMine(req: Request, res: Response) {
    try {
      return res.json({ message: await BusinessService.listMine(req.user!.id) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async create(req: Request, res: Response) {
    const schema = Joi.object({
      name: name.required(),
      timezone,
      address: Joi.string().trim().max(300).allow("", null),
      phone: Joi.string().trim().max(40).allow("", null),
      tin: Joi.string().trim().max(40).allow("", null),
      vatRegistered: Joi.boolean(),
      locationName: Joi.string().trim().min(1).max(100),
      sampleCategories: Joi.string().valid(...Object.keys(SAMPLE_CATEGORIES)),
    });
    const { value, error } = schema.validate(req.body ?? {});
    if (error) return res.status(400).json({ message: error.message });

    const blank = (v: string | null | undefined) => (v ? v : null);
    try {
      const result = await BusinessService.create(
        req.user!.id,
        { ...value, address: blank(value.address), phone: blank(value.phone), tin: blank(value.tin) },
        sessionContext(req),
      );
      // Past their first business: sent for a platform admin's approval, and
      // the session stays as it is.
      if ("requested" in result) return res.status(202).json({ message: { request: result.requested } });
      return await replaceSession(req, res, async () => result.created, 201);
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async listRequests(req: Request, res: Response) {
    try {
      return res.json({ message: await BusinessService.listMyRequests(req.user!.id) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async cancelRequest(req: Request, res: Response) {
    try {
      await BusinessService.cancelRequest(req.user!.id, req.params.id);
      return res.json({ message: "Request cancelled." });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async switchTo(req: Request, res: Response) {
    try {
      return await replaceSession(req, res, () =>
        BusinessService.switchTo(req.user!.id, req.params.id, sessionContext(req)),
      );
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async update(req: Request, res: Response) {
    const schema = Joi.object({ name, timezone }).or("name", "timezone");
    const { value, error } = schema.validate(req.body ?? {});
    if (error) return res.status(400).json({ message: error.message });

    try {
      return res.json({ message: await BusinessService.update(req.user!.businessId!, value) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async transferOwnership(req: Request, res: Response) {
    const { membershipId } = req.body ?? {};
    const { error } = Joi.object({ membershipId: Joi.string().max(64).required() }).validate({ membershipId });
    if (error) return res.status(400).json({ message: error.message });

    try {
      return await replaceSession(req, res, () =>
        BusinessService.transferOwnership(current(req), membershipId, sessionContext(req)),
      );
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async leave(req: Request, res: Response) {
    try {
      return await replaceSession(req, res, () => BusinessService.leave(current(req), sessionContext(req)));
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async remove(req: Request, res: Response) {
    const { confirmName } = req.body ?? {};
    const { error } = Joi.object({ confirmName: Joi.string().max(100).required() }).validate({ confirmName });
    if (error) return res.status(400).json({ message: error.message });

    try {
      return await replaceSession(req, res, () =>
        BusinessService.remove(current(req), confirmName, sessionContext(req)),
      );
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  // ─── Invitations (pos-api#59) ──────────────────────────────────────────────

  static async invitations(req: Request, res: Response) {
    try {
      return res.json({ message: await InvitationService.list(req.user!.id) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  /** Accepts and switches into the business. */
  static async acceptInvitation(req: Request, res: Response) {
    try {
      return await replaceSession(req, res, () =>
        InvitationService.accept(req.user!.id, req.params.membershipId, sessionContext(req)),
      );
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async declineInvitation(req: Request, res: Response) {
    try {
      await InvitationService.decline(req.user!.id, req.params.membershipId);
      return res.json({ message: "Invitation declined." });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }
}
