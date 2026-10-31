import express from "express";
import validSession from "../middleware/valid-session.middleware";
import requireRole from "../middleware/require-role.middleware";
import UploadCtrl from "../controllers/upload.controller";

// Presigned upload URLs. Only admins edit products and the store's details, so only they upload images.
const router = express.Router();
router.use(validSession, requireRole("ADMIN"));

router.post("/product-image", UploadCtrl.productImage);
router.post("/store-logo", UploadCtrl.storeLogo);

export default router;
