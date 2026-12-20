import { Request, Response } from "express";
import Joi from "joi";
import { contactEmail } from "../config";
import EmailTemplates from "../utils/email-templates.util";
import logger from "../utils/logger";
import { sendEmail } from "../utils/mailer";

/** What a message is about: the form's choices, and the subject line Cafton sees. */
export const CONTACT_TOPICS = {
  question: "A question about Cafton POS",
  help: "Help with the app",
  privacy: "Privacy or my data",
  business: "Business or partnership",
  other: "Something else",
} as const;

const schema = Joi.object({
  name: Joi.string().trim().min(1).max(100).required(),
  email: Joi.string().trim().email().max(254).required(),
  topic: Joi.string()
    .valid(...Object.keys(CONTACT_TOPICS))
    .required(),
  message: Joi.string().trim().min(10).max(5000).required().messages({
    "string.min": "Tell us a little more: at least 10 characters.",
  }),
  // A field people never see: only bots fill it in.
  website: Joi.string().allow("").max(200),
});

export default class ContactCtrl {
  /**
   * The public contact form (pos-web /contact): emails the message to
   * CONTACT_EMAIL with Reply-To set to the sender, so answering is just a
   * reply. Nothing is stored. Rate-limited in app.ts (contactLimiter).
   */
  static async send(req: Request, res: Response) {
    const { error, value } = schema.validate(req.body ?? {}, { stripUnknown: true });
    if (error) return res.status(400).json({ message: error.message });

    // A bot filled the hidden field: answer as if it worked, send nothing.
    if (value.website) return res.json({ message: "Thanks, your message is on its way." });

    const to = contactEmail();
    if (!to) {
      return res.status(503).json({ message: "The contact form isn't available right now. Please try again later." });
    }

    const topic = CONTACT_TOPICS[value.topic as keyof typeof CONTACT_TOPICS];
    try {
      await sendEmail({
        to,
        replyTo: value.email,
        subject: `${topic} · ${value.name}`,
        html: EmailTemplates.contactMessage({ name: value.name, email: value.email, topic, message: value.message }),
      });
    } catch (err) {
      logger.error(`[contact] couldn't send a message: ${err}`);
      return res.status(502).json({ message: "We couldn't send your message. Try again in a few minutes." });
    }
    return res.json({ message: "Thanks, your message is on its way." });
  }
}
