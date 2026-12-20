const escapeHtml = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * The Content-ID of the Cafton logo, attached inline to every email by the
 * mailer (utils/mailer.ts). Email clients block SVG and data: images, and a
 * linked image depends on the web app being up, so the PNG travels with the
 * email.
 */
export const LOGO_CID = "cafton-logo";

// Black and white only, with greys for what's secondary.
const INK = "#0a0a0a";
const MUTED = "#525252";
const FAINT = "#737373";
const LINE = "#e5e5e5";
const SOFT = "#f5f5f5";
const FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace";

/**
 * Every email's frame: a white header with the logo and "Cafton POS",
 * the message on white, and a short footer. Tables and inline styles, so it
 * renders the same in Gmail, Outlook and phone mail apps. `preheader` is the
 * preview line inbox lists show next to the subject.
 */
function layout({ preheader, title, body }: { preheader: string; title: string; body: string }) {
  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light only" />
    <title>${escapeHtml(title)}</title>
  </head>
  <body style="margin: 0; padding: 0; background: ${SOFT}; font-family: ${FONT}; color: ${INK};">
    <div style="display: none; max-height: 0; overflow: hidden; opacity: 0;">${escapeHtml(preheader)}</div>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background: ${SOFT};">
      <tr>
        <td align="center" style="padding: 32px 16px;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width: 520px; background: #ffffff; border: 1px solid ${LINE}; border-radius: 12px; overflow: hidden;">
            <tr>
              <td style="background: #ffffff; padding: 22px 28px; border-bottom: 1px solid ${LINE};">
                <table role="presentation" cellpadding="0" cellspacing="0">
                  <tr>
                    <td style="vertical-align: middle;">
                      <img src="cid:${LOGO_CID}" width="40" height="40" alt="Cafton POS" style="display: block; border: 0; border-radius: 9px;" />
                    </td>
                    <td style="vertical-align: middle; padding-left: 12px; font-size: 18px; font-weight: 600; color: ${INK}; letter-spacing: -0.2px;">
                      Cafton POS
                    </td>
                  </tr>
                </table>
              </td>
            </tr>
            <tr>
              <td style="padding: 32px 28px 8px;">
                <h1 style="margin: 0 0 16px; font-size: 22px; line-height: 1.3; font-weight: 600; color: ${INK}; letter-spacing: -0.3px;">${escapeHtml(title)}</h1>
                ${body}
              </td>
            </tr>
            <tr>
              <td style="padding: 24px 28px 28px;">
                <p style="margin: 0; padding-top: 20px; border-top: 1px solid ${LINE}; font-size: 12px; line-height: 1.5; color: ${FAINT};">
                  Cafton POS · Point of sale<br />
                  You're getting this because of an action on your Cafton POS account.
                </p>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
}

const paragraph = (html: string, color = INK) =>
  `<p style="margin: 0 0 16px; font-size: 15px; line-height: 1.6; color: ${color};">${html}</p>`;

const note = (html: string) => paragraph(html, MUTED).replace("font-size: 15px", "font-size: 13px");

/** A black button that's still a plain link where buttons don't render. */
function button(label: string, link: string) {
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin: 8px 0 24px;">
  <tr>
    <td style="background: ${INK}; border-radius: 8px;">
      <a href="${escapeHtml(link)}" style="display: inline-block; padding: 12px 22px; font-size: 15px; font-weight: 600; color: #ffffff; text-decoration: none; border-radius: 8px;">${escapeHtml(label)}</a>
    </td>
  </tr>
</table>`;
}

/** The link spelled out, for when the button can't be clicked. */
const fallbackLink = (link: string) =>
  note(
    `Button not working? Copy this link into your browser:<br /><a href="${escapeHtml(link)}" style="color: ${INK}; word-break: break-all;">${escapeHtml(link)}</a>`,
  );

/** A 6-digit code, large and spaced, in a bordered box. */
function code(otp: string) {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin: 8px 0 24px;">
  <tr>
    <td align="center" style="padding: 18px; border: 1px solid ${INK}; border-radius: 10px; background: ${SOFT};">
      <span style="font-family: ${MONO}; font-size: 32px; font-weight: 700; letter-spacing: 10px; color: ${INK};">${escapeHtml(otp)}</span>
    </td>
  </tr>
</table>`;
}

export default class EmailTemplates {
  /** A new person invited to a business: they set a password (or use Google) to join. */
  static employeeInvite(name: string, businessName: string, link: string, ttlHours: number): string {
    return layout({
      preheader: `${businessName} added you to their team on Cafton POS.`,
      title: `Join ${businessName} on Cafton POS`,
      body: [
        paragraph(`Hi ${escapeHtml(name)},`),
        paragraph(
          `<strong>${escapeHtml(businessName)}</strong> added you to their team. Set a password to start using Cafton POS.`,
        ),
        button("Set my password", link),
        note(
          `You can also sign in with Google if this email is your Google account. This link expires in ${ttlHours} hours.`,
        ),
        fallbackLink(link),
      ].join("\n"),
    });
  }

  /** An existing account invited to another business: they accept after signing in. */
  static joinBusiness(name: string, businessName: string, link: string): string {
    return layout({
      preheader: `${businessName} invited you to their team.`,
      title: `Join ${businessName}`,
      body: [
        paragraph(`Hi ${escapeHtml(name)},`),
        paragraph(
          `<strong>${escapeHtml(businessName)}</strong> added you to their team. Sign in with your Cafton POS account to accept.`,
        ),
        button("See my invitations", link),
        note("Your other businesses stay as they are. You can switch between them at any time."),
      ].join("\n"),
    });
  }

  static signUpOtp(otp: string): string {
    return layout({
      preheader: `Your code is ${otp}. It expires in 10 minutes.`,
      title: "Confirm your email",
      body: [
        paragraph("Use this code to finish creating your Cafton POS account. It expires in 10 minutes."),
        code(otp),
        note("Didn't try to sign up? You can safely ignore this email."),
      ].join("\n"),
    });
  }

  /** Someone tried to sign up with an email that already has an account: sent instead of a code. */
  static accountExists(signInLink: string, resetLink: string): string {
    return layout({
      preheader: "This email already has a Cafton POS account.",
      title: "You already have an account",
      body: [
        paragraph(
          "Someone (hopefully you) tried to sign up for Cafton POS with this email, but it already has an account.",
        ),
        button("Sign in", signInLink),
        note(
          `Forgotten your password? <a href="${escapeHtml(resetLink)}" style="color: ${INK};">Reset it</a>. Didn't try to sign up? You can safely ignore this email.`,
        ),
      ].join("\n"),
    });
  }

  /** A message from pos-web's contact form, to Cafton. Replying answers the person who wrote. */
  static contactMessage(input: { name: string; email: string; topic: string; message: string }): string {
    return layout({
      preheader: `${input.topic} from ${input.name}`,
      title: input.topic,
      body: [
        paragraph(`From <strong>${escapeHtml(input.name)}</strong> (${escapeHtml(input.email)})`, MUTED),
        paragraph(escapeHtml(input.message).replace(/\r?\n/g, "<br>")),
        note("Sent from the contact form. Reply to this email to answer them."),
      ].join("\n"),
    });
  }

  /** A request for another business was approved: it's ready to use. */
  static businessRequestApproved(name: string, businessName: string, link: string): string {
    return layout({
      preheader: `${businessName} is ready on Cafton POS.`,
      title: `${businessName} is approved`,
      body: [
        paragraph(`Hi ${escapeHtml(name)},`),
        paragraph(
          `Your request for <strong>${escapeHtml(businessName)}</strong> was approved. It's ready: switch to it from your businesses.`,
        ),
        button("Open my businesses", link),
      ].join("\n"),
    });
  }

  /** A request for another business was turned down, with the reason when one was given. */
  static businessRequestRejected(name: string, businessName: string, reason: string | null): string {
    return layout({
      preheader: `Your request for ${businessName} wasn't approved.`,
      title: "Business request not approved",
      body: [
        paragraph(`Hi ${escapeHtml(name)},`),
        paragraph(`Your request to create <strong>${escapeHtml(businessName)}</strong> wasn't approved.`),
        ...(reason ? [paragraph(`Reason: ${escapeHtml(reason)}`, MUTED)] : []),
        note("Your other businesses aren't affected. Reply to this email if you have questions."),
      ].join("\n"),
    });
  }

  static resetPasswordOtp(otp: string): string {
    return layout({
      preheader: `Your code is ${otp}. It expires in 10 minutes.`,
      title: "Reset your password",
      body: [
        paragraph("Use this code to reset your Cafton POS password. It expires in 10 minutes."),
        code(otp),
        note("Didn't ask for this? You can safely ignore this email. Your password won't change."),
      ].join("\n"),
    });
  }
}
