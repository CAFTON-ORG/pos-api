import { expect } from "chai";
import request from "supertest";
import { describe, it, before, beforeEach, after } from "mocha";
import app from "../src/app";
import prisma from "../src/utils/prisma";
import RedisUtil from "../src/utils/redis.util";
import JwtUtil from "../src/utils/jwt.util";
import { Prisma, type Permission, type Role } from "../src/generated/prisma/client";
import { movingAverage } from "../src/services/cost.service";
import { hasTestDatabase, resetCatalog, resetDatabase, TEST_TENANT } from "./db";

describe("Purchasing", () => {
  const originalUseConnection = RedisUtil.useConnection;
  before(() => {
    RedisUtil.useConnection = (() => ({ get: async () => null })) as any;
  });
  after(() => {
    RedisUtil.useConnection = originalUseConnection;
  });

  const bearer = (userId: string, role: Role, permissions: Permission[] = []) =>
    `Bearer ${JwtUtil.signAccessToken({ ...TEST_TENANT, userId, role, permissions })}`;
  const admin = () => bearer("admin-1", "ADMIN");
  /** A buyer: manages purchasing and sees costs, but doesn't pay suppliers. */
  const buyer = () =>
    bearer("emp-1", "EMPLOYEE", ["PURCHASING_VIEW", "PURCHASING_MANAGE", "COST_VIEW", "INVENTORY_VIEW"]);
  /** Can look at purchasing, nothing more: no costs. */
  const looker = () => bearer("emp-1", "EMPLOYEE", ["PURCHASING_VIEW", "REPORTS_VIEW"]);

  describe("moving average cost", () => {
    const d = (v: string) => new Prisma.Decimal(v);
    it("averages what's on hand with what arrived", () => {
      expect(movingAverage(d("10"), 3000, d("10"), 4000)).to.equal(3500);
      expect(movingAverage(d("3"), 1000, d("1"), 2001)).to.equal(1250); // 5001 / 4 = 1250.25
    });
    it("takes the delivery's cost when nothing is on hand or there's no cost yet", () => {
      expect(movingAverage(d("0"), 3000, d("5"), 4000)).to.equal(4000);
      expect(movingAverage(d("-2"), 3000, d("5"), 4000)).to.equal(4000);
      expect(movingAverage(d("8"), null, d("5"), 4000)).to.equal(4000);
    });
  });

  describe("access", () => {
    it("needs the right permissions", async () => {
      const none = bearer("emp-1", "EMPLOYEE");
      const checks = [
        request(app).get("/api/purchase-orders").set("Authorization", none),
        request(app).post("/api/purchase-orders").set("Authorization", looker()).send({}),
        request(app).post("/api/goods-receipts").set("Authorization", looker()).send({}),
        request(app).get("/api/supplier-invoices").set("Authorization", buyer()),
        request(app).get("/api/supplier-payments").set("Authorization", buyer()),
        request(app).get("/api/purchase-returns").set("Authorization", looker()),
        request(app)
          .get("/api/reports/purchasing/summary")
          .set("Authorization", bearer("emp-1", "EMPLOYEE", ["PURCHASING_VIEW"])),
        request(app).get("/api/reports/purchasing/balances").set("Authorization", looker()),
      ];
      for (const res of await Promise.all(checks)) expect(res.status).to.equal(403);
    });
  });

  describe("with a database", function () {
    before(async function () {
      if (!hasTestDatabase()) return this.skip();
      await resetDatabase([
        { id: "admin-1", role: "ADMIN" },
        { id: "emp-1", role: "EMPLOYEE" },
      ]);
    });

    beforeEach(resetCatalog);

    const api = (method: "get" | "post" | "patch", path: string, body?: object, token = admin()) => {
      const req = request(app)[method](`/api${path}`).set("Authorization", token);
      return body ? req.send(body) : req;
    };
    const ok = (res: request.Response, status = 200) => {
      expect(res.status, JSON.stringify(res.body)).to.equal(status);
      return res.body.message;
    };

    async function item(name: string, stock: string, cost: number | null = 2000, unitId = "unit-pc") {
      const res = await api("post", "/products", {
        name,
        variants: [{ name: "Regular", unitId, price: 5000, cost, trackStock: true, initialStock: stock }],
      });
      return ok(res, 201).variants[0].id as string;
    }
    async function supplier(name = "Acme Trading", paymentTermsDays: number | null = 30) {
      return ok(await api("post", "/suppliers", { name, paymentTermsDays }), 201).id as string;
    }
    const main = async () => (await prisma.stockLocation.findFirstOrThrow({ where: { isDefault: true } })).id;
    const onHand = async (variantId: string) =>
      (await prisma.stockLevel.findFirst({ where: { variantId, locationId: await main() } }))?.quantity.toString() ??
      "0";
    const costOf = async (id: string) => (await prisma.productVariant.findUniqueOrThrow({ where: { id } })).cost;

    /** A sent order: rice 10 @ ₱25.00, oil 4 @ ₱80.00. */
    async function sentOrder(supplierId: string, rice: string, oil: string) {
      const draft = ok(
        await api("post", "/purchase-orders", {
          supplierId,
          lines: [
            { variantId: rice, quantity: "10", unitCost: 2500 },
            { variantId: oil, quantity: "4", unitCost: 8000 },
          ],
        }),
        201,
      );
      return ok(await api("post", `/purchase-orders/${draft.id}/order`));
    }
    async function receive(body: object, token = admin(), confirm = true) {
      const draft = ok(await api("post", "/goods-receipts", body, token), 201);
      return confirm ? api("post", `/goods-receipts/${draft.id}/confirm`, {}, token) : draft;
    }

    describe("purchase orders", () => {
      it("keeps a draft editable, numbers it, and only cancels before anything arrives", async () => {
        const acme = await supplier();
        const rice = await item("Rice", "0");
        const oil = await item("Oil", "0");

        const draft = ok(
          await api("post", "/purchase-orders", {
            supplierId: acme,
            lines: [{ variantId: rice, quantity: "5", unitCost: 2500 }],
          }),
          201,
        );
        expect(draft).to.include({ status: "DRAFT", subtotal: 12500 });
        expect(draft.label).to.match(/^PO-\d{6}$/);
        expect(draft.items[0]).to.include({ label: "Rice", quantityOrdered: "5", outstanding: "5", lineTotal: 12500 });

        const edited = ok(
          await api("patch", `/purchase-orders/${draft.id}`, {
            lines: [
              { variantId: rice, quantity: "6" },
              { variantId: oil, quantity: "1", unitCost: 8000 },
            ],
          }),
        );
        // Rice kept its cost; oil came in at its own.
        expect(edited.subtotal).to.equal(6 * 2500 + 8000);

        ok(await api("post", `/purchase-orders/${draft.id}/order`));
        expect((await api("patch", `/purchase-orders/${draft.id}`, { notes: "late" })).status).to.equal(409);
        expect((await api("post", `/purchase-orders/${draft.id}/close`)).status).to.equal(409);
        const cancelled = ok(await api("post", `/purchase-orders/${draft.id}/cancel`));
        expect(cancelled.status).to.equal("CANCELLED");
        expect(cancelled.items[0].outstanding).to.equal("0");
      });

      it("hands out distinct numbers to orders created at once", async () => {
        const acme = await supplier();
        const rice = await item("Rice", "0");
        const made = await Promise.all(
          Array.from({ length: 5 }, () =>
            api("post", "/purchase-orders", { supplierId: acme, lines: [{ variantId: rice, quantity: "1" }] }),
          ),
        );
        const numbers = made.map((r) => ok(r, 201).number);
        expect(new Set(numbers).size).to.equal(5);
      });

      it("hides money without COST_VIEW, and uses the item's cost for their lines", async () => {
        const acme = await supplier();
        const rice = await item("Rice", "0", 2100);
        const res = ok(
          await api(
            "post",
            "/purchase-orders",
            { supplierId: acme, lines: [{ variantId: rice, quantity: "2", unitCost: 1 }] },
            bearer("emp-1", "EMPLOYEE", ["PURCHASING_VIEW", "PURCHASING_MANAGE"]),
          ),
          201,
        );
        expect(res).not.to.have.property("subtotal");
        expect(res.items[0]).not.to.have.property("unitCost");
        const stored = await prisma.purchaseOrderItem.findFirstOrThrow({ where: { purchaseOrderId: res.id } });
        expect(stored.unitCost).to.equal(2100);
        const seen = ok(await api("get", `/purchase-orders/${res.id}`, undefined, looker()));
        expect(seen).not.to.have.property("subtotal");
      });
    });

    describe("goods receipts", () => {
      it("adds only accepted goods, fills in the order, and averages the cost", async () => {
        const acme = await supplier();
        const rice = await item("Rice", "10", 2000);
        const oil = await item("Oil", "0", null);
        const order = await sentOrder(acme, rice, oil);

        // Partial delivery: 6 rice arrive, 1 damaged and 1 rejected; 2 oil, all fine.
        const draft = (await receive(
          {
            purchaseOrderId: order.id,
            deliveryRef: "DR-881",
            lines: [
              {
                variantId: rice,
                quantityReceived: "6",
                quantityDamaged: "1",
                quantityRejected: "1",
                rejectionReason: "Torn sacks",
              },
              { variantId: oil, quantityReceived: "2" },
            ],
          },
          admin(),
          false,
        )) as any;
        expect(draft.status).to.equal("DRAFT");
        expect(draft.label).to.match(/^GRN-\d{6}$/);
        expect(await onHand(rice)).to.equal("10"); // a draft changes nothing

        const confirmed = ok(await api("post", `/goods-receipts/${draft.id}/confirm`));
        expect(confirmed.status).to.equal("CONFIRMED");
        expect(confirmed.acceptedValue).to.equal(4 * 2500 + 2 * 8000);
        expect(await onHand(rice)).to.equal("14");
        expect(await onHand(oil)).to.equal("2");
        // 10 at ₱20.00 + 4 at ₱25.00 → ₱21.43; oil had no cost, so it takes the delivery's.
        expect(await costOf(rice)).to.equal(2143);
        expect(await costOf(oil)).to.equal(8000);

        const partial = ok(await api("get", `/purchase-orders/${order.id}`));
        expect(partial.status).to.equal("PARTIALLY_RECEIVED");
        const riceLine = partial.items.find((i: any) => i.variantId === rice);
        expect(riceLine).to.include({ quantityReceived: "4", quantityRejected: "2", outstanding: "6" });
        expect(partial.receipts).to.have.length(1);

        const movements = ok(await api("get", "/inventory/movements?source=RECEIPT"));
        expect(movements.items.map((m: any) => m.source.label)).to.deep.equal([confirmed.label, confirmed.label]);
        expect(movements.items.every((m: any) => m.type === "RECEIPT")).to.equal(true);

        // The rest arrives: the order is received in full.
        ok(
          await receive({
            purchaseOrderId: order.id,
            lines: [
              { variantId: rice, quantityReceived: "6" },
              { variantId: oil, quantityReceived: "2" },
            ],
          }),
        );
        expect(ok(await api("get", `/purchase-orders/${order.id}`)).status).to.equal("RECEIVED");
        expect(await onHand(rice)).to.equal("20");
      });

      it("refuses more than ordered unless an admin allows it, and anything not on the order", async () => {
        const acme = await supplier();
        const rice = await item("Rice", "0");
        const oil = await item("Oil", "0");
        const salt = await item("Salt", "0");
        const order = await sentOrder(acme, rice, oil);

        const notOnIt = await api("post", "/goods-receipts", {
          purchaseOrderId: order.id,
          lines: [{ variantId: salt, quantityReceived: "1" }],
        });
        expect(notOnIt.status).to.equal(400);
        expect(notOnIt.body.message).to.match(/isn't on PO-/);

        const tooMuch = (await receive(
          { purchaseOrderId: order.id, lines: [{ variantId: rice, quantityReceived: "12" }] },
          buyer(),
          false,
        )) as any;
        const refused = await api("post", `/goods-receipts/${tooMuch.id}/confirm`, {}, buyer());
        expect(refused.status).to.equal(409);
        expect(refused.body.message).to.match(/only 10 pc is still outstanding/);
        expect(await onHand(rice)).to.equal("0");

        // An employee can't override; an admin can.
        expect(
          (await api("post", `/goods-receipts/${tooMuch.id}/confirm`, { allowOverReceive: true }, buyer())).status,
        ).to.equal(409);
        ok(await api("post", `/goods-receipts/${tooMuch.id}/confirm`, { allowOverReceive: true }));
        expect(await onHand(rice)).to.equal("12");
      });

      it("asks why goods were turned away, and receives without an order too", async () => {
        const acme = await supplier();
        const rice = await item("Rice", "1");
        const noReason = await api("post", "/goods-receipts", {
          supplierId: acme,
          lines: [{ variantId: rice, quantityReceived: "3", quantityRejected: "1" }],
        });
        expect(noReason.status).to.equal(400);
        const tooMany = await api("post", "/goods-receipts", {
          supplierId: acme,
          lines: [{ variantId: rice, quantityReceived: "3", quantityRejected: "4", rejectionReason: "x" }],
        });
        expect(tooMany.status).to.equal(400);

        const res = ok(
          await receive({
            supplierId: acme,
            lines: [
              { variantId: rice, quantityReceived: "3", quantityRejected: "1", rejectionReason: "Wet", unitCost: 2600 },
            ],
          }),
        );
        expect(res.purchaseOrder).to.equal(null);
        expect(await onHand(rice)).to.equal("3");
      });
    });

    describe("supplier invoices and payments", () => {
      /** Receives rice 10 @ ₱25.00 against a sent order; returns the order and its receipt. */
      async function delivered(acme: string) {
        const rice = await item("Rice", "0");
        const oil = await item("Oil", "0");
        const order = await sentOrder(acme, rice, oil);
        const receipt = ok(
          await receive({ purchaseOrderId: order.id, lines: [{ variantId: rice, quantityReceived: "10" }] }),
        );
        return { rice, oil, order, receipt };
      }
      const invoice = (acme: string, body: object = {}) =>
        api("post", "/supplier-invoices", {
          supplierId: acme,
          invoiceNo: `si-${Math.random().toString(36).slice(2, 7)}`,
          invoiceDate: "2026-11-01",
          subtotal: 10000,
          ...body,
        });

      it("matches lines against what was ordered and accepted, without blocking the save", async () => {
        const acme = await supplier();
        const { order, receipt, oil } = await delivered(acme);
        const riceLine = receipt.items[0];
        const oilOrderLine = order.items.find((i: any) => i.variantId === oil);

        const res = ok(
          await invoice(acme, {
            invoiceNo: "si-0012",
            vat: 1200,
            lines: [
              { goodsReceiptItemId: riceLine.id, quantity: "10", unitCost: 2500 },
              { purchaseOrderItemId: oilOrderLine.id, quantity: "4", unitCost: 8000 },
              { description: "Delivery fee", quantity: "1", unitCost: 5000 },
            ],
          }),
          201,
        );
        expect(res.invoiceNo).to.equal("SI-0012");
        expect(res.items.map((i: any) => i.matchStatus)).to.deep.equal(["MATCHED", "QTY_MISMATCH", null]);
        expect(res).to.include({
          subtotal: 25000 + 32000 + 5000,
          vat: 1200,
          total: 63200,
          balance: 63200,
          mismatches: 1,
          status: "UNPAID",
        });
        // Net 30 from the invoice date.
        expect(res.dueDate.slice(0, 10)).to.equal("2026-12-01");

        const priced = ok(
          await invoice(acme, { lines: [{ goodsReceiptItemId: riceLine.id, quantity: "10", unitCost: 2600 }] }),
          201,
        );
        expect(priced.items[0].matchStatus).to.equal("PRICE_MISMATCH");

        expect((await invoice(acme, { invoiceNo: "SI-0012" })).status).to.equal(409);
      });

      it("pays in part and across invoices, keeps balances right, and voids", async () => {
        const acme = await supplier();
        const a = ok(await invoice(acme, { subtotal: 10000 }), 201);
        const b = ok(await invoice(acme, { subtotal: 5000 }), 201);

        const tooMuch = await api("post", "/supplier-payments", {
          supplierId: acme,
          method: "CASH",
          amount: 12000,
          allocations: [{ invoiceId: a.id, amount: 12000 }],
        });
        expect(tooMuch.status).to.equal(409);
        const unallocated = await api("post", "/supplier-payments", {
          supplierId: acme,
          method: "CASH",
          amount: 5000,
          allocations: [{ invoiceId: a.id, amount: 4000 }],
        });
        expect(unallocated.status).to.equal(400);

        const pay = ok(
          await api("post", "/supplier-payments", {
            supplierId: acme,
            method: "BANK_TRANSFER",
            reference: "BDO-1",
            amount: 9000,
            allocations: [
              { invoiceId: a.id, amount: 4000 },
              { invoiceId: b.id, amount: 5000 },
            ],
          }),
          201,
        );
        expect(pay.label).to.match(/^PAY-\d{6}$/);
        expect(ok(await api("get", `/supplier-invoices/${a.id}`))).to.include({
          status: "PARTIALLY_PAID",
          amountPaid: 4000,
          balance: 6000,
        });
        expect(ok(await api("get", `/supplier-invoices/${b.id}`))).to.include({ status: "PAID", balance: 0 });
        expect(ok(await api("get", `/suppliers/${acme}`)).purchasing).to.include({ owed: 6000, net: 6000 });

        expect((await api("post", `/supplier-invoices/${a.id}/void`, { reason: "Typo" })).status).to.equal(409);
        ok(await api("post", `/supplier-payments/${pay.id}/void`, { reason: "Bounced" }));
        expect(ok(await api("get", `/supplier-invoices/${a.id}`))).to.include({ status: "UNPAID", balance: 10000 });
        expect(ok(await api("get", `/supplier-invoices/${b.id}`))).to.include({ status: "UNPAID", balance: 5000 });
        expect((await api("post", `/supplier-payments/${pay.id}/void`, { reason: "again" })).status).to.equal(409);
        expect(ok(await api("post", `/supplier-invoices/${a.id}/void`, { reason: "Typo" })).status).to.equal("VOID");
      });

      it("never lets two payments at once use up the same balance", async () => {
        const acme = await supplier();
        const a = ok(await invoice(acme, { subtotal: 10000 }), 201);
        const pay = () =>
          api("post", "/supplier-payments", {
            supplierId: acme,
            method: "CASH",
            amount: 10000,
            allocations: [{ invoiceId: a.id, amount: 10000 }],
          });
        const results = await Promise.all([pay(), pay(), pay()]);
        expect(results.map((r) => r.status).sort()).to.deep.equal([201, 409, 409]);
        expect(ok(await api("get", `/supplier-invoices/${a.id}`))).to.include({ amountPaid: 10000, status: "PAID" });
      });

      it("lists what's overdue", async () => {
        const acme = await supplier("Acme", 0);
        ok(await invoice(acme, { invoiceDate: "2020-01-01" }), 201);
        ok(await invoice(acme, { invoiceDate: "2099-01-01" }), 201);
        const overdue = ok(await api("get", "/supplier-invoices?overdue=true"));
        expect(overdue.total).to.equal(1);
        expect(overdue.items[0].overdueDays).to.be.greaterThan(0);
      });
    });

    describe("purchase returns", () => {
      it("takes stock out for goods from stock, and not for rejected goods", async () => {
        const acme = await supplier();
        const rice = await item("Rice", "0");
        const receipt = ok(
          await receive({
            supplierId: acme,
            lines: [
              {
                variantId: rice,
                quantityReceived: "10",
                quantityRejected: "2",
                rejectionReason: "Torn",
                unitCost: 2500,
              },
            ],
          }),
        );
        expect(await onHand(rice)).to.equal("8");
        const line = receipt.items[0];

        const tooMany = await api(
          "post",
          "/purchase-returns",
          {
            goodsReceiptId: receipt.id,
            lines: [
              { variantId: rice, goodsReceiptItemId: line.id, fromStock: false, quantity: "3", reason: "DEFECTIVE" },
            ],
          },
          buyer(),
        );
        expect(tooMany.status).to.equal(400);

        const ret = ok(
          await api(
            "post",
            "/purchase-returns",
            {
              goodsReceiptId: receipt.id,
              lines: [
                { variantId: rice, goodsReceiptItemId: line.id, fromStock: false, quantity: "2", reason: "DEFECTIVE" },
                { variantId: rice, fromStock: true, quantity: "3", reason: "EXPIRED" },
              ],
            },
            buyer(),
          ),
          201,
        );
        expect(ret.label).to.match(/^PR-\d{6}$/);
        expect(ret.value).to.equal(5 * 2500);
        expect(await onHand(rice)).to.equal("8");

        const sent = ok(await api("post", `/purchase-returns/${ret.id}/send`, {}, buyer()));
        expect(sent.status).to.equal("SENT");
        expect(await onHand(rice)).to.equal("5"); // only the 3 from stock
        const out = ok(await api("get", "/inventory/movements?source=PURCHASE_RETURN"));
        expect(out.items.map((m: any) => [m.type, m.quantity])).to.deep.equal([["PURCHASE_RETURN", "-3"]]);

        // The 2 rejected are now spoken for.
        const again = await api(
          "post",
          "/purchase-returns",
          {
            goodsReceiptId: receipt.id,
            lines: [
              { variantId: rice, goodsReceiptItemId: line.id, fromStock: false, quantity: "1", reason: "DEFECTIVE" },
            ],
          },
          buyer(),
        );
        expect(again.status).to.equal(400);
      });

      it("settles with a credit on an invoice, a replacement receipt, or a refund", async () => {
        const acme = await supplier();
        const rice = await item("Rice", "20");
        const inv = ok(
          await api("post", "/supplier-invoices", {
            supplierId: acme,
            invoiceNo: "A-1",
            invoiceDate: "2026-11-01",
            subtotal: 50000,
          }),
          201,
        );
        const sentReturn = async () => {
          const r = ok(
            await api("post", "/purchase-returns", {
              supplierId: acme,
              lines: [{ variantId: rice, quantity: "2", unitCost: 2500, reason: "WRONG_ITEM" }],
            }),
            201,
          );
          return ok(await api("post", `/purchase-returns/${r.id}/send`));
        };

        const credit = await sentReturn();
        // Settling with money needs SUPPLIER_PAYMENTS.
        expect(
          (await api("post", `/purchase-returns/${credit.id}/settle`, { settlement: "CREDIT" }, buyer())).status,
        ).to.equal(403);
        const settled = ok(
          await api("post", `/purchase-returns/${credit.id}/settle`, { settlement: "CREDIT", invoiceId: inv.id }),
        );
        expect(settled).to.include({ status: "SETTLED", settlement: "CREDIT", creditAmount: 5000 });
        expect(ok(await api("get", `/supplier-invoices/${inv.id}`))).to.include({
          amountCredited: 5000,
          balance: 45000,
          status: "PARTIALLY_PAID",
        });

        const replaced = ok(
          await api(
            "post",
            `/purchase-returns/${(await sentReturn()).id}/settle`,
            { settlement: "REPLACEMENT" },
            buyer(),
          ),
        );
        expect(replaced.replacementReceipt.status).to.equal("DRAFT");
        const receipt = ok(await api("get", `/goods-receipts/${replaced.replacementReceipt.id}`));
        expect(receipt.items[0]).to.include({ quantityAccepted: "2" });
        expect(receipt.replacementFor.label).to.equal(replaced.label);

        const unapplied = await sentReturn();
        ok(await api("post", `/purchase-returns/${unapplied.id}/settle`, { settlement: "CREDIT", amount: 3000 }));
        expect(ok(await api("get", `/suppliers/${acme}`)).purchasing).to.include({
          owed: 45000,
          unappliedCredit: 3000,
          net: 42000,
        });
      });
    });

    describe("store preferences", () => {
      const prefs = (body: object) => api("patch", "/settings/preferences", body);
      afterEach(async () => {
        ok(await prefs({ defaultPaymentTermsDays: null, defaultReceivingLocationId: null, allowOverReceive: false }));
      });

      it("due dates a supplier without terms by the store's default, and keeps a supplier's own", async () => {
        ok(await prefs({ defaultPaymentTermsDays: 15 }));
        const none = await supplier("No Terms", null);
        const own = await supplier("Own Terms", 30);
        const bill = (supplierId: string) =>
          api("post", "/supplier-invoices", { supplierId, invoiceNo: "A1", invoiceDate: "2026-11-01", subtotal: 1000 });
        expect(ok(await bill(none), 201).dueDate).to.match(/^2026-11-16/);
        expect(ok(await bill(own), 201).dueDate).to.match(/^2026-12-01/);
      });

      it("sends orders and deliveries to the receiving location unless another is picked", async () => {
        const warehouse = ok(await api("post", "/locations", { name: "Back Warehouse", type: "WAREHOUSE" }), 201);
        ok(await prefs({ defaultReceivingLocationId: warehouse.id }));
        const acme = await supplier();
        const rice = await item("Rice", "0");
        const order = ok(
          await api("post", "/purchase-orders", { supplierId: acme, lines: [{ variantId: rice, quantity: "1" }] }),
          201,
        );
        expect(order.location.id).to.equal(warehouse.id);
        const delivery = ok(
          await api("post", "/goods-receipts", {
            supplierId: acme,
            lines: [{ variantId: rice, quantityReceived: "1" }],
          }),
          201,
        );
        expect(delivery.location.id).to.equal(warehouse.id);
        const picked = ok(
          await api("post", "/goods-receipts", {
            supplierId: acme,
            locationId: await main(),
            lines: [{ variantId: rice, quantityReceived: "1" }],
          }),
          201,
        );
        expect(picked.location.id).to.equal(await main());

        // Someone who doesn't work there gets their own location, as before.
        const theirs = ok(
          await api(
            "post",
            "/goods-receipts",
            { supplierId: acme, lines: [{ variantId: rice, quantityReceived: "1" }] },
            buyer(),
          ),
          201,
        );
        expect(theirs.location.id).to.equal(await main());
      });

      it("lets anyone confirm more than ordered when the store allows over-receiving", async () => {
        ok(await prefs({ allowOverReceive: true }));
        const acme = await supplier();
        const rice = await item("Rice", "0");
        const oil = await item("Oil", "0");
        const order = await sentOrder(acme, rice, oil);
        ok(await receive({ purchaseOrderId: order.id, lines: [{ variantId: rice, quantityReceived: "12" }] }, buyer()));
        expect(await onHand(rice)).to.equal("12");
      });
    });

    describe("purchase reports", () => {
      it("adds up the cycle, by supplier and product, and ages what's owed", async () => {
        const acme = await supplier("Acme");
        const best = await supplier("Best Foods");
        const rice = await item("Rice", "0");
        const oil = await item("Oil", "0");
        const order = await sentOrder(acme, rice, oil);
        ok(await receive({ purchaseOrderId: order.id, lines: [{ variantId: rice, quantityReceived: "10" }] }));
        ok(await receive({ supplierId: best, lines: [{ variantId: rice, quantityReceived: "10", unitCost: 3500 }] }));
        ok(
          await api("post", "/supplier-invoices", {
            supplierId: acme,
            invoiceNo: "OLD",
            invoiceDate: "2020-01-01",
            subtotal: 20000,
          }),
          201,
        );

        const summary = ok(await api("get", "/reports/purchasing/summary"));
        expect(summary.totals).to.include({ ordered: 57000, received: 25000 + 35000, invoiced: 0, paid: 0 });
        const blind = ok(await api("get", "/reports/purchasing/summary", undefined, looker()));
        expect(blind.rows.map((r: any) => r.key)).to.deep.equal(["ordered", "received", "returned"]);
        expect(blind.rows[0]).not.to.have.property("value");

        const bySupplier = ok(await api("get", "/reports/purchasing/by-supplier"));
        expect(bySupplier.rows.map((r: any) => [r.supplier, r.received])).to.deep.equal([
          ["Best Foods", 35000],
          ["Acme", 25000],
        ]);

        const byProduct = ok(await api("get", "/reports/purchasing/by-product"));
        const riceRow = byProduct.rows.find((r: any) => r.item === "Rice");
        expect(riceRow).to.include({ ordered: "10", received: "20", averageUnitCost: 3000 });

        const balances = ok(await api("get", "/reports/purchasing/balances"));
        expect(balances.rows).to.have.length(1);
        expect(balances.rows[0]).to.include({ supplier: "Acme", over90: 20000, owed: 20000 });

        const trend = ok(await api("get", "/reports/purchasing/trend"));
        expect(trend.totals).to.include({ ordered: 57000, received: 60000 });
      });
    });
  });
});
