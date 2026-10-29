import express from "express";
import validSession from "../middleware/valid-session.middleware";
import requireRole from "../middleware/require-role.middleware";
import UploadCtrl from "../controllers/upload.controller";

// Presigned upload URLs. Only admins edit products, so only they upload photos.
const router = express.Router();
router.use(validSession, requireRole("ADMIN"));

router.post("/product-image", UploadCtrl.productImage);

export default router;
