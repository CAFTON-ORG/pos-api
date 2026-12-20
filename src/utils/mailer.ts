import path from "path";
import { SendMailOptions, createTransport } from "nodemailer";
import { LOGO_CID } from "./email-templates.util";
import {
  MAILER_EMAIL,
  MAILER_FROM_NAME,
  MAILER_PASSWORD,
  MAILER_TRANSPORT_HOST,
  MAILER_TRANSPORT_PORT,
  MAILER_TRANSPORT_SECURE,
} from "../config";

// assets/ sits beside src/ (and beside dist/ in the image): two levels up from utils/ either way.
const LOGO_PATH = path.join(__dirname, "../../assets/email/cafton-logo.png");

export async function sendEmail({
  to,
  subject,
  text,
  html,
  replyTo,
}: {
  to: string;
  subject: string;
  text?: string;
  html?: string;
  /** Where a reply goes, when it isn't the sender (the contact form: the person who wrote). */
  replyTo?: string;
}): Promise<string> {
  const transporter = createTransport({
    host: MAILER_TRANSPORT_HOST,
    port: MAILER_TRANSPORT_PORT,
    secure: MAILER_TRANSPORT_SECURE,
    auth: {
      user: MAILER_EMAIL,
      pass: MAILER_PASSWORD,
    },
  });

  const mailOptions: SendMailOptions = {
    from: `${MAILER_FROM_NAME} <${MAILER_EMAIL}>`,
    to,
    subject,
    ...(replyTo && { replyTo }),
  };

  if (text) {
    mailOptions.text = text;
  }

  if (html) {
    mailOptions.html = html;
    // The logo travels with the email (see LOGO_CID in email-templates.util.ts).
    if (html.includes(`cid:${LOGO_CID}`)) {
      mailOptions.attachments = [
        { filename: "cafton-logo.png", path: LOGO_PATH, cid: LOGO_CID, contentDisposition: "inline" },
      ];
    }
  }

  await transporter.sendMail(mailOptions);
  return "Email sent successfully";
}
