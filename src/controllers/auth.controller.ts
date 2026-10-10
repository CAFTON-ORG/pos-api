import { Request, Response } from "express";
import Joi from "joi";
import AuthService, { AuthResult, SessionContext } from "../services/auth.service";
import CookieUtil from "../utils/cookie.util";
import ApiError from "../utils/api-error.util";

const passwordRule = Joi.string().min(8).max(128);
const confirmRule = Joi.any().valid(Joi.ref("password")).required().messages({
  "any.only": "Password and confirm password must match.",
});

const sessionContext = (req: Request): SessionContext => ({ userAgent: req.get("user-agent"), ip: req.ip });

// The refresh token only ever travels in the httpOnly cookie; the body carries
// the access token and who signed in.
const sendSession = (res: Response, { accessToken, refreshToken, user }: AuthResult, status = 200) => {
  CookieUtil.setRefreshTokenCookie(res, refreshToken);
  return res.status(status).json({ message: { accessToken, user } });
};

export default class AuthCtrl {
  static async login(req: Request, res: Response) {
    const { email, password } = req.body ?? {};

    const schema = Joi.object({
      email: Joi.string().email().required(),
      password: Joi.string().max(128).required(),
    });

    const { error } = schema.validate({ email, password });
    if (error) return res.status(400).json({ message: error.message });

    try {
      return sendSession(res, await AuthService.login(email, password, sessionContext(req)));
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async google(req: Request, res: Response) {
    const { idToken } = req.body ?? {};

    const { error } = Joi.object({ idToken: Joi.string().required() }).validate({ idToken });
    if (error) return res.status(400).json({ message: error.message });

    try {
      return sendSession(res, await AuthService.signInWithGoogle(idToken, sessionContext(req)));
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async acceptInvite(req: Request, res: Response) {
    const { token, password, confirmPassword } = req.body ?? {};

    const schema = Joi.object({
      token: Joi.string().required(),
      password: passwordRule.required(),
      confirmPassword: confirmRule,
    });

    const { error } = schema.validate({ token, password, confirmPassword });
    if (error) return res.status(400).json({ message: error.message });

    try {
      return sendSession(res, await AuthService.acceptInvite(token, password, sessionContext(req)), 201);
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async refresh(req: Request, res: Response) {
    const refreshToken = CookieUtil.readRefreshTokenCookie(req.cookies);

    try {
      return sendSession(res, await AuthService.refresh(refreshToken, sessionContext(req)));
    } catch (error) {
      // 409 means a parallel request from this browser already rotated the
      // session and set a new cookie — clearing it here would sign them out.
      if (!(error instanceof ApiError && error.status === 409)) CookieUtil.clearRefreshTokenCookie(res);
      return ApiError.send(res, error);
    }
  }

  static async logout(req: Request, res: Response) {
    const refreshToken = CookieUtil.readRefreshTokenCookie(req.cookies);

    try {
      await AuthService.logout(refreshToken);
    } catch {
      // best-effort: the cookie is cleared regardless
    }
    CookieUtil.clearRefreshTokenCookie(res);

    return res.json({ message: "Successfully logged out." });
  }

  static async logoutAll(req: Request, res: Response) {
    try {
      await AuthService.revokeAll(req.user!.id);
      CookieUtil.clearRefreshTokenCookie(res);
      return res.json({ message: "Signed out on every device." });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async me(req: Request, res: Response) {
    try {
      return res.json({ message: await AuthService.me(req.user!.id) });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async changePassword(req: Request, res: Response) {
    const { currentPassword, password, confirmPassword } = req.body ?? {};

    const schema = Joi.object({
      // Optional only for Google-only accounts setting their first password;
      // the service requires it whenever a password already exists.
      currentPassword: Joi.string().max(128),
      password: passwordRule.required(),
      confirmPassword: confirmRule,
    });

    const { error } = schema.validate({ currentPassword, password, confirmPassword });
    if (error) return res.status(400).json({ message: error.message });

    try {
      return sendSession(
        res,
        await AuthService.changePassword(req.user!.id, currentPassword, password, sessionContext(req)),
      );
    } catch (error) {
      return ApiError.send(res, error);
    }
  }
}
