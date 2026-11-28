import { expect } from "chai";
import express from "express";
import request from "supertest";
import jwt from "jsonwebtoken";
import { describe, it, beforeEach, afterEach } from "mocha";
import app from "../src/app";
import RedisUtil from "../src/utils/redis.util";
import JwtUtil from "../src/utils/jwt.util";
import PermissionUtil, { ALL_PERMISSIONS } from "../src/utils/permission.util";
import validSession from "../src/middleware/valid-session.middleware";
import requirePermission from "../src/middleware/require-permission.middleware";
import { ACCESS_TOKEN_SECRET } from "../src/config";
import type { Permission, Role } from "../src/generated/prisma/client";
import TenantContext from "../src/utils/tenant-context";
import { TEST_TENANT } from "./db";

// No route uses requirePermission yet, so these mount it on a small app of
// their own. Like auth.spec.ts, nothing here touches Postgres.
describe("Permissions", () => {
  const originalUseConnection = RedisUtil.useConnection;

  beforeEach(() => {
    RedisUtil.useConnection = (() => ({ get: async () => null })) as any;
  });

  afterEach(() => {
    RedisUtil.useConnection = originalUseConnection;
  });

  const bearer = (role: Role, permissions: Permission[] = []) =>
    `Bearer ${JwtUtil.signAccessToken({ ...TEST_TENANT, userId: "user-1", role, permissions })}`;

  const guarded = express();
  guarded.use(TenantContext.middleware);
  guarded.get("/restock", validSession, requirePermission("INVENTORY_RESTOCK"), (_, res) => res.json({ ok: true }));
  guarded.get("/restock-costed", validSession, requirePermission("INVENTORY_RESTOCK", "COST_VIEW"), (_, res) =>
    res.json({ ok: true }),
  );

  describe("requirePermission", () => {
    it("lets admins through without any grants", async () => {
      const res = await request(guarded).get("/restock-costed").set("Authorization", bearer("ADMIN"));
      expect(res.status).to.equal(200);
    });

    it("lets an employee through with the permission", async () => {
      const res = await request(guarded).get("/restock").set("Authorization", bearer("EMPLOYEE", ["INVENTORY_RESTOCK"]));
      expect(res.status).to.equal(200);
    });

    it("blocks an employee without it", async () => {
      const res = await request(guarded).get("/restock").set("Authorization", bearer("EMPLOYEE", ["INVENTORY_VIEW"]));
      expect(res.status).to.equal(403);
    });

    it("requires every listed permission", async () => {
      const res = await request(guarded)
        .get("/restock-costed")
        .set("Authorization", bearer("EMPLOYEE", ["INVENTORY_RESTOCK"]));
      expect(res.status).to.equal(403);
    });

    it("treats a token from before permissions existed as having none", async () => {
      const old = jwt.sign({ ...TEST_TENANT, userId: "user-1", role: "EMPLOYEE", issuedAtMs: Date.now() }, ACCESS_TOKEN_SECRET);
      const res = await request(guarded).get("/restock").set("Authorization", `Bearer ${old}`);
      expect(res.status).to.equal(403);
    });

    it("still needs a valid session", async () => {
      const res = await request(guarded).get("/restock");
      expect(res.status).to.equal(401);
    });
  });

  describe("granting", () => {
    it("rejects an unknown permission", async () => {
      const res = await request(app)
        .patch("/api/admin/employees/x")
        .set("Authorization", bearer("ADMIN"))
        .send({ permissions: ["INVENTORY_DELETE"] });
      expect(res.status).to.equal(400);
    });

    it("rejects a permission listed twice", async () => {
      const res = await request(app)
        .patch("/api/admin/employees/x")
        .set("Authorization", bearer("ADMIN"))
        .send({ permissions: ["COST_VIEW", "COST_VIEW"] });
      expect(res.status).to.equal(400);
    });

    it("is admin-only", async () => {
      const res = await request(app)
        .patch("/api/admin/employees/x")
        .set("Authorization", bearer("EMPLOYEE", ALL_PERMISSIONS))
        .send({ permissions: [] });
      expect(res.status).to.equal(403);
    });

    it("refuses a grant without the grants it needs", async () => {
      const cases: [Permission[], string][] = [
        [["PURCHASING_MANAGE"], "PURCHASING_MANAGE needs PURCHASING_VIEW."],
        [["SUPPLIER_PAYMENTS", "PURCHASING_VIEW"], "SUPPLIER_PAYMENTS needs COST_VIEW."],
        [["INVENTORY_TRANSFER"], "INVENTORY_TRANSFER needs INVENTORY_VIEW."],
      ];
      for (const [permissions, message] of cases) {
        const res = await request(app)
          .patch("/api/admin/employees/x")
          .set("Authorization", bearer("ADMIN"))
          .send({ permissions });
        expect(res.status, permissions.join()).to.equal(400);
        expect(res.body.message).to.equal(message);
      }
    });

    it("checks requirements on invite too, for employees only", async () => {
      const res = await request(app)
        .post("/api/admin/employees")
        .set("Authorization", bearer("ADMIN"))
        .send({ email: "new@example.com", name: "New", role: "EMPLOYEE", permissions: ["SUPPLIER_PAYMENTS"] });
      expect(res.status).to.equal(400);
      expect(res.body.message).to.equal("SUPPLIER_PAYMENTS needs PURCHASING_VIEW and COST_VIEW.");
    });
  });

  describe("PermissionUtil", () => {
    it("gives admins every permission, whatever is stored", () => {
      expect(PermissionUtil.effective("ADMIN", [])).to.have.members(ALL_PERMISSIONS);
      expect(PermissionUtil.effective("EMPLOYEE", ["COST_VIEW"])).to.deep.equal(["COST_VIEW"]);
    });

    it("compares grants ignoring order", () => {
      expect(PermissionUtil.sameSet(["COST_VIEW", "INVENTORY_VIEW"], ["INVENTORY_VIEW", "COST_VIEW"])).to.equal(true);
      expect(PermissionUtil.sameSet(["COST_VIEW"], ["COST_VIEW", "INVENTORY_VIEW"])).to.equal(false);
    });

    it("knows which grants need others", () => {
      expect(PermissionUtil.missingRequirement([])).to.equal(null);
      expect(PermissionUtil.missingRequirement(["INVENTORY_RESTOCK", "INVENTORY_VIEW"])).to.equal(null);
      expect(
        PermissionUtil.missingRequirement(["SUPPLIER_PAYMENTS", "PURCHASING_VIEW", "COST_VIEW", "PURCHASING_MANAGE"]),
      ).to.equal(null);
      expect(PermissionUtil.missingRequirement(["INVENTORY_ADJUST"])).to.equal("INVENTORY_ADJUST needs INVENTORY_VIEW.");
    });

    it("puts the granted permissions in the access token", () => {
      const token = JwtUtil.signAccessToken({ ...TEST_TENANT, userId: "u", role: "EMPLOYEE", permissions: ["INVENTORY_VIEW"] });
      expect(JwtUtil.verifyAccessToken(token).permissions).to.deep.equal(["INVENTORY_VIEW"]);
    });
  });
});
