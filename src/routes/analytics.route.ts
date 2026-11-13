import express from "express";
import validSession from "../middleware/valid-session.middleware";
import AnalyticsCtrl from "../controllers/analytics.controller";

// Anyone signed in: admins see the store (or their own sales), employees their own.
// What else the overview shows depends on their permissions (see AnalyticsService).
const router = express.Router();
router.use(validSession);

router.get("/sales", AnalyticsCtrl.sales);
router.get("/overview", AnalyticsCtrl.overview);

export default router;
