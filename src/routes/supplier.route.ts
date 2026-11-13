import express from "express";
import validSession from "../middleware/valid-session.middleware";
import requirePermission from "../middleware/require-permission.middleware";
import SupplierCtrl from "../controllers/supplier.controller";

// Mounted at /suppliers. Seeing suppliers needs PURCHASING_VIEW; changing them PURCHASING_MANAGE.
const router = express.Router();
router.use(validSession, requirePermission("PURCHASING_VIEW"));

router.get("/", SupplierCtrl.list);
router.get("/:id", SupplierCtrl.get);
router.post("/", requirePermission("PURCHASING_MANAGE"), SupplierCtrl.create);
router.patch("/:id", requirePermission("PURCHASING_MANAGE"), SupplierCtrl.update);
router.post("/:id/archive", requirePermission("PURCHASING_MANAGE"), SupplierCtrl.archive);
router.post("/:id/restore", requirePermission("PURCHASING_MANAGE"), SupplierCtrl.restore);

export default router;
