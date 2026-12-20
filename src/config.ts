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
// Only sent with a password. Render Key Value and Redis 6+ use the "default" user.
export const REDIS_USERNAME = process.env.REDIS_USERNAME || "default";
export const SERVICE_ACCOUNT = process.env.SERVICE_ACCOUNT as string;
export const DATABASE_URL = process.env.DATABASE_URL as string;

// Product images live in a Cloudflare R2 bucket (S3-compatible). The browser
// uploads straight to it with a presigned URL, so these keys never leave the
// API. Leave them unset and photo uploads are simply off.
export const R2_ACCOUNT_ID = process.env.R2_ACCOUNT_ID || "";
export const R2_ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID || "";
export const R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY || "";
export const R2_BUCKET = process.env.R2_BUCKET || "";
// Optional: another S3-compatible endpoint (e.g. a local MinIO) instead of R2.
export const R2_ENDPOINT = process.env.R2_ENDPOINT || (R2_ACCOUNT_ID && `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`);
// Public base URL of the bucket: its custom domain, or the r2.dev URL for
// local development. Products store only the object key; responses join the two.
export const R2_PUBLIC_BASE_URL = (process.env.R2_PUBLIC_BASE_URL || "").replace(/\/+$/, "");

// The store's setup (VAT-registered, stock below zero) isn't configured here:
// it's in the database, changed by admins in Settings (see SettingsService).

// The store's time zone: what "today" and "8 AM" mean in sales reports.
export const STORE_TIMEZONE = process.env.STORE_TIMEZONE || "Asia/Manila";
// Platform admins (the pos-admin app). Their tokens are signed with a key
// derived from ACCESS_TOKEN_SECRET (see jwt.util.ts), so a POS token is never
// accepted as theirs, nor the reverse. How long one stays signed in:
export const PLATFORM_ADMIN_TOKEN_EXPIRY = process.env.PLATFORM_ADMIN_TOKEN_EXPIRY || "12h";

/**
 * The version of the Terms of Service and Privacy Policy people agree to at
 * sign-up: the date of the pos-web pages' "Last updated". Recorded with each
 * agreement (User.termsVersion); change it when the pages change.
 */
export const TERMS_VERSION = process.env.TERMS_VERSION || "2026-12-20";

/**
 * Where messages from pos-web's contact form go, read on each message. Empty:
 * the form answers that it's unavailable.
 */
export const contactEmail = () => (process.env.CONTACT_EMAIL || "").trim();

// Nightly maintenance cron (expired session cleanup — see src/jobs).
// Disable in tests / one-off scripts with JOBS_ENABLED=false.
export const JOBS_ENABLED = process.env.JOBS_ENABLED !== "false";
export const JOBS_TIMEZONE = process.env.JOBS_TIMEZONE || "Asia/Manila";
