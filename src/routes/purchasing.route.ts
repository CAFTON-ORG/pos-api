import express from "express";
import validSession from "../middleware/valid-session.middleware";
import requirePermission from "../middleware/require-permission.middleware";
import {
  GoodsReceiptCtrl,
  PurchaseOrderCtrl,
  PurchaseReturnCtrl,
  SupplierInvoiceCtrl,
  SupplierPaymentCtrl,
} from "../controllers/purchasing.controller";

// Purchasing. Seeing orders and receipts needs PURCHASING_VIEW, changing them
// PURCHASING_MANAGE; which ones someone sees also depends on where they work.
// Invoices and payments (what the store owes) need SUPPLIER_PAYMENTS.
const manage = requirePermission("PURCHASING_MANAGE");

/** Mounted at /purchase-orders. */
export const purchaseOrderRoute = express.Router();
purchaseOrderRoute.use(validSession, requirePermission("PURCHASING_VIEW"));
purchaseOrderRoute.get("/", PurchaseOrderCtrl.list);
purchaseOrderRoute.get("/:id", PurchaseOrderCtrl.get);
purchaseOrderRoute.post("/", manage, PurchaseOrderCtrl.create);
purchaseOrderRoute.patch("/:id", manage, PurchaseOrderCtrl.update);
purchaseOrderRoute.post("/:id/order", manage, PurchaseOrderCtrl.order);
purchaseOrderRoute.post("/:id/cancel", manage, PurchaseOrderCtrl.cancel);
purchaseOrderRoute.post("/:id/close", manage, PurchaseOrderCtrl.close);

/** Mounted at /goods-receipts. */
export const goodsReceiptRoute = express.Router();
goodsReceiptRoute.use(validSession, requirePermission("PURCHASING_VIEW"));
goodsReceiptRoute.get("/", GoodsReceiptCtrl.list);
goodsReceiptRoute.get("/:id", GoodsReceiptCtrl.get);
goodsReceiptRoute.post("/", manage, GoodsReceiptCtrl.create);
goodsReceiptRoute.patch("/:id", manage, GoodsReceiptCtrl.update);
goodsReceiptRoute.post("/:id/confirm", manage, GoodsReceiptCtrl.confirm);
goodsReceiptRoute.post("/:id/cancel", manage, GoodsReceiptCtrl.cancel);

/** Mounted at /supplier-invoices. */
export const supplierInvoiceRoute = express.Router();
supplierInvoiceRoute.use(validSession, requirePermission("SUPPLIER_PAYMENTS"));
supplierInvoiceRoute.get("/", SupplierInvoiceCtrl.list);
supplierInvoiceRoute.get("/:id", SupplierInvoiceCtrl.get);
supplierInvoiceRoute.post("/", SupplierInvoiceCtrl.create);
supplierInvoiceRoute.patch("/:id", SupplierInvoiceCtrl.update);
supplierInvoiceRoute.post("/:id/void", SupplierInvoiceCtrl.void);

/** Mounted at /supplier-payments. */
export const supplierPaymentRoute = express.Router();
supplierPaymentRoute.use(validSession, requirePermission("SUPPLIER_PAYMENTS"));
supplierPaymentRoute.get("/", SupplierPaymentCtrl.list);
supplierPaymentRoute.get("/:id", SupplierPaymentCtrl.get);
supplierPaymentRoute.post("/", SupplierPaymentCtrl.create);
supplierPaymentRoute.post("/:id/void", SupplierPaymentCtrl.void);

/** Mounted at /purchase-returns. All of it needs PURCHASING_MANAGE; a credit or refund also SUPPLIER_PAYMENTS (checked when settling). */
export const purchaseReturnRoute = express.Router();
purchaseReturnRoute.use(validSession, manage);
purchaseReturnRoute.get("/", PurchaseReturnCtrl.list);
purchaseReturnRoute.get("/:id", PurchaseReturnCtrl.get);
purchaseReturnRoute.post("/", PurchaseReturnCtrl.create);
purchaseReturnRoute.patch("/:id", PurchaseReturnCtrl.update);
purchaseReturnRoute.post("/:id/send", PurchaseReturnCtrl.send);
purchaseReturnRoute.post("/:id/settle", PurchaseReturnCtrl.settle);
purchaseReturnRoute.post("/:id/cancel", PurchaseReturnCtrl.cancel);
