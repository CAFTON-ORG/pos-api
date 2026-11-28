import express from "express";
import validSession from "../middleware/valid-session.middleware";
import requireRole from "../middleware/require-role.middleware";
import EmployeeCtrl from "../controllers/employee.controller";

const router = express.Router();

// Admins only — this is the real authorization check (the web app may also
// hide admin screens, but this is what actually enforces it).
router.use(validSession, requireRole("ADMIN"));

router.get("/employees", EmployeeCtrl.list);
router.get("/employees/counts", EmployeeCtrl.counts);
router.get("/employees/:id", EmployeeCtrl.get);
router.post("/employees", EmployeeCtrl.invite);
router.patch("/employees/:id", EmployeeCtrl.update);
router.post("/employees/:id/resend-invite", EmployeeCtrl.resendInvite);
router.post("/employees/:id/disable", EmployeeCtrl.disable);
router.post("/employees/:id/enable", EmployeeCtrl.enable);
router.delete("/employees/:id/sessions", EmployeeCtrl.forceSignOut);
router.delete("/employees/:id", EmployeeCtrl.remove);

export default router;
