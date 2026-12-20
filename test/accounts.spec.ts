import { expect } from "chai";
import request from "supertest";
import { describe, it, before, after, beforeEach } from "mocha";
import app from "../src/app";
import prisma from "../src/utils/prisma";
import RedisUtil from "../src/utils/redis.util";
import RedisKeys from "../src/utils/redis-keys.util";
import TenantContext from "../src/utils/tenant-context";
import CounterRepo from "../src/repositories/counter.repository";
import BusinessService from "../src/services/business.service";
import { TERMS_VERSION } from "../src/config";
import { asMember, createMember, hasTestDatabase, resetDatabase, TEST_BUSINESS_ID, type TestMember } from "./db";
import { lastEmailTo, outbox } from "./mail";

// Accounts and businesses as a SaaS (pos-api#57, #58, #59): signing up,
// making and switching businesses, handing one over, leaving and deleting
// it, and memberships — one person, different access in each business.
describe("Accounts and businesses", function () {
  this.timeout(60_000);
  const originalUseConnection = RedisUtil.useConnection;
  let redis: Map<string, string>;

  const PASSWORD = "correct horse 1";
  type Verb = "get" | "post" | "patch" | "delete";
  const call = (auth: string | null, verb: Verb, url: string, body?: object) => {
    const req = request(app)[verb](`/api${url}`);
    return (auth ? req.set("Authorization", auth) : req).send(body);
  };
  /** The Authorization header of the session a sign-in / switch / create answered with. */
  const sessionOf = (res: request.Response) => {
    expect(res.status, JSON.stringify(res.body)).to.be.oneOf([200, 201]);
    return `Bearer ${res.body.message.accessToken}`;
  };

  async function signUp(email: string, name = "New Owner") {
    expect((await call(null, "post", "/auth/sign-up", { email })).status).to.equal(200);
    const code = redis.get(RedisKeys.signUpOtp(email))!;
    const res = await call(null, "post", "/auth/sign-up/verify", {
      email,
      code,
      name,
      password: PASSWORD,
      confirmPassword: PASSWORD,
      acceptTerms: true,
    });
    expect(res.status, JSON.stringify(res.body)).to.equal(201);
    return res;
  }

  async function newBusiness(auth: string, name: string) {
    const res = await call(auth, "post", "/businesses", { name });
    expect(res.status, JSON.stringify(res.body)).to.equal(201);
    return { auth: sessionOf(res), business: res.body.message.user.business as { id: string; name: string } };
  }

  before(async function () {
    if (!hasTestDatabase()) return this.skip();
    await resetDatabase([
      { id: "admin-1", role: "ADMIN" },
      { id: "emp-1", role: "EMPLOYEE" },
    ]);
  });

  beforeEach(() => {
    redis = new Map();
    RedisUtil.useConnection = (() => ({
      get: async (key: string) => redis.get(key) ?? null,
      set: async (key: string, value: string) => {
        redis.set(key, value);
        return "OK";
      },
      del: async (keys: string | string[]) => {
        for (const key of [keys].flat()) redis.delete(key);
        return 1;
      },
      incr: async (key: string) => {
        const next = Number(redis.get(key) ?? 0) + 1;
        redis.set(key, String(next));
        return next;
      },
      expire: async () => true,
    })) as any;
  });

  after(async function () {
    RedisUtil.useConnection = originalUseConnection;
    if (hasTestDatabase()) await resetDatabase([{ id: "admin-1", role: "ADMIN" }]);
  });

  describe("signing up (#57)", () => {
    it("emails a code, and makes a verified account with no business yet", async () => {
      const res = await signUp("ana.signup@example.com", "Ana");
      expect(lastEmailTo("ana.signup@example.com")?.html).to.match(/\d{6}/);
      expect(res.body.message.user).to.include({ email: "ana.signup@example.com", name: "Ana", membershipRole: null });
      expect(res.body.message.user.business).to.equal(null);
      const user = await prisma.user.findUniqueOrThrow({ where: { email: "ana.signup@example.com" } });
      expect(user.emailVerifiedAt).to.be.instanceOf(Date);

      // Without a business, only the account and business routes answer.
      const auth = sessionOf(res);
      const products = await call(auth, "get", "/products");
      expect(products.status).to.equal(409);
      expect(products.body.code).to.equal("NO_ACTIVE_BUSINESS");
      expect((await call(auth, "get", "/auth/me")).body.message.business).to.equal(null);
      expect((await call(auth, "get", "/businesses")).body.message).to.deep.equal([]);
    });

    it("answers an existing account the same way, but emails it a reminder instead of a code", async () => {
      await signUp("taken.signup@example.com");
      outbox.length = 0;
      const again = await call(null, "post", "/auth/sign-up", { email: "taken.signup@example.com" });
      const fresh = await call(null, "post", "/auth/sign-up", { email: "free.signup@example.com" });
      expect(again.status).to.equal(fresh.status);
      expect(again.body).to.deep.equal(fresh.body);
      expect(redis.has(RedisKeys.signUpOtp("taken.signup@example.com"))).to.equal(false);
      expect(lastEmailTo("taken.signup@example.com")?.subject).to.match(/already have/i);

      // Even with a code, an existing account isn't signed up over.
      redis.set(RedisKeys.signUpOtp("taken.signup@example.com"), "123456");
      const res = await call(null, "post", "/auth/sign-up/verify", {
        email: "taken.signup@example.com",
        code: "123456",
        name: "Someone else",
        password: "another password",
        confirmPassword: "another password",
        acceptTerms: true,
      });
      expect(res.status).to.equal(409);
    });

    it("needs the Terms checkbox, and records which version was agreed to", async () => {
      await call(null, "post", "/auth/sign-up", { email: "terms.signup@example.com" });
      const code = redis.get(RedisKeys.signUpOtp("terms.signup@example.com"))!;
      const details = { email: "terms.signup@example.com", code, name: "Terms", password: PASSWORD, confirmPassword: PASSWORD };

      for (const acceptTerms of [undefined, false]) {
        const refused = await call(null, "post", "/auth/sign-up/verify", { ...details, acceptTerms });
        expect(refused.status).to.equal(400);
        expect(refused.body.message).to.match(/Terms of Service and Privacy Policy/);
      }
      expect(await prisma.user.findUnique({ where: { email: "terms.signup@example.com" } })).to.equal(null);

      const res = await call(null, "post", "/auth/sign-up/verify", { ...details, acceptTerms: true });
      expect(res.status, JSON.stringify(res.body)).to.equal(201);
      const user = await prisma.user.findUniqueOrThrow({ where: { email: "terms.signup@example.com" } });
      expect(user.termsAcceptedAt).to.be.instanceOf(Date);
      expect(user.termsVersion).to.equal(TERMS_VERSION);
    });

    it("refuses a wrong code, and stops guessing after five tries", async () => {
      await call(null, "post", "/auth/sign-up", { email: "guess.signup@example.com" });
      const attempt = () =>
        call(null, "post", "/auth/sign-up/verify", {
          email: "guess.signup@example.com",
          code: "000000",
          name: "Guess",
          password: PASSWORD,
          confirmPassword: PASSWORD,
          acceptTerms: true,
        });
      for (let i = 0; i < 5; i++) expect((await attempt()).status).to.equal(400);
      expect((await attempt()).status).to.equal(429);
      expect(await prisma.user.findUnique({ where: { email: "guess.signup@example.com" } })).to.equal(null);
    });
  });

  describe("businesses (#58)", () => {
    it("creates a business ready to sell, and switches the session into it", async () => {
      const owner = sessionOf(await signUp("maker.biz@example.com", "Maker"));
      const { auth, business } = await newBusiness(owner, "Maker's Café");

      const me = (await call(auth, "get", "/auth/me")).body.message;
      expect(me.business.id).to.equal(business.id);
      expect(me.membershipRole).to.equal("OWNER");
      const [locations, units, settings] = await Promise.all([
        call(auth, "get", "/locations"),
        call(auth, "get", "/units"),
        call(auth, "get", "/settings"),
      ]);
      expect(JSON.stringify(locations.body)).to.include("Main store");
      expect(JSON.stringify(units.body)).to.include('"pc"');
      expect(JSON.stringify(settings.body)).to.include("Maker's Café");
      expect(await TenantContext.run(business.id, () => CounterRepo.next(prisma, "RECEIPT"))).to.equal(1);
    });

    it("lists, and switches between, the person's businesses only", async () => {
      const owner = sessionOf(await signUp("two.biz@example.com"));
      const first = await newBusiness(owner, "First Shop");
      // A second business needs a platform admin's approval (platform-admin.spec.ts): made as approving would.
      const userId = (await call(first.auth, "get", "/auth/me")).body.message.id;
      const made = await BusinessService.createBusiness(userId, { name: "Second Shop" });
      const second = {
        auth: sessionOf(await call(first.auth, "post", `/businesses/${made.id}/switch`)),
        business: made,
      };

      const mine = (await call(second.auth, "get", "/businesses")).body.message;
      expect(mine.map((b: any) => b.name).sort()).to.deep.equal(["First Shop", "Second Shop"]);

      const back = sessionOf(await call(second.auth, "post", `/businesses/${first.business.id}/switch`));
      expect((await call(back, "get", "/auth/me")).body.message.business.id).to.equal(first.business.id);
      expect((await call(back, "post", `/businesses/${TEST_BUSINESS_ID}/switch`)).status).to.equal(404);
    });

    it("lets admins rename the business, not employees", async () => {
      const admin = asMember({
        userId: "admin-1",
        businessId: TEST_BUSINESS_ID,
        membershipId: "m-admin-1-biz-test",
        role: "OWNER",
        permissions: [],
      });
      const employee = asMember({
        userId: "emp-1",
        businessId: TEST_BUSINESS_ID,
        membershipId: "m-emp-1-biz-test",
        role: "EMPLOYEE",
        permissions: [],
      });
      expect((await call(employee, "patch", "/businesses/current", { name: "Mine" })).status).to.equal(403);
      const res = await call(admin, "patch", "/businesses/current", {
        name: "Test Store Renamed",
        timezone: "Asia/Manila",
      });
      expect(res.status).to.equal(200);
      expect(res.body.message.name).to.equal("Test Store Renamed");
      expect((await call(admin, "patch", "/businesses/current", { timezone: "Mars/Olympus" })).status).to.equal(400);
    });

    it("hands the business to an active admin; the old owner stays on as an admin", async () => {
      const owner = sessionOf(await signUp("giver.biz@example.com"));
      const { auth, business } = await newBusiness(owner, "Handover Shop");
      const taker = await createMember(business.id, { id: "taker", role: "ADMIN" });
      const cashier = await createMember(business.id, { id: "cashier-h", role: "EMPLOYEE" });
      const takersOldToken = asMember(taker);

      const toCashier = await call(auth, "post", "/businesses/current/transfer-ownership", {
        membershipId: cashier.membershipId,
      });
      expect(toCashier.status).to.equal(400);
      expect(
        (
          await call(asMember(taker), "post", "/businesses/current/transfer-ownership", {
            membershipId: taker.membershipId,
          })
        ).status,
      ).to.equal(403);

      const res = await call(auth, "post", "/businesses/current/transfer-ownership", {
        membershipId: taker.membershipId,
      });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(res.body.message.user.membershipRole).to.equal("ADMIN");
      const roles = await prisma.membership.findMany({
        where: { businessId: business.id },
        select: { userId: true, role: true },
      });
      expect(roles.find((r) => r.userId === "taker")!.role).to.equal("OWNER");
      expect(roles.filter((r) => r.role === "OWNER")).to.have.length(1);
      // The new owner's old token said ADMIN: it has to be refreshed.
      expect((await call(takersOldToken, "get", "/products")).status).to.equal(401);
    });

    it("lets members leave but not the owner", async () => {
      const owner = sessionOf(await signUp("stayer.biz@example.com"));
      const { auth, business } = await newBusiness(owner, "Leaving Shop");
      const leaver = await createMember(business.id, { id: "leaver", role: "EMPLOYEE" });
      const leaversToken = asMember(leaver);

      expect((await call(auth, "post", "/businesses/current/leave")).status).to.equal(400);
      const res = await call(leaversToken, "post", "/businesses/current/leave");
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(res.body.message.user.business).to.equal(null);
      const membership = await prisma.membership.findUniqueOrThrow({ where: { id: leaver.membershipId } });
      expect(membership.status).to.equal("REMOVED");
      expect((await call(leaversToken, "get", "/products")).status).to.equal(401);
    });

    it("deletes a business after its owner types its name; everyone in it is signed out of it", async () => {
      const owner = sessionOf(await signUp("closer.biz@example.com"));
      const { auth, business } = await newBusiness(owner, "Closing Shop");
      const staff = await createMember(business.id, { id: "staff-c", role: "EMPLOYEE" });
      const staffToken = asMember(staff);

      expect(
        (await call(asMember(staff), "delete", "/businesses/current", { confirmName: "Closing Shop" })).status,
      ).to.equal(403);
      expect((await call(auth, "delete", "/businesses/current", { confirmName: "Wrong" })).status).to.equal(400);
      const res = await call(auth, "delete", "/businesses/current", { confirmName: "closing shop" });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(res.body.message.user.business).to.equal(null);

      const deleted = await prisma.business.findUniqueOrThrow({ where: { id: business.id } });
      expect(deleted.status).to.equal("ARCHIVED");
      expect((await call(staffToken, "get", "/products")).status).to.equal(401);
      expect((await call(auth, "get", "/businesses")).status, "the owner's old token too").to.equal(401);
      expect((await call(sessionOf(res), "get", "/businesses")).body.message).to.deep.equal([]);
    });
  });

  describe("memberships (#59)", () => {
    let owner: TestMember;
    let other: { auth: string; id: string };

    before(async function () {
      if (!hasTestDatabase()) return this.skip();
      owner = {
        userId: "admin-1",
        businessId: TEST_BUSINESS_ID,
        membershipId: "m-admin-1-biz-test",
        role: "OWNER",
        permissions: [],
      };
      // Someone who owns a business of their own.
      const signedUp = sessionOf(await signUp("multi.member@example.com", "Multi"));
      const made = await newBusiness(signedUp, "Multi's Own Shop");
      other = {
        auth: made.auth,
        id: (await prisma.user.findUniqueOrThrow({ where: { email: "multi.member@example.com" } })).id,
      };
    });

    it("invites an existing account into another business, without a second account", async () => {
      const invite = await call(asMember(owner), "post", "/admin/employees", {
        email: "multi.member@example.com",
        name: "Ignored",
        role: "EMPLOYEE",
        permissions: [],
      });
      expect(invite.status, JSON.stringify(invite.body)).to.equal(201);
      expect(await prisma.user.count({ where: { email: "multi.member@example.com" } })).to.equal(1);
      expect(lastEmailTo("multi.member@example.com")?.subject).to.match(/^Join /);

      const invitations = (await call(other.auth, "get", "/me/invitations")).body.message;
      expect(invitations).to.have.length(1);
      expect(invitations[0].business.id).to.equal(TEST_BUSINESS_ID);

      const accepted = await call(other.auth, "post", `/me/invitations/${invitations[0].membershipId}/accept`);
      const inTest = sessionOf(accepted);
      expect(accepted.body.message.user.business.id).to.equal(TEST_BUSINESS_ID);
      expect(accepted.body.message.user.membershipRole).to.equal("EMPLOYEE");
      expect((await call(inTest, "get", "/businesses")).body.message).to.have.length(2);
    });

    it("gives the same person different access in each business", async () => {
      const mine = (await call(other.auth, "get", "/auth/me")).body.message;
      expect(mine.membershipRole).to.equal("OWNER");
      expect(mine.permissions).to.include("COST_VIEW");

      const there = sessionOf(await call(other.auth, "post", `/businesses/${TEST_BUSINESS_ID}/switch`));
      const theirs = (await call(there, "get", "/auth/me")).body.message;
      expect(theirs.membershipRole).to.equal("EMPLOYEE");
      expect(theirs.permissions).to.deep.equal([]);
      expect((await call(there, "get", "/admin/employees")).status).to.equal(403);
    });

    it("disables someone in one business without signing them out of the other", async () => {
      const there = sessionOf(await call(other.auth, "post", `/businesses/${TEST_BUSINESS_ID}/switch`));
      const res = await call(asMember(owner), "post", `/admin/employees/${other.id}/disable`);
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(res.body.message.status).to.equal("DISABLED");

      expect((await call(there, "get", "/products")).status).to.equal(401);
      expect((await call(other.auth, "get", "/products")).status).to.equal(200);
      expect((await call(asMember(owner), "post", `/admin/employees/${other.id}/enable`)).body.message.status).to.equal(
        "ACTIVE",
      );
    });

    it("keeps the owner out of reach, and admins off other admins", async () => {
      const admin = await createMember(TEST_BUSINESS_ID, { id: "admin-x", role: "ADMIN" });
      const peer = await createMember(TEST_BUSINESS_ID, { id: "admin-y", role: "ADMIN" });
      expect((await call(asMember(admin), "post", `/admin/employees/admin-1/disable`)).status).to.equal(403);
      expect((await call(asMember(admin), "patch", `/admin/employees/admin-1`, { role: "EMPLOYEE" })).status).to.equal(
        403,
      );
      expect((await call(asMember(admin), "post", `/admin/employees/${peer.userId}/disable`)).status).to.equal(403);
      expect((await call(asMember(owner), "post", `/admin/employees/${peer.userId}/disable`)).status).to.equal(200);
    });

    it("removes a member, keeps them as a former member, and can invite them back", async () => {
      await prisma.user.update({ where: { id: "emp-1" }, data: { email: "emp-1@example.com" } });
      const removed = await call(asMember(owner), "delete", `/admin/employees/emp-1`);
      expect(removed.status, JSON.stringify(removed.body)).to.equal(200);
      expect(removed.body.message.status).to.equal("REMOVED");

      const list = (await call(asMember(owner), "get", "/admin/employees")).body.message.items.map((m: any) => m.id);
      expect(list).to.not.include("emp-1");
      const former = (await call(asMember(owner), "get", "/admin/employees?status=REMOVED")).body.message.items;
      expect(former.map((m: any) => m.id)).to.include("emp-1");
      // Their page still reads (their history is the business's), but nothing can be done to them.
      expect((await call(asMember(owner), "get", "/admin/employees/emp-1")).body.message.status).to.equal("REMOVED");
      expect((await call(asMember(owner), "post", "/admin/employees/emp-1/disable")).status).to.equal(404);

      const back = await call(asMember(owner), "post", "/admin/employees", {
        email: "emp-1@example.com",
        name: "emp-1",
        role: "EMPLOYEE",
      });
      expect(back.status, JSON.stringify(back.body)).to.equal(201);
      expect(back.body.message.user.status).to.equal("INVITED");
    });

    it("sets up a new person's account from the invite link, straight into the business", async () => {
      const invite = await call(asMember(owner), "post", "/admin/employees", {
        email: "brand.new.member@example.com",
        name: "Brand New",
        role: "EMPLOYEE",
      });
      expect(invite.status).to.equal(201);
      const link = /accept-invite\?token=([A-Za-z0-9_-]+)/.exec(
        lastEmailTo("brand.new.member@example.com")?.html ?? "",
      );
      expect(link, "set-password link in the email").to.not.equal(null);

      // Without the Terms checkbox the link isn't used up: it still works once they tick it.
      const unticked = await call(null, "post", "/auth/invite/accept", {
        token: link![1],
        password: PASSWORD,
        confirmPassword: PASSWORD,
      });
      expect(unticked.status).to.equal(400);

      const res = await call(null, "post", "/auth/invite/accept", {
        token: link![1],
        password: PASSWORD,
        confirmPassword: PASSWORD,
        acceptTerms: true,
      });
      expect(res.status, JSON.stringify(res.body)).to.equal(201);
      expect(res.body.message.user.business.id).to.equal(TEST_BUSINESS_ID);
      const user = await prisma.user.findUniqueOrThrow({ where: { email: "brand.new.member@example.com" } });
      expect(user.emailVerifiedAt).to.be.instanceOf(Date);
      expect(user.termsVersion).to.equal(TERMS_VERSION);
    });
  });
});
