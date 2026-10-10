import { Request, Response } from "express";
import Joi from "joi";
import ForgotPasswordService from "../services/forgot-password.service";
import CookieUtil from "../utils/cookie.util";
import ApiError from "../utils/api-error.util";

export default class ForgotPasswordCtrl {
  static async sendOtp(req: Request, res: Response) {
    const { email } = req.body ?? {};

    const { error } = Joi.object({ email: Joi.string().email().required() }).validate({ email });
    if (error) return res.status(400).json({ message: error.message });

    try {
      await ForgotPasswordService.sendOtp(email);
      return res.json({ message: "If an account uses that email, we sent it a code." });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async verifyOtp(req: Request, res: Response) {
    const { email, otp } = req.body ?? {};

    const schema = Joi.object({
      email: Joi.string().email().required(),
      otp: Joi.string().length(6).required(),
    });

    const { error } = schema.validate({ email, otp });
    if (error) return res.status(400).json({ message: error.message });

    try {
      const verificationToken = await ForgotPasswordService.verifyOtp(email, otp);
      return res.json({ message: { verificationToken } });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async resetPassword(req: Request, res: Response) {
    const { verificationToken, password, confirmPassword } = req.body ?? {};

    const schema = Joi.object({
      verificationToken: Joi.string().required(),
      password: Joi.string().min(8).max(128).required(),
      confirmPassword: Joi.any().valid(Joi.ref("password")).required().messages({
        "any.only": "Password and confirm password must match.",
      }),
    });

    const { error } = schema.validate({ verificationToken, password, confirmPassword });
    if (error) return res.status(400).json({ message: error.message });

    try {
      const { accessToken, refreshToken, user } = await ForgotPasswordService.resetPassword(verificationToken, password, {
        userAgent: req.get("user-agent"),
        ip: req.ip,
      });
      CookieUtil.setRefreshTokenCookie(res, refreshToken);
      return res.json({ message: { accessToken, user } });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }
}
