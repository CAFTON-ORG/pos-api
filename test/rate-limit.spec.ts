import { expect } from "chai";
import express from "express";
import cookieParser from "cookie-parser";
import jwt from "jsonwebtoken";
import rateLimit from "express-rate-limit";
import request from "supertest";
import { describe, it } from "mocha";
import type { Request } from "express";
import { generalLimitKey } from "../src/middleware/rate-limit.middleware";
import JwtUtil from "../src/utils/jwt.util";
import { ACCESS_TOKEN_SECRET } from "../src/config";
import { TEST_TENANT } from "./db";

// Everything reaches the API through pos-web's proxy, so in production every
// request can share one IP. The general limit must still separate users.
describe("general rate limit key", () => {
  const fakeReq = (opts: { authorization?: string; refreshToken?: string; ip?: string }) =>
    ({
      headers: opts.authorization ? { authorization: opts.authorization } : {},
      cookies: opts.refreshToken ? { refreshToken: opts.refreshToken } : {},
      ip: opts.ip ?? "10.0.0.1",
    }) as unknown as Request;

  it("uses the user id from a valid access token", () => {
    const token = JwtUtil.signAccessToken({ ...TEST_TENANT,
      userId: "user-a",
      role: "EMPLOYEE",
    });
    expect(generalLimitKey(fakeReq({ authorization: `Bearer ${token}` }))).to.equal("user:user-a");
  });

  it("uses the user id from a valid refresh cookie when there's no access token", () => {
    const token = JwtUtil.signRefreshToken("user-b");
    expect(generalLimitKey(fakeReq({ refreshToken: token }))).to.equal("user:user-b");
  });

  it("falls back to the IP without a token", () => {
    expect(generalLimitKey(fakeReq({ ip: "203.0.113.7" }))).to.equal("ip:203.0.113.7");
  });

  it("doesn't trust a token signed with another secret", () => {
    const forged = jwt.sign({ userId: "someone-else", role: "ADMIN" }, "not-the-secret", { algorithm: "HS256" });
    expect(generalLimitKey(fakeReq({ authorization: `Bearer ${forged}`, ip: "203.0.113.7" }))).to.equal(
      "ip:203.0.113.7",
    );
  });

  it("doesn't trust an expired access token", () => {
    const expired = jwt.sign(
      {
        userId: "user-a",
        role: "EMPLOYEE",
        exp: Math.floor(Date.now() / 1000) - 60,
      },
      ACCESS_TOKEN_SECRET,
      { algorithm: "HS256" },
    );
    expect(generalLimitKey(fakeReq({ authorization: `Bearer ${expired}`, ip: "203.0.113.7" }))).to.equal(
      "ip:203.0.113.7",
    );
  });

  it("ignores a refresh token sent as the access token", () => {
    const refresh = JwtUtil.signRefreshToken("user-b");
    expect(generalLimitKey(fakeReq({ authorization: `Bearer ${refresh}`, ip: "203.0.113.7" }))).to.equal(
      "ip:203.0.113.7",
    );
  });

  it("gives each signed-in user their own allowance behind one shared IP", async () => {
    // The real limiter's options with a tiny max. supertest sends every
    // request from the same address, like pos-web's proxy does.
    const app = express();
    app.use(cookieParser());
    app.use(
      rateLimit({
        windowMs: 60_000,
        max: 2,
        standardHeaders: true,
        legacyHeaders: false,
        keyGenerator: generalLimitKey,
      }),
    );
    app.get("/ping", (_req, res) => res.json({ ok: true }));

    const alice = `Bearer ${JwtUtil.signAccessToken({ ...TEST_TENANT, userId: "alice", role: "EMPLOYEE" })}`;
    const bob = `Bearer ${JwtUtil.signAccessToken({ ...TEST_TENANT, userId: "bob", role: "EMPLOYEE" })}`;

    expect((await request(app).get("/ping").set("Authorization", alice)).status).to.equal(200);
    expect((await request(app).get("/ping").set("Authorization", alice)).status).to.equal(200);
    expect((await request(app).get("/ping").set("Authorization", alice)).status).to.equal(429);

    // Alice used up her allowance; Bob, from the same IP, hasn't.
    expect((await request(app).get("/ping").set("Authorization", bob)).status).to.equal(200);
    // Nor have requests before sign-in.
    expect((await request(app).get("/ping")).status).to.equal(200);
  });
});
