import { expect } from "chai";
import request from "supertest";
import { describe, it, before, after, afterEach } from "mocha";
import app from "../src/app";
import RedisUtil from "../src/utils/redis.util";
import JwtUtil from "../src/utils/jwt.util";
import { hasTestDatabase, resetDatabase, TEST_TENANT } from "./db";

// The store's setup (VAT, stock below zero) lives in the database and takes
// effect from the next sale or stock change, without touching earlier sales.
describe("Store setup", function () {
  const originalUseConnection = RedisUtil.useConnection;
  const admin = `Bearer ${JwtUtil.signAccessToken({ ...TEST_TENANT, userId: "admin-1", role: "ADMIN", permissions: [] })}`;
  const cashier = `Bearer ${JwtUtil.signAccessToken({ ...TEST_TENANT, userId: "emp-1", role: "EMPLOYEE", permissions: [] })}`;
  const stocker = `Bearer ${JwtUtil.signAccessToken({ ...TEST_TENANT,
    userId: "emp-1",
    role: "EMPLOYEE",
    permissions: ["INVENTORY_VIEW", "INVENTORY_ADJUST"],
  })}`;

  const setup = (body: object) => request(app).patch("/api/settings/setup").set("Authorization", admin).send(body);
  const checkout = (variantId: string, quantity: string, amount: number) =>
    request(app)
      .post("/api/sales")
      .set("Authorization", cashier)
      .send({ items: [{ variantId, quantity }], payments: [{ method: "CASH", amount }] });

  /** A one-variant product with this much in stock. Returns the variant id. */
  async function item(name: string, price: number, stock: string) {
    const res = await request(app)
      .post("/api/products")
      .set("Authorization", admin)
      .send({ name, variants: [{ name: "Regular", unitId: "unit-pc", price, trackStock: true, initialStock: stock }] });
    expect(res.status, JSON.stringify(res.body)).to.equal(201);
    return res.body.message.variants[0].id as string;
  }

  before(async function () {
    RedisUtil.useConnection = (() => ({ get: async () => null })) as any;
    if (!hasTestDatabase()) return this.skip();
    this.timeout(20000);
    await resetDatabase([
      { id: "admin-1", role: "ADMIN" },
      { id: "emp-1", role: "EMPLOYEE" },
    ]);
  });

  after(() => {
    RedisUtil.useConnection = originalUseConnection;
  });

  // Every test starts from the defaults.
  afterEach(async () => {
    if (hasTestDatabase()) await setup({ vatRegistered: false, allowNegativeStock: false });
  });

  it("prices the next sale by the new VAT setting, and leaves earlier sales as they were", async () => {
    const coffee = await item("Coffee", 11200, "10");

    const before = await checkout(coffee, "1", 11200);
    expect(before.status, JSON.stringify(before.body)).to.equal(201);
    expect(before.body.message).to.include({ vatRegistered: false, vatableSales: 0, vatAmount: 0 });

    await setup({ vatRegistered: true });
    const after = await checkout(coffee, "1", 11200);
    expect(after.status, JSON.stringify(after.body)).to.equal(201);
    // Prices include VAT: ₱112.00 is ₱100.00 VATable + ₱12.00 VAT.
    expect(after.body.message).to.include({ vatRegistered: true, total: 11200, vatableSales: 10000, vatAmount: 1200 });

    const earlier = await request(app).get(`/api/sales/${before.body.message.id}`).set("Authorization", admin);
    expect(earlier.body.message).to.include({ vatRegistered: false, vatableSales: 0, vatAmount: 0 });
  });

  it("refuses to sell or adjust below zero until the store allows it", async () => {
    const bread = await item("Bread", 500, "1");

    expect((await checkout(bread, "2", 1000)).status).to.equal(409);
    const adjust = () =>
      request(app)
        .post(`/api/inventory/variants/${bread}/adjust`)
        .set("Authorization", stocker)
        .send({ type: "WASTE", quantity: "3", reason: "Dropped" });
    expect((await adjust()).status).to.equal(409);

    await setup({ allowNegativeStock: true });
    expect((await checkout(bread, "2", 1000)).status).to.equal(201);
    expect((await adjust()).status).to.equal(201);
  });
});
