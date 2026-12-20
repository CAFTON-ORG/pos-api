import express from "express";
import PlatformAdminCtrl from "../controllers/platform-admin.controller";
import requirePlatformAdmin from "../middleware/platform-admin.middleware";

// The pos-admin app (platform admins, not businesses). Sign-in only: there is
// no sign-up or password reset; the one account comes from
// `yarn db:seed:platform-admin`.
const router = express.Router();

router.post("/auth/login", PlatformAdminCtrl.login);

router.use(requirePlatformAdmin);

router.post("/auth/logout", PlatformAdminCtrl.logout);
router.get("/me", PlatformAdminCtrl.me);
router.get("/stats", PlatformAdminCtrl.stats);

router.get("/users", PlatformAdminCtrl.listUsers);
router.get("/users/:id", PlatformAdminCtrl.getUser);
router.post("/users/:id/block", PlatformAdminCtrl.blockUser);
router.post("/users/:id/unblock", PlatformAdminCtrl.unblockUser);
router.delete("/users/:id", PlatformAdminCtrl.deleteUser);

router.get("/businesses", PlatformAdminCtrl.listBusinesses);

router.get("/business-requests", PlatformAdminCtrl.listRequests);
router.post("/business-requests/:id/approve", PlatformAdminCtrl.approveRequest);
router.post("/business-requests/:id/reject", PlatformAdminCtrl.rejectRequest);

export default router;
