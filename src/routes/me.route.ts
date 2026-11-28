import express from "express";
import BusinessCtrl from "../controllers/business.controller";
import { validAccountSession } from "../middleware/valid-session.middleware";

// The signed-in person's own things, with or without a business (pos-api#59).
const router = express.Router();

router.use(validAccountSession);

router.get("/invitations", BusinessCtrl.invitations);
router.post("/invitations/:membershipId/accept", BusinessCtrl.acceptInvitation);
router.post("/invitations/:membershipId/decline", BusinessCtrl.declineInvitation);

export default router;
