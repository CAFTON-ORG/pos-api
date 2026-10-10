import { Response } from "express";
import { isDev, REFRESH_TOKEN_EXPIRY } from "../config";
import durationToMs from "./duration.util";

const REFRESH_TOKEN_COOKIE = "refreshToken";
// Only the auth endpoints ever need the refresh token, so the browser doesn't
// attach it to every other API call.
const REFRESH_TOKEN_COOKIE_PATH = "/api/auth";

export default class CookieUtil {
  static setRefreshTokenCookie(res: Response, token: string) {
    res.cookie(REFRESH_TOKEN_COOKIE, token, {
      httpOnly: true,
      secure: !isDev,
      sameSite: "lax",
      path: REFRESH_TOKEN_COOKIE_PATH,
      maxAge: durationToMs(REFRESH_TOKEN_EXPIRY),
    });
  }

  static clearRefreshTokenCookie(res: Response) {
    res.clearCookie(REFRESH_TOKEN_COOKIE, {
      httpOnly: true,
      secure: !isDev,
      sameSite: "lax",
      path: REFRESH_TOKEN_COOKIE_PATH,
    });
  }

  static readRefreshTokenCookie(cookies: Record<string, string | undefined> | undefined): string | undefined {
    return cookies?.[REFRESH_TOKEN_COOKIE];
  }
}
