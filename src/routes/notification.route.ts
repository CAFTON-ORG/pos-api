import express from "express";
import validSession from "../middleware/valid-session.middleware";
import NotificationCtrl from "../controllers/notification.controller";

// Mounted at /notifications. Everyone signed in reads their own feed; what's
// in it depends on their role and permissions (see NotificationRepo).
const router = express.Router();
router.use(validSession);

router.get("/", NotificationCtrl.list);
// Before /:id, so "read-all" isn't read as an id.
router.post("/read-all", NotificationCtrl.markAllRead);
router.post("/:id/read", NotificationCtrl.markRead);

export default router;
