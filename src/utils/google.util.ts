import { OAuth2Client } from "google-auth-library";
import { GOOGLE_CLIENT_IDS } from "../config";

const client = new OAuth2Client();

export type GoogleProfile = {
  googleId: string;
  email: string;
  emailVerified: boolean;
  name: string | null;
  // Google Workspace domain; null for personal Gmail accounts.
  hostedDomain: string | null;
};

export default class GoogleUtil {
  static async verifyIdToken(idToken: string): Promise<GoogleProfile> {
    if (GOOGLE_CLIENT_IDS.length === 0) throw new Error("GOOGLE_CLIENT_IDS is not configured.");

    const ticket = await client.verifyIdToken({ idToken, audience: GOOGLE_CLIENT_IDS });
    const payload = ticket.getPayload();

    if (!payload || !payload.sub || !payload.email) {
      throw new Error("Invalid Google token.");
    }

    return {
      googleId: payload.sub,
      email: payload.email.trim().toLowerCase(),
      emailVerified: payload.email_verified === true,
      name: payload.name || null,
      hostedDomain: payload.hd || null,
    };
  }
}
