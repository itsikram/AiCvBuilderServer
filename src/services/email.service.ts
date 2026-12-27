import { config } from "../config/index.js";
import { integrations } from "./settings.service.js";
import { deliver, mailProvider, mailWorks, missingMailSetup } from "./mailer.js";
import { ApiError } from "../utils/ApiError.js";

export const escapeHtml = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Whether email can be sent now. sendEmail() only logs while it isn't set up, so ask first when someone is waiting for the message. */
export const emailWorks = async (): Promise<boolean> => mailWorks(await integrations.email());

// Email settings come from Admin -> Settings (env fallback), so they are read per email
export const sendEmail = async (
  to: string,
  subject: string,
  html: string,
  options: { replyTo?: string } = {}
): Promise<boolean> => {
  const settings = await integrations.email();
  if (missingMailSetup(settings)) {
    console.log(`[Email Dev] To: ${to} | Subject: ${subject}`);
    return true;
  }
  try {
    await deliver(settings, { to, subject, html, replyTo: options.replyTo });
  } catch (error) {
    console.error(`Email to ${to} failed: ${(error as Error).message}`);
    throw error;
  }
  return true;
};

/**
 * Sends a test message for Admin -> Settings. Unlike sendEmail() it fails when email isn't set
 * up (instead of only logging), and reports the mail server's error so the admin can fix it.
 */
export const sendTestEmail = async (to: string, requestedBy: string) => {
  const settings = await integrations.email();
  const missing = missingMailSetup(settings);
  if (missing) {
    throw new ApiError(400, `Email isn't set up yet: ${missing} is missing. Fill it in under Email, save, then send a test.`);
  }
  const provider = mailProvider(settings) === "resend" ? "Resend" : `SMTP (${settings.host})`;
  try {
    const delivery = await deliver(settings, {
      to,
      subject: `Test email from ${config.app.name}`,
      html: `
      <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
        <h2>Your email settings work</h2>
        <p>This test was sent from Admin &rarr; Settings by ${escapeHtml(requestedBy)}.</p>
        <p style="color: #666; font-size: 14px;">
          Sent with: ${escapeHtml(provider)}<br />
          Sent: ${new Date().toUTCString()}
        </p>
      </div>
      `,
    });
    return { to, ...delivery };
  } catch (error) {
    // 422: the saved settings don't work, and proxies leave 4xx replies alone
    throw new ApiError(422, `The test email could not be sent with ${provider}. ${(error as Error).message}`);
  }
};

export const sendVerificationEmail = async (
  email: string,
  name: string,
  token: string
): Promise<void> => {
  const verifyUrl = `${config.clientUrl}/verify-email?token=${token}`;
  await sendEmail(
    email,
    `Verify your ${config.app.name} account`,
    `
    <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
      <h2>Welcome to ${config.app.name}, ${escapeHtml(name)}!</h2>
      <p>Please verify your email address to get started building your professional resume.</p>
      <a href="${verifyUrl}" style="display: inline-block; background: #2563eb; color: white; padding: 12px 24px; text-decoration: none; border-radius: 8px; margin: 16px 0;">
        Verify Email
      </a>
      <p style="color: #666; font-size: 14px;">This link expires in 24 hours.</p>
    </div>
    `
  );
};

export const sendPasswordResetEmail = async (
  email: string,
  name: string,
  token: string
): Promise<void> => {
  const resetUrl = `${config.clientUrl}/reset-password?token=${token}`;
  await sendEmail(
    email,
    `Reset your ${config.app.name} password`,
    `
    <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
      <h2>Password Reset</h2>
      <p>Hi ${escapeHtml(name)}, click below to reset your password. Link expires in 1 hour.</p>
      <a href="${resetUrl}" style="display: inline-block; background: #2563eb; color: white; padding: 12px 24px; text-decoration: none; border-radius: 8px;">
        Reset Password
      </a>
    </div>
    `
  );
};
