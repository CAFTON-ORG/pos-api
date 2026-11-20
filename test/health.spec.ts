import { expect } from "chai";
import request from "supertest";
import { afterEach, describe, it } from "mocha";
import app from "../src/app";
import RedisUtil from "../src/utils/redis.util";
import { hasTestDatabase } from "./db";

describe("GET /api/health", () => {
  const originalUseConnection = RedisUtil.useConnection;
  afterEach(() => {
    RedisUtil.useConnection = originalUseConnection;
  });

  it("returns 503 and names Redis when Redis doesn't answer", async () => {
    RedisUtil.useConnection = (() => ({
      ping: async () => {
        throw new Error("connection refused");
      },
    })) as any;

    const res = await request(app).get("/api/health");

    expect(res.status).to.equal(503);
    expect(res.body).to.include({ status: "error", redis: "error" });
    expect(res.headers["cache-control"]).to.equal("no-store");
  });

  it("needs no sign-in", async () => {
    RedisUtil.useConnection = (() => ({ ping: async () => "PONG" })) as any;

    const res = await request(app).get("/api/health");

    expect(res.status).to.not.equal(401);
    expect(res.body).to.have.property("redis", "ok");
  });

  (hasTestDatabase() ? it : it.skip)("returns 200 when Postgres and Redis both answer", async () => {
    RedisUtil.useConnection = (() => ({ ping: async () => "PONG" })) as any;

    const res = await request(app).get("/api/health");

    expect(res.status).to.equal(200);
    expect(res.body).to.deep.equal({ status: "ok", db: "ok", redis: "ok" });
  });
});
