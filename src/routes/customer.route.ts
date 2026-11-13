import express from "express";
import validSession from "../middleware/valid-session.middleware";
import requirePermission from "../middleware/require-permission.middleware";
import CustomerCtrl from "../controllers/customer.controller";

// Mounted at /customers. Anyone signed in can look customers up and quick-add
// one at the register (name and phone; see CustomerService.create). Editing
// and archiving need CUSTOMERS_MANAGE.
const router = express.Router();
router.use(validSession);

router.get("/", CustomerCtrl.list);
router.get("/:id", CustomerCtrl.get);
router.post("/", CustomerCtrl.create);
router.patch("/:id", requirePermission("CUSTOMERS_MANAGE"), CustomerCtrl.update);
router.post("/:id/archive", requirePermission("CUSTOMERS_MANAGE"), CustomerCtrl.archive);
router.post("/:id/restore", requirePermission("CUSTOMERS_MANAGE"), CustomerCtrl.restore);

export default router;
