import crypto from "crypto";
import { OAuth2Client, TokenPayload } from "google-auth-library";
import { Response } from "express";
import { prisma } from "../config/database.js";
import { User, comparePassword, hashPassword, serializeUser, subscriptionOf, usageOf } from "../models/User.js";
import { config } from "../config/index.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { ApiError } from "../utils/ApiError.js";
import { generateAccessToken, generateRefreshToken } from "../utils/tokens.js";
import { AuthRequest } from "../middleware/auth.middleware.js";
import { emailWorks, sendVerificationEmail, sendPasswordResetEmail } from "../services/email.service.js";
import { trackEvent } from "../services/analytics.service.js";
import { recordActivity } from "../services/activity.service.js";
import { announceNewUser } from "../services/notification.service.js";
import { referralRewardRule } from "../services/rewards.service.js";
import { bonusAiAvailable } from "../services/subscription.service.js";
import { uploadBuffer } from "../services/cloudinary.service.js";
import { normalizeLanguage } from "../utils/language.js";
import { qualifiesForAutoAdmin } from "../utils/autoAdmin.js";
import { integrations } from "../services/settings.service.js";

// GOOGLE_CLIENT_ID is set in Admin -> Settings (env fallback); the client follows changes
let googleClient: { clientId: string; client: OAuth2Client } | null = null;
const getGoogleClient = async () => {
  const { clientId } = await integrations.google();
  if (!clientId) return null;
  if (googleClient?.clientId !== clientId) googleClient = { clientId, client: new OAuth2Client(clientId) };
  return googleClient;
};

// clearCookie only matches when these options equal the ones the cookie was set with
const refreshCookieOptions = {
  httpOnly: true,
  secure: config.env === "production" || config.cookieSameSite === "none",
  sameSite: config.cookieSameSite,
  domain: config.cookieDomain,
};

const normalizeEmail = (email: unknown) => String(email ?? "").trim().toLowerCase();

const promoteAutoAdmin = async (user: User) => {
  if (!qualifiesForAutoAdmin(user, config.autoAdminEmails)) return user;
  console.log(`Auto-admin: promoted ${user.email}`);
  return prisma.user.update({ where: { id: user.id }, data: { role: "admin" } });
};

const sendTokens = async (res: Response, current: User, extra: { isNewUser?: boolean } = {}) => {
  const user = await promoteAutoAdmin(current);
  const payload = {
    userId: user.id,
    email: user.email,
    role: user.role,
  };
  const accessToken = generateAccessToken(payload);
  const refreshToken = generateRefreshToken(payload);

  res.cookie("refreshToken", refreshToken, {
    ...refreshCookieOptions,
    maxAge: 30 * 24 * 60 * 60 * 1000,
  });

  return res.json({
    success: true,
    data: {
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        language: normalizeLanguage(user.language),
        theme: user.theme,
        avatar: user.avatar ?? undefined,
        isEmailVerified: user.isEmailVerified,
        subscription: subscriptionOf(user),
        referralCode: user.referralCode,
      },
      accessToken,
      ...extra,
    },
  });
};

const uploadProfilePicture = async (file?: Express.Multer.File) => {
  if (!file) return undefined;

  const uploaded = await uploadBuffer(file.buffer, "aicvbuilderbd/profile-pictures", "image", {
    transformation: [{ width: 800, height: 800, crop: "limit" }],
  });

  if (!uploaded) {
    throw new ApiError(500, "Profile picture upload failed");
  }

  return uploaded.url;
};

const newReferralCode = () => `CV${crypto.randomBytes(4).toString("hex").toUpperCase()}`;

/** The id of the user who owns an invite code, or undefined for an empty or unknown code. */
const findReferrer = async (referralCode: unknown) => {
  if (!referralCode) return undefined;
  const referrer = await prisma.user.findUnique({ where: { referralCode: String(referralCode).trim().toUpperCase() } });
  return referrer?.id;
};

/** Counted only once the new account exists, so a failed sign-up does not count as an invite. */
const countReferral = async (referrerId: string | undefined) => {
  if (referrerId) await prisma.user.update({ where: { id: referrerId }, data: { referralCount: { increment: 1 } } });
};

export const register = asyncHandler(async (req: AuthRequest, res: Response) => {
  const { name, password, referralCode, language } = req.body;
  const email = normalizeEmail(req.body.email);

  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) throw new ApiError(409, "Email already registered");

  const verificationToken = crypto.randomBytes(32).toString("hex");
  const avatar = await uploadProfilePicture(req.file);

  const referredById = await findReferrer(referralCode);

  const user = await prisma.user.create({
    data: {
      name: String(name).trim(),
      email,
      password: await hashPassword(password),
      avatar,
      language: normalizeLanguage(language || "en"),
      referralCode: newReferralCode(),
      referredById,
      emailVerificationToken: crypto.createHash("sha256").update(verificationToken).digest("hex"),
      emailVerificationExpires: new Date(Date.now() + 24 * 60 * 60 * 1000),
    },
  });

  await countReferral(referredById);
  announceNewUser(req, user, "email", Boolean(referredById));
  // The account already exists, so a slow or failed email must not hold up or fail the sign-up
  void sendVerificationEmail(email, name, verificationToken).catch(() => undefined);
  await trackEvent("newUsers");

  await sendTokens(res, user);
});

export const login = asyncHandler(async (req: AuthRequest, res: Response) => {
  const { password } = req.body;
  const found = await prisma.user.findUnique({ where: { email: normalizeEmail(req.body.email) } });
  if (!found || !(await comparePassword(found, password))) {
    throw new ApiError(401, "Invalid email or password");
  }

  const user = await prisma.user.update({ where: { id: found.id }, data: { lastLoginAt: new Date() } });
  await trackEvent("activeUsers");
  recordActivity({ userId: user.id, type: "user.login", message: "Logged in with email", metadata: { method: "email" }, req });

  await sendTokens(res, user);
});

/**
 * Sign in or sign up with a Google ID token from the "Continue with Google" button. A new account
 * gets the invite code and language the sign-up page sends; an existing email account is linked.
 */
export const googleLogin = asyncHandler(async (req: AuthRequest, res: Response) => {
  const google = await getGoogleClient();
  if (!google) throw new ApiError(503, "Google login not configured");

  const { credential, referralCode, language } = req.body;
  let payload: TokenPayload | undefined;
  try {
    const ticket = await google.client.verifyIdToken({ idToken: credential, audience: google.clientId });
    payload = ticket.getPayload();
  } catch {
    // An expired token, or one issued for another client ID (a wrong ID in Admin -> Settings)
    throw new ApiError(401, "Google sign-in could not be verified. Please try again.");
  }
  if (!payload?.email) throw new ApiError(400, "Invalid Google token");
  // Linking marks the account verified (and may make it admin), so Google must vouch for the email
  if (payload.email_verified === false) throw new ApiError(400, "Your Google email address is not verified");
  const email = normalizeEmail(payload.email);

  let user = await prisma.user.findFirst({ where: { OR: [{ googleId: payload.sub }, { email }] } });
  const isNewUser = !user;

  if (!user) {
    const referredById = await findReferrer(referralCode);
    user = await prisma.user.create({
      data: {
        name: (payload.name || email.split("@")[0]).slice(0, 100),
        email,
        googleId: payload.sub,
        avatar: payload.picture,
        isEmailVerified: true,
        language: normalizeLanguage(language || "en"),
        referralCode: newReferralCode(),
        referredById,
        lastLoginAt: new Date(),
      },
    });
    await countReferral(referredById);
    await trackEvent("newUsers");
    announceNewUser(req, user, "google", Boolean(referredById));
  } else {
    user = await prisma.user.update({
      where: { id: user.id },
      data: {
        lastLoginAt: new Date(),
        ...(!user.googleId && { googleId: payload.sub, isEmailVerified: true }),
        ...(!user.avatar && payload.picture && { avatar: payload.picture }),
      },
    });
    await trackEvent("activeUsers");
    recordActivity({ userId: user.id, type: "user.login", message: "Logged in with Google", metadata: { method: "google" }, req });
  }

  await sendTokens(res, user, { isNewUser });
});

export const refreshToken = asyncHandler(async (req: AuthRequest, res: Response) => {
  const token = req.cookies?.refreshToken;
  if (!token) throw new ApiError(401, "Refresh token required");

  const { verifyRefreshToken } = await import("../utils/tokens.js");
  const payload = verifyRefreshToken(token);
  const user = await prisma.user.findUnique({ where: { id: payload.userId } });
  if (!user) throw new ApiError(401, "User not found");

  await sendTokens(res, user);
});

export const logout = asyncHandler(async (_req: AuthRequest, res: Response) => {
  res.clearCookie("refreshToken", refreshCookieOptions);
  res.json({ success: true, message: "Logged out" });
});

export const getMe = asyncHandler(async (req: AuthRequest, res: Response) => {
  const user = await prisma.user.findUnique({ where: { id: req.user!.userId } });
  if (!user) throw new ApiError(404, "User not found");
  res.json({
    success: true,
    data: {
      id: user.id,
      name: user.name,
      email: user.email,
      avatar: user.avatar ?? undefined,
      role: user.role,
      language: normalizeLanguage(user.language),
      theme: user.theme,
      isEmailVerified: user.isEmailVerified,
      subscription: subscriptionOf(user),
      usage: usageOf(user),
      referralCode: user.referralCode,
      referralCount: user.referralCount,
      referral: await referralSummary(user),
      credits: {
        pdf: user.pdfCredits,
        ai: bonusAiAvailable(user),
        aiExpiresAt: bonusAiAvailable(user) ? user.bonusAiExpiresAt ?? undefined : undefined,
        screening: user.screeningCredits,
      },
    },
  });
});

/** Invite progress for the dashboard: friends who signed up, who made a CV, and the reward rule. */
const referralSummary = async (user: User) => {
  const { every, days } = await referralRewardRule();
  return {
    code: user.referralCode,
    signups: user.referralCount,
    qualified: user.qualifiedReferrals,
    rewardEvery: every,
    rewardDays: days,
    /** Friends still needed for the next reward (0 when rewards are off) */
    toNextReward: every ? every - (user.qualifiedReferrals % every) : 0,
  };
};

export const verifyEmail = asyncHandler(async (req: AuthRequest, res: Response) => {
  const { token } = req.body;
  const hashed = crypto.createHash("sha256").update(token).digest("hex");
  const user = await prisma.user.findFirst({
    where: { emailVerificationToken: hashed, emailVerificationExpires: { gt: new Date() } },
  });
  if (!user) throw new ApiError(400, "Invalid or expired verification token");

  const verified = await prisma.user.update({
    where: { id: user.id },
    data: { isEmailVerified: true, emailVerificationToken: null, emailVerificationExpires: null },
  });
  await promoteAutoAdmin(verified);
  recordActivity({ userId: verified.id, type: "user.email_verified", message: `Verified email ${verified.email}`, req });

  res.json({ success: true, message: "Email verified successfully" });
});

const RESET_EMAIL_FAILED = "We couldn't send the reset email right now. Please try again later.";

export const forgotPassword = asyncHandler(async (req: AuthRequest, res: Response) => {
  // The same answer for every address, before looking one up
  if (!(await emailWorks())) throw new ApiError(503, RESET_EMAIL_FAILED);
  const email = normalizeEmail(req.body.email);
  const user = await prisma.user.findUnique({ where: { email } });
  if (!user) {
    res.json({ success: true, message: "If email exists, reset link sent" });
    return;
  }

  const resetToken = crypto.randomBytes(32).toString("hex");
  await prisma.user.update({
    where: { id: user.id },
    data: {
      passwordResetToken: crypto.createHash("sha256").update(resetToken).digest("hex"),
      passwordResetExpires: new Date(Date.now() + 60 * 60 * 1000),
    },
  });
  try {
    await sendPasswordResetEmail(email, user.name, resetToken);
  } catch {
    throw new ApiError(503, RESET_EMAIL_FAILED);
  }

  res.json({ success: true, message: "If email exists, reset link sent" });
});

export const resetPassword = asyncHandler(async (req: AuthRequest, res: Response) => {
  const { token, password } = req.body;
  const hashed = crypto.createHash("sha256").update(token).digest("hex");
  const user = await prisma.user.findFirst({
    where: { passwordResetToken: hashed, passwordResetExpires: { gt: new Date() } },
  });
  if (!user) throw new ApiError(400, "Invalid or expired reset token");

  // The reset link was emailed, so using it proves the address too
  const updated = await prisma.user.update({
    where: { id: user.id },
    data: {
      password: await hashPassword(password),
      passwordResetToken: null,
      passwordResetExpires: null,
      isEmailVerified: true,
      emailVerificationToken: null,
      emailVerificationExpires: null,
    },
  });
  await promoteAutoAdmin(updated);
  recordActivity({ userId: updated.id, type: "user.password_reset", message: "Reset password from the emailed link", req });

  res.json({ success: true, message: "Password reset successful" });
});

export const updateProfile = asyncHandler(async (req: AuthRequest, res: Response) => {
  const { name, theme } = req.body;
  const language = typeof req.body.language !== "undefined" ? normalizeLanguage(req.body.language) : undefined;
  const avatar = await uploadProfilePicture(req.file);

  const user = await prisma.user.update({
    where: { id: req.user!.userId },
    data: {
      ...(name && { name }),
      ...(language !== undefined && { language }),
      ...(theme && { theme }),
      ...(avatar ? { avatar } : {}),
    },
  });

  res.json({ success: true, data: serializeUser(user) });
});
