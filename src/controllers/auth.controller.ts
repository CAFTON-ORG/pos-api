import { Request, Response } from "express";
import Joi from "joi";
import AuthService, { AuthResult, SessionContext } from "../services/auth.service";
import CookieUtil from "../utils/cookie.util";
import ApiError from "../utils/api-error.util";

const passwordRule = Joi.string().min(8).max(128);
const confirmRule = Joi.any().valid(Joi.ref("password")).required().messages({
  "any.only": "Password and confirm password must match.",
});

/** The sign-up and invite checkbox: "I agree to the Terms of Service and Privacy Policy." */
const acceptTermsRule = Joi.boolean().valid(true).required().messages({
  "any.only": "Agree to the Terms of Service and Privacy Policy to continue.",
  "any.required": "Agree to the Terms of Service and Privacy Policy to continue.",
});

export const sessionContext = (req: Request): SessionContext => ({ userAgent: req.get("user-agent"), ip: req.ip });

// The refresh token only ever travels in the httpOnly cookie; the body carries
// the access token and who signed in.
export const sendSession = (res: Response, { accessToken, refreshToken, user }: AuthResult, status = 200) => {
  CookieUtil.setRefreshTokenCookie(res, refreshToken);
  return res.status(status).json({ message: { accessToken, user } });
};

/**
 * Replaces this browser's session with a new one (switching business, or
 * after leaving or deleting one): the old refresh session ends, the new
 * cookie and tokens go back.
 */
export async function replaceSession(req: Request, res: Response, next: () => Promise<AuthResult>, status = 200) {
  const old = CookieUtil.readRefreshTokenCookie(req.cookies);
  const result = await next();
  await AuthService.logout(old).catch(() => undefined);
  return sendSession(res, result, status);
}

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
    const { idToken, acceptTerms } = req.body ?? {};

    // acceptTerms: sent from the sign-up page, where the Terms checkbox is ticked; needed to make a new account.
    const { error } = Joi.object({ idToken: Joi.string().required(), acceptTerms: Joi.boolean() }).validate({
      idToken,
      acceptTerms,
    });
    if (error) return res.status(400).json({ message: error.message });

    try {
      return sendSession(res, await AuthService.signInWithGoogle(idToken, sessionContext(req), acceptTerms === true));
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  static async acceptInvite(req: Request, res: Response) {
    const { token, password, confirmPassword, acceptTerms } = req.body ?? {};

    const schema = Joi.object({
      token: Joi.string().required(),
      password: passwordRule.required(),
      confirmPassword: confirmRule,
      acceptTerms: acceptTermsRule,
    });

    const { error } = schema.validate({ token, password, confirmPassword, acceptTerms });
    if (error) return res.status(400).json({ message: error.message });

    try {
      return sendSession(res, await AuthService.acceptInvite(token, password, sessionContext(req)), 201);
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  /** Sign-up step 1: emails a code (or, for an existing account, a sign-in reminder). Same reply either way. */
  static async startSignUp(req: Request, res: Response) {
    const { email } = req.body ?? {};
    const { error } = Joi.object({ email: Joi.string().email().max(254).required() }).validate({ email });
    if (error) return res.status(400).json({ message: error.message });

    try {
      await AuthService.startSignUp(email);
      return res.json({ message: "Check your email for a 6-digit code." });
    } catch (error) {
      return ApiError.send(res, error);
    }
  }

  /** Sign-up step 2: the code, the name and the password make the account and sign them in. */
  static async finishSignUp(req: Request, res: Response) {
    const { email, code, name, password, confirmPassword, acceptTerms } = req.body ?? {};
    const schema = Joi.object({
      email: Joi.string().email().max(254).required(),
      code: Joi.string()
        .pattern(/^\d{6}$/)
        .required()
        .messages({ "string.pattern.base": "Enter the 6-digit code from the email." }),
      name: Joi.string().trim().min(1).max(100).required(),
      password: passwordRule.required(),
      confirmPassword: confirmRule,
      acceptTerms: acceptTermsRule,
    });
    const { error } = schema.validate({ email, code, name, password, confirmPassword, acceptTerms });
    if (error) return res.status(400).json({ message: error.message });

    try {
      return sendSession(res, await AuthService.finishSignUp({ email, code, name, password }, sessionContext(req)), 201);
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
      return res.json({ message: await AuthService.me(req.user!.id, req.user!.businessId) });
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
        await AuthService.changePassword(req.user!.id, req.user!.businessId, currentPassword, password, sessionContext(req)),
      );
    } catch (error) {
      return ApiError.send(res, error);
    }
  }
}
