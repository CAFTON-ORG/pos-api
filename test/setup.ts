// Loaded by mocha before any spec (see the `test` script), so config.ts sees
// these when it is first imported. Real values in .env take precedence.
process.env.ACCESS_TOKEN_SECRET ||= "test-access-secret";
process.env.REFRESH_TOKEN_SECRET ||= "test-refresh-secret";
process.env.JOBS_ENABLED = "false";
// The store's setup (VAT, stock below zero) is in the database: a fresh test database has both off,
// and store-setup.spec.ts turns them on through the API. VAT math is in sale-pricing.spec.ts.

// Specs that need Postgres run only against TEST_DATABASE_URL (they wipe the
// catalog and users), never the dev database in DATABASE_URL. Without it they
// skip. Read here because .env isn't loaded until config.ts is imported.
import * as dotenv from "dotenv";
const testDatabaseUrl = process.env.TEST_DATABASE_URL || dotenv.config({ processEnv: {} }).parsed?.TEST_DATABASE_URL;
if (testDatabaseUrl) {
  process.env.TEST_DATABASE_URL = testDatabaseUrl;
  process.env.DATABASE_URL = testDatabaseUrl;
}

// Specs import jsonwebtoken directly, before anything in src gets the chance.
import "../src/utils/node-buffer-polyfill.util";
