import * as dotenv from "dotenv";
dotenv.config();

export const PORT = Number(process.env.PORT || 3001);
export const isDev = process.env.NODE_ENV !== "production";
export const MAILER_TRANSPORT_HOST = process.env.MAILER_TRANSPORT_HOST as string;
export const MAILER_TRANSPORT_PORT = Number(process.env.MAILER_TRANSPORT_PORT || 465);
export const MAILER_TRANSPORT_SECURE = process.env.MAILER_TRANSPORT_SECURE === "true";
export const MAILER_EMAIL = process.env.MAILER_EMAIL as string;
export const MAILER_PASSWORD = process.env.MAILER_PASSWORD as string;
export const MAILER_FROM_NAME = process.env.MAILER_FROM_NAME || "Cafton POS";
export const ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET as string;
export const REFRESH_TOKEN_SECRET = process.env.REFRESH_TOKEN_SECRET as string;
export const ACCESS_TOKEN_EXPIRY = process.env.ACCESS_TOKEN_EXPIRY || "15m";
export const REFRESH_TOKEN_EXPIRY = process.env.REFRESH_TOKEN_EXPIRY || "7d";
export const GOOGLE_CLIENT_IDS = (process.env.GOOGLE_CLIENT_IDS || "")
  .split(",")
  .map((id) => id.trim())
  .filter(Boolean);
// Optional: restrict Google sign-in to one Google Workspace domain (the `hd` claim).
export const GOOGLE_ALLOWED_HD = process.env.GOOGLE_ALLOWED_HD || "";
export const CORS_ORIGIN = (process.env.CORS_ORIGIN || "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);
// Base URL of the POS web app, used to build invite links in emails.
export const WEB_APP_URL = (process.env.WEB_APP_URL || "http://localhost:3001").replace(/\/+$/, "");
export const REDIS_HOST = process.env.REDIS_HOST as string;
export const REDIS_PORT = Number(process.env.REDIS_PORT || 6379);
export const REDIS_PASSWORD = process.env.REDIS_PASSWORD as string;
export const SERVICE_ACCOUNT = process.env.SERVICE_ACCOUNT as string;
export const DATABASE_URL = process.env.DATABASE_URL as string;

// Nightly maintenance cron (expired session cleanup — see src/jobs).
// Disable in tests / one-off scripts with JOBS_ENABLED=false.
export const JOBS_ENABLED = process.env.JOBS_ENABLED !== "false";
export const JOBS_TIMEZONE = process.env.JOBS_TIMEZONE || "Asia/Manila";
