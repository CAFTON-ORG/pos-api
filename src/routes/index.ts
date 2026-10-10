import express from "express";
import authRoute from "./auth.route";
import adminRoute from "./admin.route";

const router = express.Router();

router.get("/v1", (_, res) => {
  res.json({
    message: "Welcome to my API",
  });
});

router.use("/auth", authRoute);
router.use("/admin", adminRoute);

export default router;
