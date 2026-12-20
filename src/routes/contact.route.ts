import express from "express";
import ContactCtrl from "../controllers/contact.controller";

/** Public: the contact form, for anyone, signed in or not. */
const router = express.Router();

router.post("/", ContactCtrl.send);

export default router;
