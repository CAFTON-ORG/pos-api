import { expect } from "chai";
import { describe, it, before, after } from "mocha";
import { io as connect, type Socket } from "socket.io-client";
import type { AddressInfo } from "net";
import server from "../src/app";
import RedisUtil from "../src/utils/redis.util";
import JwtUtil from "../src/utils/jwt.util";
import TenantContext from "../src/utils/tenant-context";
import NotificationService from "../src/services/notification.service";
import { asMember, createBusiness, createMember, hasTestDatabase, resetDatabase, TEST_BUSINESS_ID } from "./db";

// Live updates (pos-api#60): a socket joins its token's business, and an
// event in one business never reaches a socket of another.
describe("Realtime", function () {
  this.timeout(30_000);
  const originalUseConnection = RedisUtil.useConnection;
  const sockets: Socket[] = [];

  const url = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}/realtime`;
  /** Opens a socket; `ready` settles when it connects or is refused (listeners attached before it can). */
  const open = (token: string) => {
    const socket = connect(url(), { auth: { token }, transports: ["websocket"], reconnection: false, forceNew: true });
    sockets.push(socket);
    const ready = new Promise<void>((resolve, reject) => {
      socket.on("connect", resolve);
      socket.on("connect_error", reject);
    });
    return Object.assign(socket, { ready });
  };
  const connected = (socket: Socket & { ready: Promise<void> }) => socket.ready;
  const raw = (bearer: string) => bearer.slice("Bearer ".length);

  before(async function () {
    if (!hasTestDatabase()) return this.skip();
    RedisUtil.useConnection = (() => ({ get: async () => null })) as any;
    await resetDatabase([{ id: "admin-1", role: "ADMIN" }]);
    await createBusiness("biz-rt", "Other Business");
  });

  after(async () => {
    for (const socket of sockets) socket.close();
    RedisUtil.useConnection = originalUseConnection;
  });

  it("sends a business's events only to that business's sockets", async () => {
    const ownerB = await createMember("biz-rt", { id: "owner-rt", role: "OWNER" });
    const a = open(
      raw(
        asMember({
          userId: "admin-1",
          businessId: TEST_BUSINESS_ID,
          membershipId: "m-admin-1-biz-test",
          role: "OWNER",
          permissions: [],
        }),
      ),
    );
    const b = open(raw(asMember(ownerB)));
    await Promise.all([connected(a), connected(b)]);

    const heard = { a: 0, b: 0 };
    a.on("notifications:changed", () => heard.a++);
    b.on("notifications:changed", () => heard.b++);

    await TenantContext.run(TEST_BUSINESS_ID, () => NotificationService.onStoreSetupChanged(["VAT is on."], "admin-1"));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(heard).to.deep.equal({ a: 1, b: 0 });
  });

  it("refuses a socket without a business, or without a valid token", async () => {
    const noBusiness = JwtUtil.signAccessToken({
      userId: "admin-1",
      businessId: null,
      membershipId: null,
      role: null,
      permissions: [],
    });
    for (const token of [noBusiness, "not-a-token"]) {
      const error = await connected(open(token)).then(
        () => null,
        (e) => e,
      );
      expect(error, `token ${token.slice(0, 12)}…`).to.be.instanceOf(Error);
    }
  });
});
