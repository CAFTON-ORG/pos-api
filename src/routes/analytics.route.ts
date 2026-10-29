import express from "express";
import validSession from "../middleware/valid-session.middleware";
import AnalyticsCtrl from "../controllers/analytics.controller";

// Anyone signed in: admins see the store (or their own sales), employees their own.
const router = express.Router();
router.use(validSession);

router.get("/sales", AnalyticsCtrl.sales);

export default router;
