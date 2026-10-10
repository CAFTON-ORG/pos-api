// Loaded by mocha before any spec (see the `test` script), so config.ts sees
// these when it is first imported. Real values in .env take precedence.
process.env.ACCESS_TOKEN_SECRET ||= "test-access-secret";
process.env.REFRESH_TOKEN_SECRET ||= "test-refresh-secret";
process.env.JOBS_ENABLED = "false";

// Specs import jsonwebtoken directly, before anything in src gets the chance.
import "../src/utils/node-buffer-polyfill.util";
