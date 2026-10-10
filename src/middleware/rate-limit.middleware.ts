import rateLimit from "express-rate-limit";

// Every register in a store usually shares one public IP, so the general
// limit has to cover a whole store's traffic, not one person's.
export const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 1000,
  standardHeaders: true,
  legacyHeaders: false,
});

// Strict limit where guessing is possible (passwords, OTPs). Keyed by IP +
// email so one employee mistyping doesn't lock out the rest of the store.
export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `${req.ip}:${String(req.body?.email ?? "").trim().toLowerCase()}`,
  message: { message: "Too many attempts. Try again in a few minutes." },
});
