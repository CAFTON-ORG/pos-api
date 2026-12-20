import { expect } from "chai";
import request from "supertest";
import { describe, it, before, after, beforeEach } from "mocha";
import app from "../src/app";
import prisma from "../src/utils/prisma";
import PasswordUtil from "../src/utils/password.util";
import RedisUtil from "../src/utils/redis.util";
import JwtUtil from "../src/utils/jwt.util";
import { asMember, createBusiness, createMember, hasTestDatabase, resetDatabase } from "./db";
import { lastEmailTo, outbox } from "./mail";

// The pos-admin app's API (/api/platform): a platform admin signs in, sees
// every account and business, blocks and deletes accounts, and decides
// requests for a second business. Also the rule behind those requests:
// everyone may own one business without asking.
describe("Platform admin", function () {
  this.timeout(60_000);
  const originalUseConnection = RedisUtil.useConnection;
  let redis: Map<string, string>;

  const ADMIN_EMAIL = "platform.admin@example.com";
  const ADMIN_PASSWORD = "platform password 1";
  type Verb = "get" | "post" | "patch" | "delete";
  const call = (auth: string | null, verb: Verb, url: string, body?: object) => {
    const req = request(app)[verb](`/api${url}`);
    return (auth ? req.set("Authorization", auth) : req).send(body);
  };
  let admin: string;

  /** Someone who owns `count` businesses (ids `<id>-biz-<n>`), with a password. */
  async function owner(id: string, count = 1) {
    for (let n = 1; n <= count; n++) {
      const businessId = `${id}-biz-${n}`;
      await createBusiness(businessId, `${id} shop ${n}`);
      await createMember(businessId, { id, role: "OWNER" });
    }
    // Signing in checks the email strictly (no .local, as createMember gives).
    await prisma.user.update({ where: { id }, data: { email: `${id}@example.com` } });
    await prisma.userAuth.create({
      data: { userId: id, provider: "LOCAL", passwordHash: await PasswordUtil.hash("owner password 1") },
    });
    return asMember({ userId: id, businessId: `${id}-biz-1`, membershipId: `m-${id}-${id}-biz-1`, role: "OWNER", permissions: [] });
  }

  before(async function () {
    if (!hasTestDatabase()) return this.skip();
    await resetDatabase([{ id: "admin-1", role: "ADMIN" }]);
    await prisma.platformAdmin.deleteMany();
    await prisma.platformAdmin.create({
      data: { email: ADMIN_EMAIL, name: "Platform", passwordHash: await PasswordUtil.hash(ADMIN_PASSWORD) },
    });
  });

  beforeEach(async () => {
    redis = new Map();
    RedisUtil.useConnection = (() => ({
      get: async (key: string) => redis.get(key) ?? null,
      set: async (key: string, value: string) => {
        redis.set(key, value);
        return "OK";
      },
      del: async () => 1,
    })) as any;
    const res = await call(null, "post", "/platform/auth/login", { email: ADMIN_EMAIL, password: ADMIN_PASSWORD });
    expect(res.status, JSON.stringify(res.body)).to.equal(200);
    admin = `Bearer ${res.body.message.accessToken}`;
  });

  after(async function () {
    RedisUtil.useConnection = originalUseConnection;
    if (!hasTestDatabase()) return;
    await prisma.platformAdmin.deleteMany();
    await resetDatabase([{ id: "admin-1", role: "ADMIN" }]);
  });

  describe("signing in", () => {
    it("refuses a wrong password and an unknown email the same way", async () => {
      const wrong = await call(null, "post", "/platform/auth/login", { email: ADMIN_EMAIL, password: "nope nope" });
      const unknown = await call(null, "post", "/platform/auth/login", { email: "x@example.com", password: "nope" });
      expect(wrong.status).to.equal(401);
      expect(unknown.body).to.deep.equal(wrong.body);
    });

    it("keeps POS tokens and platform tokens apart", async () => {
      const pos = await owner("apart");
      expect((await call(pos, "get", "/platform/users")).status).to.equal(401);
      expect((await call(admin, "get", "/products")).status).to.equal(401);
      expect((await call(admin, "get", "/platform/me")).body.message.email).to.equal(ADMIN_EMAIL);
    });

    it("signs out: the token stops working", async () => {
      expect((await call(admin, "post", "/platform/auth/logout")).status).to.equal(200);
      expect((await call(admin, "get", "/platform/me")).status).to.equal(401);
    });

    it("refuses a token signed with the POS access secret", async () => {
      const forged = JwtUtil.signAccessToken({
        userId: "admin-1",
        businessId: null,
        membershipId: null,
        role: null,
      });
      expect((await call(`Bearer ${forged}`, "get", "/platform/stats")).status).to.equal(401);
    });
  });

  describe("users", () => {
    it("lists accounts with what they own, and finds them by email or name", async () => {
      await owner("lister", 2);
      const res = await call(admin, "get", "/platform/users?search=lister");
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(res.body.message.total).to.equal(1);
      expect(res.body.message.items[0]).to.include({ id: "lister", status: "ACTIVE", businessesOwned: 2 });
      expect(res.body.message.items[0]).not.to.have.property("auths");

      const detail = (await call(admin, "get", "/platform/users/lister")).body.message;
      expect(detail.memberships).to.have.length(2);
      expect(detail.providers).to.deep.equal(["LOCAL"]);
    });

    it("blocks an account: signed out now, can't sign in, until unblocked", async () => {
      const token = await owner("blocked");
      expect((await call(token, "get", "/products")).status).to.equal(200);

      const res = await call(admin, "post", "/platform/users/blocked/block");
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(res.body.message.status).to.equal("BLOCKED");
      expect((await call(token, "get", "/products")).status).to.equal(401);

      const login = await call(null, "post", "/auth/login", { email: "blocked@example.com", password: "owner password 1" });
      expect(login.status).to.equal(403);
      expect(login.body.message).to.match(/blocked/i);
      expect((await call(admin, "get", "/platform/users?status=BLOCKED")).body.message.items.map((u: any) => u.id)).to.include(
        "blocked",
      );

      await call(admin, "post", "/platform/users/blocked/unblock");
      const again = await call(null, "post", "/auth/login", { email: "blocked@example.com", password: "owner password 1" });
      expect(again.status, JSON.stringify(again.body)).to.equal(200);
    });

    it("deletes an account: scrubbed, hidden, out of every business, and the businesses it owned closed", async () => {
      await owner("leaver");
      const staffed = await createMember("leaver-biz-1", { id: "leaver-staff", role: "EMPLOYEE" });
      await createMember("biz-test", { id: "leaver", role: "EMPLOYEE" });
      const staffToken = asMember(staffed);

      const res = await call(admin, "delete", "/platform/users/leaver");
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(res.body.message.businessesDeleted).to.equal(1);

      const user = await prisma.user.findUniqueOrThrow({ where: { id: "leaver" }, include: { auths: true, memberships: true } });
      expect(user.deletedAt).to.be.instanceOf(Date);
      expect(user.email).to.not.equal("leaver@example.com");
      expect(user.auths).to.have.length(0);
      expect(user.memberships.every((m) => m.status === "REMOVED")).to.equal(true);
      const business = await prisma.business.findUniqueOrThrow({ where: { id: "leaver-biz-1" } });
      expect(business.status).to.equal("ARCHIVED");
      expect((await call(staffToken, "get", "/products")).status).to.equal(401);

      expect((await call(admin, "get", "/platform/users?search=leaver")).body.message.items.map((u: any) => u.id)).to.deep.equal([
        "leaver-staff",
      ]);
      expect((await call(admin, "get", "/platform/users/leaver")).status).to.equal(404);
      expect((await call(null, "post", "/auth/login", { email: "leaver@example.com", password: "owner password 1" })).status).to.equal(
        401,
      );
    });
  });

  describe("businesses", () => {
    it("lists every business with its owner and members, and filters by status", async () => {
      await owner("shopkeeper");
      await createMember("shopkeeper-biz-1", { id: "shop-staff", role: "EMPLOYEE" });
      const res = await call(admin, "get", "/platform/businesses?search=shopkeeper");
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      const [business] = res.body.message.items;
      expect(business).to.include({ id: "shopkeeper-biz-1", status: "ACTIVE", members: 2 });
      expect(business.owner).to.include({ id: "shopkeeper", email: "shopkeeper@example.com" });
      expect((await call(admin, "get", "/platform/businesses?status=ARCHIVED&search=shopkeeper")).body.message.total).to.equal(0);
    });
  });

  describe("a second business needs approval", () => {
    it("sends a second business for approval; approving makes it for the owner", async () => {
      const token = await owner("grower");
      outbox.length = 0;

      const res = await call(token, "post", "/businesses", { name: "Grower Two", vatRegistered: true });
      expect(res.status, JSON.stringify(res.body)).to.equal(202);
      expect(res.body.message.request).to.include({ name: "Grower Two", status: "PENDING" });
      expect(res.body.message).not.to.have.property("accessToken");
      expect(await prisma.membership.count({ where: { userId: "grower", role: "OWNER" } })).to.equal(1);

      // One waiting request at a time.
      expect((await call(token, "post", "/businesses", { name: "Grower Three" })).status).to.equal(409);
      const mine = (await call(token, "get", "/businesses/requests")).body.message;
      expect(mine.map((r: any) => r.name)).to.deep.equal(["Grower Two"]);

      const pending = (await call(admin, "get", "/platform/business-requests?status=PENDING&search=grower")).body.message;
      expect(pending.total).to.equal(1);
      const [req] = pending.items;
      expect(req.user).to.include({ id: "grower" });
      expect((await call(admin, "get", "/platform/stats")).body.message.requests.pending).to.be.at.least(1);

      const approved = await call(admin, "post", `/platform/business-requests/${req.id}/approve`);
      expect(approved.status, JSON.stringify(approved.body)).to.equal(200);
      const businessId = approved.body.message.businessId;
      const membership = await prisma.membership.findUniqueOrThrow({
        where: { userId_businessId: { userId: "grower", businessId } },
        include: { business: { include: { storeProfile: true } } },
      });
      expect(membership).to.include({ role: "OWNER", status: "ACTIVE" });
      expect(membership.business.name).to.equal("Grower Two");
      expect(membership.business.storeProfile?.vatRegistered).to.equal(true);
      expect(lastEmailTo("grower@example.com")?.subject).to.match(/approved/i);

      // Decided once only; the owner can now switch into it.
      expect((await call(admin, "post", `/platform/business-requests/${req.id}/approve`)).status).to.equal(409);
      expect((await call(token, "post", `/businesses/${businessId}/switch`)).status).to.equal(200);
    });

    it("rejects with a reason, which the owner sees and is emailed", async () => {
      const token = await owner("refused");
      await call(token, "post", "/businesses", { name: "Refused Two" });
      const [req] = (await call(admin, "get", "/platform/business-requests?search=refused")).body.message.items;

      const res = await call(admin, "post", `/platform/business-requests/${req.id}/reject`, { reason: "Duplicate" });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      const [mine] = (await call(token, "get", "/businesses/requests")).body.message;
      expect(mine).to.include({ status: "REJECTED", rejectionReason: "Duplicate" });
      expect(lastEmailTo("refused@example.com")?.html).to.include("Duplicate");
      expect(await prisma.membership.count({ where: { userId: "refused", role: "OWNER" } })).to.equal(1);

      // Free to ask again once decided.
      expect((await call(token, "post", "/businesses", { name: "Refused Three" })).status).to.equal(202);
    });

    it("lets the owner cancel a waiting request, and nobody else", async () => {
      const token = await owner("canceller");
      const other = await owner("other-canceller");
      const { id } = (await call(token, "post", "/businesses", { name: "Cancel Me" })).body.message.request;

      expect((await call(other, "delete", `/businesses/requests/${id}`)).status).to.equal(404);
      expect((await call(token, "delete", `/businesses/requests/${id}`)).status).to.equal(200);
      expect((await call(admin, "post", `/platform/business-requests/${id}/approve`)).status).to.equal(409);
    });

    it("won't approve for a blocked account", async () => {
      const token = await owner("blocked-grower");
      const { id } = (await call(token, "post", "/businesses", { name: "Blocked Two" })).body.message.request;
      await call(admin, "post", "/platform/users/blocked-grower/block");
      const res = await call(admin, "post", `/platform/business-requests/${id}/approve`);
      expect(res.status).to.equal(409);
      expect((await prisma.businessRequest.findUniqueOrThrow({ where: { id } })).status).to.equal("PENDING");
    });
  });
});
