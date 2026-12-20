import express from "express";
import authRoute from "./auth.route";
import adminRoute from "./admin.route";
import platformRoute from "./platform.route";
import contactRoute from "./contact.route";
import businessRoute from "./business.route";
import meRoute from "./me.route";
import { categoryRoute, modifierGroupRoute, productRoute, unitRoute } from "./catalog.route";
import inventoryRoute from "./inventory.route";
import settingsRoute from "./settings.route";
import uploadRoute from "./upload.route";
import saleRoute from "./sale.route";
import analyticsRoute from "./analytics.route";
import locationRoute from "./location.route";
import supplierRoute from "./supplier.route";
import customerRoute from "./customer.route";
import notificationRoute from "./notification.route";
import transferRoute from "./transfer.route";
import reportRoute from "./report.route";
import {
  goodsReceiptRoute,
  purchaseOrderRoute,
  purchaseReturnRoute,
  supplierInvoiceRoute,
  supplierPaymentRoute,
} from "./purchasing.route";

const router = express.Router();

router.get("/v1", (_, res) => {
  res.json({
    message: "Welcome to my API",
  });
});

router.use("/auth", authRoute);
router.use("/businesses", businessRoute);
router.use("/me", meRoute);
router.use("/admin", adminRoute);
router.use("/platform", platformRoute);
router.use("/contact", contactRoute);
router.use("/units", unitRoute);
router.use("/categories", categoryRoute);
router.use("/products", productRoute);
router.use("/modifier-groups", modifierGroupRoute);
router.use("/inventory", inventoryRoute);
router.use("/settings", settingsRoute);
router.use("/uploads", uploadRoute);
router.use("/sales", saleRoute);
router.use("/analytics", analyticsRoute);
router.use("/locations", locationRoute);
router.use("/suppliers", supplierRoute);
router.use("/customers", customerRoute);
router.use("/notifications", notificationRoute);
router.use("/transfers", transferRoute);
router.use("/reports", reportRoute);
router.use("/purchase-orders", purchaseOrderRoute);
router.use("/goods-receipts", goodsReceiptRoute);
router.use("/supplier-invoices", supplierInvoiceRoute);
router.use("/supplier-payments", supplierPaymentRoute);
router.use("/purchase-returns", purchaseReturnRoute);

export default router;
