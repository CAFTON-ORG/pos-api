const escapeHtml = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export default class EmailTemplates {
  static employeeInvite(name: string, link: string, ttlHours: number): string {
    return `
      <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto;">
        <div style="background: #0b6b63; color: #fff; padding: 24px; text-align: center;">
          <h1 style="margin: 0; font-size: 20px;">You've been added to Cafton POS</h1>
        </div>
        <div style="padding: 24px; color: #111;">
          <p>Hi ${escapeHtml(name)}, an admin created a POS account for you.</p>
          <p>Set your password to start using it:</p>
          <p style="text-align: center; margin: 24px 0;">
            <a href="${escapeHtml(link)}" style="background: #0b6b63; color: #fff; padding: 12px 20px; text-decoration: none; border-radius: 6px;">Set my password</a>
          </p>
          <p style="color: #555; font-size: 13px;">You can also sign in with Google if this email is your Google account. This link expires in ${ttlHours} hours.</p>
        </div>
      </div>
    `;
  }

  static resetPasswordOtp(otp: string): string {
    return `
      <div style="font-family: sans-serif; max-width: 480px; margin: 0 auto;">
        <div style="background: #111827; color: #fff; padding: 24px; text-align: center;">
          <h1 style="margin: 0; font-size: 20px;">Reset your password</h1>
        </div>
        <div style="padding: 24px; color: #111;">
          <p>Use the code below to reset your Cafton POS password. It expires in 10 minutes.</p>
          <p style="font-size: 32px; font-weight: bold; letter-spacing: 8px; text-align: center;">${otp}</p>
          <div style="margin-top: 16px; padding: 12px 16px; background: #fef2f2; border: 1px solid #fecaca; color: #991b1b;">
            Didn't request this? You can safely ignore this email. Your password will not change.
          </div>
        </div>
      </div>
    `;
  }
}
