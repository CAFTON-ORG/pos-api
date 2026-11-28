import { expect } from "chai";
import request from "supertest";
import jwt from "jsonwebtoken";
import { describe, it, beforeEach, afterEach } from "mocha";
import app from "../src/app";
import RedisUtil from "../src/utils/redis.util";
import JwtUtil from "../src/utils/jwt.util";
import durationToMs from "../src/utils/duration.util";
import { ACCESS_TOKEN_SECRET } from "../src/config";
import { TEST_TENANT } from "./db";

// These cover the auth guards and request validation, which run before any
// database work, so they need no Postgres. Redis is replaced with an
// in-memory stand-in for the revocation check.
describe("Auth", () => {
  const originalUseConnection = RedisUtil.useConnection;
  let redisStore: Record<string, string>;

  beforeEach(() => {
    redisStore = {};
    RedisUtil.useConnection = (() => ({ get: async (key: string) => redisStore[key] ?? null })) as any;
  });

  afterEach(() => {
    RedisUtil.useConnection = originalUseConnection;
  });

  const bearer = (role: "ADMIN" | "EMPLOYEE", userId = "user-1") =>
    `Bearer ${JwtUtil.signAccessToken({ ...TEST_TENANT, userId, role })}`;

  describe("validSession", () => {
    it("rejects a request with no token", async () => {
      const res = await request(app).get("/api/auth/me");
      expect(res.status).to.equal(401);
    });

    it("rejects a token signed with another secret", async () => {
      const forged = jwt.sign({ userId: "user-1", role: "ADMIN", issuedAtMs: Date.now() }, "not-the-secret");
      const res = await request(app).get("/api/auth/me").set("Authorization", `Bearer ${forged}`);
      expect(res.status).to.equal(401);
    });

    it("rejects an unsigned (alg: none) token", async () => {
      const unsigned = jwt.sign({ userId: "user-1", role: "ADMIN", issuedAtMs: Date.now() }, "", {
        algorithm: "none",
      } as any);
      const res = await request(app).get("/api/auth/me").set("Authorization", `Bearer ${unsigned}`);
      expect(res.status).to.equal(401);
    });

    it("rejects an expired token", async () => {
      const expired = jwt.sign({ userId: "user-1", role: "ADMIN", issuedAtMs: Date.now() }, ACCESS_TOKEN_SECRET, {
        expiresIn: -10,
      });
      const res = await request(app).get("/api/auth/me").set("Authorization", `Bearer ${expired}`);
      expect(res.status).to.equal(401);
    });

    it("rejects a token issued before the user's sessions were revoked", async () => {
      const token = bearer("ADMIN");
      redisStore["auth:revoked-before:user-1"] = String(Date.now() + 1000);
      const res = await request(app).get("/api/admin/employees?role=NOPE").set("Authorization", token);
      expect(res.status).to.equal(401);
    });

    it("accepts a token issued after the revocation", async () => {
      redisStore["auth:revoked-before:user-1"] = String(Date.now() - 1000);
      // An invalid filter fails validation (400) only after the guards pass.
      const res = await request(app).get("/api/admin/employees?role=NOPE").set("Authorization", bearer("ADMIN"));
      expect(res.status).to.equal(400);
    });
  });

  describe("requireRole", () => {
    it("blocks employees from admin routes", async () => {
      const token = bearer("EMPLOYEE");
      const checks = [
        request(app).get("/api/admin/employees").set("Authorization", token),
        request(app).post("/api/admin/employees").set("Authorization", token).send({}),
        request(app).post("/api/admin/employees/x/disable").set("Authorization", token),
        request(app).delete("/api/admin/employees/x/sessions").set("Authorization", token),
      ];
      for (const res of await Promise.all(checks)) expect(res.status).to.equal(403);
    });

    it("lets admins through", async () => {
      const res = await request(app).post("/api/admin/employees").set("Authorization", bearer("ADMIN")).send({});
      expect(res.status).to.equal(400);
    });

    it("rejects inviting someone with an unknown role", async () => {
      const res = await request(app)
        .post("/api/admin/employees")
        .set("Authorization", bearer("ADMIN"))
        .send({ email: "cashier@cafton.com", name: "Cashier", role: "OWNER" });
      expect(res.status).to.equal(400);
    });

    it("rejects an unknown employee sort or direction", async () => {
      const admin = bearer("ADMIN");
      expect((await request(app).get("/api/admin/employees?sort=salary").set("Authorization", admin)).status).to.equal(
        400,
      );
      expect((await request(app).get("/api/admin/employees?dir=up").set("Authorization", admin)).status).to.equal(400);
    });

    it("validates the role filter on the status counts", async () => {
      const res = await request(app).get("/api/admin/employees/counts?role=NOPE").set("Authorization", bearer("ADMIN"));
      expect(res.status).to.equal(400);
    });

    it("keeps the counts and single-employee reads admin-only", async () => {
      const token = bearer("EMPLOYEE");
      const checks = [
        request(app).get("/api/admin/employees/counts").set("Authorization", token),
        request(app).get("/api/admin/employees/x").set("Authorization", token),
      ];
      for (const res of await Promise.all(checks)) expect(res.status).to.equal(403);
    });

    it("rejects inviting someone with an unknown or repeated permission", async () => {
      const send = (permissions: unknown) =>
        request(app)
          .post("/api/admin/employees")
          .set("Authorization", bearer("ADMIN"))
          .send({ email: "cashier@cafton.com", name: "Cashier", role: "EMPLOYEE", permissions });
      expect((await send(["INVENTORY_DELETE"])).status).to.equal(400);
      expect((await send(["COST_VIEW", "COST_VIEW"])).status).to.equal(400);
    });

    it("requires a name or role when editing an employee", async () => {
      const res = await request(app).patch("/api/admin/employees/x").set("Authorization", bearer("ADMIN")).send({});
      expect(res.status).to.equal(400);
    });
  });

  describe("public auth routes", () => {
    it("validates login input", async () => {
      const res = await request(app).post("/api/auth/login").send({ email: "not-an-email" });
      expect(res.status).to.equal(400);
    });

    it("requires an idToken for Google sign-in", async () => {
      const res = await request(app).post("/api/auth/google").send({});
      expect(res.status).to.equal(400);
    });

    it("requires matching passwords to accept an invite", async () => {
      const res = await request(app)
        .post("/api/auth/invite/accept")
        .send({ token: "abc", password: "longenough1", confirmPassword: "different1" });
      expect(res.status).to.equal(400);
      expect(res.body.message).to.equal("Password and confirm password must match.");
    });

    it("refuses a refresh without a cookie and clears it", async () => {
      const res = await request(app).post("/api/auth/refresh");
      expect(res.status).to.equal(401);
      expect(String(res.headers["set-cookie"])).to.match(/refreshToken=;.*Path=\/api\/auth/);
    });

    it("always clears the cookie on logout", async () => {
      const res = await request(app).post("/api/auth/logout");
      expect(res.status).to.equal(200);
      expect(String(res.headers["set-cookie"])).to.include("refreshToken=;");
    });
  });

  describe("tokens", () => {
    it("puts the user id, role and a millisecond issue time in the access token", () => {
      const before = Date.now();
      const payload = JwtUtil.verifyAccessToken(JwtUtil.signAccessToken({ ...TEST_TENANT, userId: "u", role: "EMPLOYEE" }));
      expect(payload.userId).to.equal("u");
      expect(payload.role).to.equal("EMPLOYEE");
      expect(payload.issuedAtMs).to.be.within(before, Date.now());
    });

    it("gives every refresh token a unique id", () => {
      expect(JwtUtil.signRefreshToken("u")).to.not.equal(JwtUtil.signRefreshToken("u"));
    });

    it("parses durations", () => {
      expect(durationToMs("15m")).to.equal(15 * 60 * 1000);
      expect(durationToMs("7d")).to.equal(7 * 24 * 60 * 60 * 1000);
      expect(() => durationToMs("7 days")).to.throw();
    });
  });
});
