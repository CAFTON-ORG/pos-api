import fs from "fs";
import path from "path";
import { expect } from "chai";
import request from "supertest";
import { describe, it, before, after } from "mocha";
import app from "../src/app";
import prisma from "../src/utils/prisma";
import RedisUtil from "../src/utils/redis.util";
import JwtUtil from "../src/utils/jwt.util";
import TenantContext from "../src/utils/tenant-context";
import { asMember, createBusiness, createMember, hasTestDatabase, resetDatabase, TEST_BUSINESS_ID } from "./db";

// Two businesses side by side (pos-api#55, #56): each can use the same names,
// codes and numbers, and neither can see or touch the other's records through
// any route. Business A is the usual test business; B is made here.
describe("Businesses are kept apart", function () {
  this.timeout(60_000);
  const originalUseConnection = RedisUtil.useConnection;
  const B = "biz-b";

  const token = (businessId: string, userId: string) =>
    `Bearer ${JwtUtil.signAccessToken({ businessId, membershipId: `m-${userId}`, userId, role: "OWNER", permissions: [] })}`;
  const ownerA = () => token(TEST_BUSINESS_ID, "admin-1");
  let ownerOfB: Awaited<ReturnType<typeof createMember>>;
  const ownerB = () => asMember(ownerOfB);

  type Verb = "get" | "post" | "patch" | "put" | "delete";
  const call = (auth: string, verb: Verb, url: string, body?: object) =>
    request(app)[verb](`/api${url}`).set("Authorization", auth).send(body);
  const ok = async (auth: string, verb: Verb, url: string, body?: object, status = verb === "post" ? 201 : 200) => {
    const res = await call(auth, verb, url, body);
    expect(res.status, `${verb.toUpperCase()} ${url}: ${JSON.stringify(res.body)}`).to.be.oneOf([status, 200, 201]);
    return res.body.message;
  };

  /** Every id anywhere in a response. */
  const idsIn = (value: unknown, found = new Set<string>()): Set<string> => {
    if (Array.isArray(value)) value.forEach((v) => idsIn(v, found));
    else if (value && typeof value === "object") {
      for (const [key, v] of Object.entries(value)) {
        if (key === "id" && typeof v === "string") found.add(v);
        else idsIn(v, found);
      }
    }
    return found;
  };

  // What each business creates, through the API, with the same names and codes.
  type Made = {
    unitId: string;
    mainId: string;
    categoryId: string;
    productId: string;
    variantId: string;
    supplierId: string;
    customerId: string;
    warehouseId: string;
    modifierGroupId: string;
    saleId: string;
    receiptNo: number;
    orderId: string;
    orderNumber: number;
    receiptId: string;
    transferId: string;
    invoiceId: string;
    paymentId: string;
  };
  const made: Record<string, Made> = {};

  async function fill(auth: string): Promise<Made> {
    const units = await ok(auth, "get", "/units");
    const unitId = [...idsIn(units)][0];
    const locations = await ok(auth, "get", "/locations");
    const mainId = (locations.items ?? locations).find((l: any) => l.isDefault).id;

    const category = await ok(auth, "post", "/categories", { name: "Drinks" });
    const product = await ok(auth, "post", "/products", {
      name: "Latte",
      categoryId: category.id,
      variants: [
        {
          name: "12 oz",
          unitId,
          price: 15000,
          cost: 5000,
          trackStock: true,
          initialStock: "50",
          sku: "LATTE-12",
          barcode: "4800000000012",
        },
      ],
    });
    const variantId = product.variants[0].id;
    const supplier = await ok(auth, "post", "/suppliers", { name: "Kusina Supply", code: "KUS" });
    const customer = await ok(auth, "post", "/customers", { name: "Ana Cruz", phone: "0917 123-4567" });
    const warehouse = await ok(auth, "post", "/locations", { name: "Warehouse", code: "WH1", type: "WAREHOUSE" });
    const group = await ok(auth, "post", "/modifier-groups", { name: "Milk", modifiers: [{ name: "Oat" }] });
    const sale = await ok(auth, "post", "/sales", {
      items: [{ variantId, quantity: "1" }],
      customerId: customer.id,
      payments: [{ method: "CASH", amount: 15000 }],
    });
    const order = await ok(auth, "post", "/purchase-orders", {
      supplierId: supplier.id,
      lines: [{ variantId, quantity: "2", unitCost: 5000 }],
    });
    const receipt = await ok(auth, "post", "/goods-receipts", {
      supplierId: supplier.id,
      lines: [{ variantId, quantityReceived: "1", unitCost: 5000 }],
    });
    const transfer = await ok(auth, "post", "/transfers", {
      fromLocationId: mainId,
      toLocationId: warehouse.id,
      lines: [{ variantId, quantity: "1" }],
    });
    const invoice = await ok(auth, "post", "/supplier-invoices", {
      supplierId: supplier.id,
      invoiceNo: "SI-0001",
      invoiceDate: "2026-11-01",
      subtotal: 10000,
    });
    const payment = await ok(auth, "post", "/supplier-payments", {
      supplierId: supplier.id,
      method: "CASH",
      amount: 4000,
      allocations: [{ invoiceId: invoice.id, amount: 4000 }],
    });
    return {
      unitId,
      mainId,
      categoryId: category.id,
      productId: product.id,
      variantId,
      supplierId: supplier.id,
      customerId: customer.id,
      warehouseId: warehouse.id,
      modifierGroupId: group.id,
      saleId: sale.id,
      receiptNo: sale.receiptNo,
      orderId: order.id,
      orderNumber: order.number,
      receiptId: receipt.id,
      transferId: transfer.id,
      invoiceId: invoice.id,
      paymentId: payment.id,
    };
  }

  before(async function () {
    if (!hasTestDatabase()) return this.skip();
    RedisUtil.useConnection = (() => ({ get: async () => null, set: async () => "OK" })) as any;
    await resetDatabase([{ id: "admin-1", role: "ADMIN" }]);

    await createBusiness(B, "Other Café");
    ownerOfB = await createMember(B, { id: "owner-b", role: "OWNER" });

    made.A = await fill(ownerA());
    made.B = await fill(ownerB());
  });

  after(async function () {
    RedisUtil.useConnection = originalUseConnection;
    // Leave the usual single test business for the specs after this one.
    if (hasTestDatabase()) await resetDatabase([{ id: "admin-1", role: "ADMIN" }]);
  });

  describe("names, codes and numbers", () => {
    it("lets both businesses use the same category, SKU, barcode, supplier code, phone and location name", () => {
      // fill() created each of them in both businesses; ids differ.
      for (const key of ["categoryId", "variantId", "supplierId", "customerId", "warehouseId"] as const) {
        expect(made.A[key]).to.be.a("string").and.not.equal(made.B[key]);
      }
    });

    it("numbers receipts and purchase orders from 1 in each business", () => {
      expect(made.A.receiptNo).to.equal(made.B.receiptNo);
      expect(made.A.orderNumber).to.equal(made.B.orderNumber);
      expect(made.B.receiptNo).to.equal(1);
      expect(made.B.orderNumber).to.equal(1);
    });

    it("finds a receipt by number in the asker's own business", async () => {
      const a = await ok(ownerA(), "get", `/sales/receipt/${made.A.receiptNo}`);
      const b = await ok(ownerB(), "get", `/sales/receipt/${made.B.receiptNo}`);
      expect(a.id).to.equal(made.A.saleId);
      expect(b.id).to.equal(made.B.saleId);
    });
  });

  describe("reading", () => {
    // Routes whose list must never show B's records to A.
    const LISTS = [
      "/units",
      "/categories",
      "/products",
      "/products/pinned",
      "/modifier-groups",
      "/inventory",
      "/inventory/movements",
      "/inventory/adjustments",
      "/locations",
      "/suppliers",
      "/customers",
      "/sales",
      "/sales/returns",
      "/purchase-orders",
      "/goods-receipts",
      "/supplier-invoices",
      "/supplier-payments",
      "/purchase-returns",
      "/transfers",
      "/notifications",
      "/admin/employees",
    ];

    it("never lists the other business's records", async () => {
      const theirs = new Set([...Object.values(made.B)].filter((v): v is string => typeof v === "string"));
      theirs.add("owner-b");
      for (const url of LISTS) {
        const seen = idsIn(await ok(ownerA(), "get", url));
        const leaked = [...seen].filter((id) => theirs.has(id));
        expect(leaked, `${url} leaked`).to.deep.equal([]);
      }
    });

    it("answers 404 for the other business's records, never 403", async () => {
      const b = made.B;
      const urls = [
        `/products/${b.productId}`,
        `/modifier-groups/${b.modifierGroupId}`,
        `/inventory/variants/${b.variantId}/movements`,
        `/locations/${b.warehouseId}`,
        `/suppliers/${b.supplierId}`,
        `/customers/${b.customerId}`,
        `/sales/${b.saleId}`,
        `/purchase-orders/${b.orderId}`,
        `/goods-receipts/${b.receiptId}`,
        `/supplier-invoices/${b.invoiceId}`,
        `/supplier-payments/${b.paymentId}`,
        `/transfers/${b.transferId}`,
        `/admin/employees/owner-b`,
      ];
      for (const url of urls) {
        const res = await call(ownerA(), "get", url);
        expect(res.status, `GET ${url}`).to.equal(404);
      }
    });

    it("adds up reports and dashboards from the asker's business only", async () => {
      const summary = await ok(ownerA(), "get", "/sales/summary");
      const valuation = await ok(ownerA(), "get", "/reports/inventory/valuation");
      const purchasing = await ok(ownerA(), "get", "/reports/purchasing/summary?from=2026-11-01&to=2026-12-31");
      expect(JSON.stringify(summary)).to.not.include("30000");
      expect(idsIn(valuation).has(made.B.variantId) || JSON.stringify(valuation).includes(made.B.variantId)).to.equal(
        false,
      );
      expect(JSON.stringify(purchasing)).to.not.include(made.B.supplierId);

      const reports = [
        "/reports/sales/summary",
        "/reports/sales/by-product",
        "/reports/inventory/stock-status",
        "/reports/inventory/movers",
        "/reports/purchasing/by-supplier",
        "/reports/purchasing/balances",
        "/reports/business/sales-performance",
        "/reports/business/inventory-valuation",
        "/analytics/sales",
        "/analytics/overview",
      ];
      for (const url of reports) {
        const res = await call(ownerA(), "get", url);
        expect(res.status, `GET ${url}: ${JSON.stringify(res.body)}`).to.be.oneOf([200, 400]);
        const text = JSON.stringify(res.body);
        for (const id of [made.B.variantId, made.B.productId, made.B.supplierId, made.B.customerId]) {
          expect(text, `${url} mentions B's ${id}`).to.not.include(id);
        }
      }
    });

    it("shows each business its own settings and the signed-in person's own business", async () => {
      await ok(ownerB(), "patch", "/settings/store", { name: "Other Café", address: "B street" });
      const settingsA = await ok(ownerA(), "get", "/settings");
      expect(JSON.stringify(settingsA)).to.not.include("B street");

      const meA = await ok(ownerA(), "get", "/auth/me");
      expect(meA.business.id).to.equal(TEST_BUSINESS_ID);
      expect(meA.membershipRole).to.equal("OWNER");
    });
  });

  describe("writing", () => {
    it("refuses changes to the other business's records with 404", async () => {
      const b = made.B;
      const writes: [Verb, string, object][] = [
        ["patch", `/categories/${b.categoryId}`, { name: "Mine now" }],
        ["put", `/products/${b.productId}`, { name: "Mine now", variants: [] }],
        ["post", `/products/${b.productId}/archive`, {}],
        ["post", `/modifier-groups/${b.modifierGroupId}/archive`, {}],
        ["patch", `/suppliers/${b.supplierId}`, { name: "Mine now" }],
        ["patch", `/customers/${b.customerId}`, { name: "Mine now" }],
        ["patch", `/locations/${b.warehouseId}`, { name: "Mine now" }],
        ["post", `/locations/${b.warehouseId}/default`, {}],
        ["post", `/sales/${b.saleId}/void`, { reason: "Not mine" }],
        ["patch", `/sales/${b.saleId}/customer`, { customerId: null }],
        ["post", `/purchase-orders/${b.orderId}/order`, {}],
        ["post", `/purchase-orders/${b.orderId}/cancel`, {}],
        ["post", `/goods-receipts/${b.receiptId}/confirm`, {}],
        ["post", `/supplier-invoices/${b.invoiceId}/void`, { reason: "Not mine" }],
        ["post", `/supplier-payments/${b.paymentId}/void`, { reason: "Not mine" }],
        ["post", `/transfers/${b.transferId}/dispatch`, {}],
        ["post", `/inventory/variants/${b.variantId}/adjust`, { type: "WASTE", quantity: "1", reason: "Spilled" }],
        ["post", `/inventory/variants/${b.variantId}/restock`, { quantity: "5" }],
        ["patch", `/admin/employees/owner-b`, { name: "Mine now" }],
        ["post", `/admin/employees/owner-b/disable`, {}],
      ];
      for (const [verb, url, body] of writes) {
        const res = await call(ownerA(), verb, url, body);
        expect(res.status, `${verb.toUpperCase()} ${url}: ${JSON.stringify(res.body)}`).to.be.oneOf([400, 404]);
      }
      // Nothing of B's changed.
      const product = await ok(ownerB(), "get", `/products/${b.productId}`);
      expect(product.name).to.equal("Latte");
      expect(product.status).to.equal("ACTIVE");
      const sale = await ok(ownerB(), "get", `/sales/${b.saleId}`);
      expect(sale.status).to.not.equal("VOIDED");
      const owner = await prisma.membership.findUniqueOrThrow({ where: { id: ownerOfB.membershipId } });
      expect(owner.status).to.equal("ACTIVE");
    });

    it("won't sell, order or move the other business's stock", async () => {
      const b = made.B;
      const attempts: [string, object][] = [
        [
          "/sales",
          { items: [{ variantId: b.variantId, quantity: "1" }], payments: [{ method: "CASH", amount: 15000 }] },
        ],
        ["/purchase-orders", { supplierId: made.A.supplierId, lines: [{ variantId: b.variantId, quantity: "1" }] }],
        ["/purchase-orders", { supplierId: b.supplierId, lines: [{ variantId: made.A.variantId, quantity: "1" }] }],
        [
          "/transfers",
          {
            fromLocationId: made.A.mainId,
            toLocationId: b.warehouseId,
            lines: [{ variantId: made.A.variantId, quantity: "1" }],
          },
        ],
      ];
      for (const [url, body] of attempts) {
        const res = await call(ownerA(), "post", url, body);
        expect(res.status, `POST ${url}: ${JSON.stringify(res.body)}`).to.be.oneOf([400, 404]);
      }
      const level = await TenantContext.run(B, () =>
        prisma.stockLevel.findFirstOrThrow({ where: { variantId: b.variantId, locationId: b.mainId } }),
      );
      expect(level.quantity.toString()).to.equal("49"); // 50, less B's own sale
    });
  });

  describe("the scoped client", () => {
    it("can't read another business's row even by id", async () => {
      const seen = await TenantContext.run(TEST_BUSINESS_ID, () =>
        prisma.product.findUnique({ where: { id: made.B.productId } }),
      );
      expect(seen).to.equal(null);
    });

    it("refuses to write a row into another business", async () => {
      const error = await TenantContext.run(TEST_BUSINESS_ID, () =>
        prisma.category.create({ data: { name: "Sneaky", businessId: B } }),
      ).then(
        () => null,
        (e) => e,
      );
      expect(error?.message).to.match(/another business/);
    });

    it("refuses raw SQL inside a business unless it filters by business", async () => {
      const error = await TenantContext.run(
        TEST_BUSINESS_ID,
        () => prisma.$queryRaw`SELECT count(*) FROM "Product"`,
      ).then(
        () => null,
        (e) => e,
      );
      expect(error?.message).to.match(/must filter by "businessId"/);
    });

    it("refuses business data in a request that has no business", async () => {
      const error = await TenantContext.run(null, () => prisma.product.count()).then(
        () => null,
        (e) => e,
      );
      expect(error?.message).to.match(/needs a business/);
    });

    it("fails a row created with no business at all, instead of guessing one", async () => {
      TenantContext.useFallback(null);
      try {
        const error = await prisma.category.create({ data: { name: "Nobody's" } }).then(
          () => null,
          (e) => e,
        );
        expect(String(error?.message)).to.match(/app\.business_id/);
      } finally {
        TenantContext.useFallback(TEST_BUSINESS_ID);
      }
    });

    it("rejects access tokens from before businesses", async () => {
      const old = `Bearer ${JwtUtil.signAccessToken({ userId: "admin-1", role: "ADMIN" } as any)}`;
      expect((await request(app).get("/api/products").set("Authorization", old)).status).to.equal(401);
    });
  });

  it("covers every router", () => {
    // A new router has to be added to this spec's checks before it can ship.
    const index = fs.readFileSync(path.join(__dirname, "../src/routes/index.ts"), "utf8");
    const mounted = [...index.matchAll(/router\.use\("([^"]+)"/g)].map((m) => m[1]);
    const COVERED = [
      "/auth", // /auth/me above; sign-in has no business yet
      "/businesses", // accounts.spec.ts: a business is only listed, switched to or changed by its own members
      "/me", // accounts.spec.ts: invitations are the signed-in person's own
      "/admin",
      "/platform", // platform-admin.spec.ts: platform admins only, never a business's token
      "/contact", // contact.spec.ts: public, touches no business's records
      "/units",
      "/categories",
      "/products",
      "/modifier-groups",
      "/inventory",
      "/settings",
      "/uploads", // presigned uploads write File rows: the scoped client checks above
      "/sales",
      "/analytics",
      "/locations",
      "/suppliers",
      "/customers",
      "/notifications",
      "/transfers",
      "/reports",
      "/purchase-orders",
      "/goods-receipts",
      "/supplier-invoices",
      "/supplier-payments",
      "/purchase-returns",
    ];
    expect(
      mounted.filter((m) => !COVERED.includes(m)),
      "routers not checked here",
    ).to.deep.equal([]);
  });
});
