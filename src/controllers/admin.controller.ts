import { Response } from "express";
import { prisma } from "../config/database.js";
import type { Language, PageId, Prisma } from "../generated/prisma/client.js";
import { serializeUser, subscriptionOf } from "../models/User.js";
import { asJson } from "../models/Resume.js";
import {
  planLimitsData,
  serializeActivity,
  serializeBlog,
  serializeCoupon,
  serializePageContent,
  serializePayment,
  serializePaymentConfig,
  serializePlan,
  serializeTemplate,
} from "../models/serializers.js";
import {
  getSetting,
  invalidateSettings,
  resolveDefault,
  SETTING_DEFINITIONS,
  SETTING_GROUPS,
  settingDefinition,
  settingSource,
  type SettingDefinition,
} from "../services/settings.service.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { ApiError } from "../utils/ApiError.js";
import { decodeSettingValues } from "../utils/settingEncoding.js";
import { AuthRequest } from "../middleware/auth.middleware.js";
import { apiOriginOf } from "../utils/requestOrigin.js";
import { getDashboardStats } from "../services/analytics.service.js";
import { geminiKeyManager } from "../services/ai/gemini-key-manager.js";
import { testGeminiKeys } from "../services/ai/gemini.client.js";
import { uploadBuffer } from "../services/cloudinary.service.js";
import { normalizeLanguage } from "../utils/language.js";
import { getMethodSettings, paymentItemNames, reviewPayment, saveMethodSettings, UNPAID_CHECKOUT } from "../services/payment.service.js";
import { isManualMethod, MANUAL_METHODS, METHOD_NAMES, PLACEHOLDER_PREFIX } from "../services/manualPayment.js";
import { findActiveBkashConfig } from "./payment.controller.js";
import { ACTIVITY_TYPES, isActivityType, recordActivity } from "../services/activity.service.js";
import { sendTestEmail } from "../services/email.service.js";

const parseBlogTags = (value: unknown): string[] => {
  if (Array.isArray(value)) {
    return value.map(String).map((tag) => tag.trim()).filter(Boolean);
  }

  if (typeof value === "string") {
    return value
      .split(",")
      .map((tag) => tag.trim())
      .filter(Boolean);
  }

  return [];
};

const getOptionalString = (value: unknown): string | undefined => {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
};

const getBoolean = (value: unknown): boolean => value === true || value === "true";

const uploadBlogCoverImage = async (file?: Express.Multer.File) => {
  if (!file) return undefined;

  const uploaded = await uploadBuffer(file.buffer, "aicvbuilderbd/blogs", "image", {
    resource_type: "image",
    use_filename: true,
    unique_filename: true,
    filename_override: file.originalname,
  });

  if (!uploaded) {
    throw new ApiError(500, "Cloudinary is not configured");
  }

  return uploaded.url;
};

const buildBlogPayload = async (req: AuthRequest) => {
  const payload: Prisma.BlogUncheckedUpdateInput = {};

  const title = getOptionalString(req.body.title);
  if (title) payload.title = title;

  const slug = getOptionalString(req.body.slug);
  if (slug) payload.slug = slug;

  const excerpt = getOptionalString(req.body.excerpt);
  if (excerpt) payload.excerpt = excerpt;

  const content = getOptionalString(req.body.content);
  if (content) payload.content = content;

  const coverImage = await uploadBlogCoverImage(req.file);
  const fallbackCoverImage = getOptionalString(req.body.coverImage);
  if (coverImage || fallbackCoverImage) {
    payload.coverImage = coverImage || fallbackCoverImage;
  }

  if (Object.prototype.hasOwnProperty.call(req.body, "tags")) {
    payload.tags = parseBlogTags(req.body.tags);
  }

  if (Object.prototype.hasOwnProperty.call(req.body, "language")) {
    const language = req.body.language;
    payload.language = language === "bn" ? "bn" : "en";
  }

  if (Object.prototype.hasOwnProperty.call(req.body, "isPublished")) {
    payload.isPublished = getBoolean(req.body.isPublished);
  }

  if (payload.isPublished === true && !Object.prototype.hasOwnProperty.call(req.body, "publishedAt")) {
    payload.publishedAt = new Date();
  } else if (getOptionalString(req.body.publishedAt)) {
    const publishedAt = new Date(req.body.publishedAt);
    if (!Number.isNaN(publishedAt.getTime())) payload.publishedAt = publishedAt;
  }

  const metaTitle = getOptionalString(req.body.metaTitle);
  if (metaTitle) payload.metaTitle = metaTitle;

  const metaDescription = getOptionalString(req.body.metaDescription);
  if (metaDescription) payload.metaDescription = metaDescription;

  return payload;
};

const payerSelect = { select: { id: true, name: true, email: true } } as const;

export const getDashboard = asyncHandler(async (_req: AuthRequest, res: Response) => {
  const [stats, totalUsers, totalResumes, totalRevenue, recentUsers, recentPayments] = await Promise.all([
    getDashboardStats(),
    prisma.user.count(),
    prisma.resume.count(),
    prisma.payment.aggregate({ where: { status: "completed" }, _sum: { amount: true } }),
    prisma.user.findMany({ orderBy: { createdAt: "desc" }, take: 10 }),
    prisma.payment.findMany({
      where: { status: { in: ["completed", "pending"] } },
      orderBy: { updatedAt: "desc" },
      take: 10,
      include: { user: { select: { name: true, email: true } } },
    }),
  ]);

  res.json({
    success: true,
    data: {
      stats,
      totalUsers,
      totalResumes,
      totalRevenue: totalRevenue._sum.amount ?? 0,
      recentUsers: recentUsers.map((user) => ({
        _id: user.id,
        name: user.name,
        email: user.email,
        subscription: subscriptionOf(user),
        createdAt: user.createdAt,
      })),
      recentPayments: recentPayments.map((payment) => ({
        _id: payment.id,
        userId: payment.user ? { name: payment.user.name, email: payment.user.email } : null,
        amount: payment.amount,
        status: payment.status,
        paymentMethod: payment.provider,
        createdAt: payment.updatedAt,
      })),
    },
  });
});

export const getUsers = asyncHandler(async (req: AuthRequest, res: Response) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
  const search = typeof req.query.search === "string" ? req.query.search.trim() : "";

  // MySQL's default collation makes `contains` case-insensitive
  const where: Prisma.UserWhereInput = search
    ? { OR: [{ name: { contains: search } }, { email: { contains: search } }] }
    : {};

  const [users, total] = await Promise.all([
    prisma.user.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.user.count({ where }),
  ]);

  res.json({ success: true, data: { users: users.map(serializeUser), total, page, pages: Math.ceil(total / limit) } });
});

const findUserOr404 = async (id: string) => {
  const user = await prisma.user.findUnique({ where: { id } });
  if (!user) throw new ApiError(404, "User not found");
  return user;
};

export const updateUser = asyncHandler(async (req: AuthRequest, res: Response) => {
  // Validated by adminUpdateUserSchema: name, role, language, theme, isEmailVerified
  const updateData = { ...req.body } as Prisma.UserUpdateInput;

  if (typeof updateData.language !== "undefined") {
    updateData.language = normalizeLanguage(updateData.language);
  }

  await findUserOr404(String(req.params.id));
  const user = await prisma.user.update({ where: { id: String(req.params.id) }, data: updateData });
  res.json({ success: true, data: serializeUser(user) });
});

export const updateUserSubscription = asyncHandler(async (req: AuthRequest, res: Response) => {
  const { plan, expiresAt } = req.body;

  await findUserOr404(String(req.params.id));
  if (plan && plan !== "free" && plan !== "premium") {
    throw new ApiError(400, "Plan must be free or premium");
  }
  const expiry = expiresAt ? new Date(expiresAt) : undefined;
  if (expiry && Number.isNaN(expiry.getTime())) {
    throw new ApiError(400, "Invalid expiry date");
  }

  const user = await prisma.user.update({
    where: { id: String(req.params.id) },
    data: {
      ...(plan && { subscriptionPlan: plan, subscriptionStatus: "active" }),
      ...(expiry && { subscriptionExpiresAt: expiry }),
    },
  });
  if (plan || expiry) {
    const until = expiry ? ` until ${expiry.toISOString().slice(0, 10)}` : "";
    recordActivity({
      userId: user.id,
      type: "plan.changed",
      message: `Plan set to ${user.subscriptionPlan}${until} by ${req.user!.email}`,
      metadata: { plan: user.subscriptionPlan, expiresAt: expiry?.toISOString(), changedBy: req.user!.email },
    });
  }
  res.json({ success: true, data: serializeUser(user) });
});

export const deleteUser = asyncHandler(async (req: AuthRequest, res: Response) => {
  // Their CVs and cover letters go with them; payments and blog posts are kept
  await prisma.user.deleteMany({ where: { id: String(req.params.id) } });
  res.json({ success: true, message: "User deleted" });
});

/**
 * The tabs of Admin -> Payments. "review" is money a customer says they sent; "unfinished" is a
 * checkout that was opened but has no payment behind it.
 */
const PAYMENT_VIEWS = {
  review: { status: "pending", provider: { in: [...MANUAL_METHODS] }, NOT: { transactionId: { startsWith: PLACEHOLDER_PREFIX } } },
  completed: { status: "completed" },
  failed: { status: "failed" },
  unfinished: { OR: [{ status: "cancelled" }, ...UNPAID_CHECKOUT] },
  all: {},
} satisfies Record<string, Prisma.PaymentWhereInput>;
type PaymentView = keyof typeof PAYMENT_VIEWS;

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
/** The start of a day in Bangladesh (UTC+6, no daylight saving), `plusDays` later. */
const bdDayStart = (day: unknown, plusDays = 0): Date | undefined => {
  if (typeof day !== "string" || !DAY_PATTERN.test(day)) return undefined;
  const start = new Date(`${day}T00:00:00+06:00`);
  return Number.isNaN(start.getTime()) ? undefined : new Date(start.getTime() + plusDays * 24 * 60 * 60 * 1000);
};

/** Every customer's payments, by any method: filtered, searched and paged, with totals for the same filters. */
export const getPayments = asyncHandler(async (req: AuthRequest, res: Response) => {
  const page = Math.max(1, Math.trunc(Number(req.query.page)) || 1);
  const limit = Math.min(100, Math.max(1, Math.trunc(Number(req.query.limit)) || 20));
  const view: PaymentView =
    typeof req.query.view === "string" && Object.hasOwn(PAYMENT_VIEWS, req.query.view) ? (req.query.view as PaymentView) : "all";
  const provider = typeof req.query.provider === "string" && Object.hasOwn(METHOD_NAMES, req.query.provider) ? req.query.provider : undefined;
  const search = typeof req.query.search === "string" ? req.query.search.trim().slice(0, 100) : "";
  const from = bdDayStart(req.query.from);
  const until = bdDayStart(req.query.to, 1);

  const filters: Prisma.PaymentWhereInput = {
    ...(provider && { provider: provider as Prisma.PaymentWhereInput["provider"] }),
    ...((from || until) && { createdAt: { ...(from && { gte: from }), ...(until && { lt: until }) } }),
    ...(search && {
      OR: [
        { transactionId: { contains: search } },
        { senderNumber: { contains: search.replace(/[\s-]/g, "").replace(/^\+?88(?=0)/, "") || search } },
        { user: { OR: [{ name: { contains: search } }, { email: { contains: search } }] } },
      ],
    }),
  };
  const inView = (name: PaymentView): Prisma.PaymentWhereInput => ({ AND: [filters, PAYMENT_VIEWS[name]] });

  const [payments, review, failed, unfinished, all, received, awaitingReview] = await Promise.all([
    prisma.payment.findMany({
      where: inView(view),
      include: { user: payerSelect },
      // Oldest first while reviewing, so nobody waits longest unseen
      orderBy: { createdAt: view === "review" ? "asc" : "desc" },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.payment.count({ where: inView("review") }),
    prisma.payment.count({ where: inView("failed") }),
    prisma.payment.count({ where: inView("unfinished") }),
    prisma.payment.count({ where: inView("all") }),
    prisma.payment.groupBy({ by: ["provider"], where: inView("completed"), _sum: { amount: true }, _count: true }),
    // For the menu badge: every payment waiting, whatever the filters
    prisma.payment.count({ where: PAYMENT_VIEWS.review }),
  ]);
  const completed = received.reduce((sum, row) => sum + row._count, 0);
  const counts: Record<PaymentView, number> = { review, completed, failed, unfinished, all };
  const names = await paymentItemNames(payments);

  res.json({
    success: true,
    data: {
      payments: payments.map((payment) => ({ ...serializePayment(payment), item: names.get(payment.id) ?? payment.planSlug })),
      total: counts[view],
      page,
      pages: Math.max(1, Math.ceil(counts[view] / limit)),
      counts,
      received: {
        amount: received.reduce((sum, row) => sum + (row._sum.amount ?? 0), 0),
        count: completed,
        byProvider: received.map((row) => ({ provider: row.provider, amount: row._sum.amount ?? 0, count: row._count })),
      },
      awaitingReview,
    },
  });
});

export const updatePayment = asyncHandler(async (req: AuthRequest, res: Response) => {
  const { status, note, reviewNotes, seenAt, receivedShown } = (req.body ?? {}) as Record<string, unknown>;
  const payment = await reviewPayment(String(req.params.id), { status, note: note ?? reviewNotes, seenAt, receivedShown }, req.user!);
  res.json({ success: true, data: serializePayment(payment) });
});

export const getPaymentMethods = asyncHandler(async (_req: AuthRequest, res: Response) => {
  res.json({ success: true, data: await getMethodSettings() });
});

export const updatePaymentMethod = asyncHandler(async (req: AuthRequest, res: Response) => {
  const { method } = req.params;
  if (!isManualMethod(method)) throw new ApiError(404, "Unknown payment method");
  await saveMethodSettings(method, (req.body ?? {}) as Record<string, unknown>, req.user!.userId);
  res.json({ success: true, data: await getMethodSettings() });
});

// The admin bKash page of earlier client builds; Admin -> Payments uses the handlers above
export const getBkashConfig = asyncHandler(async (_req: AuthRequest, res: Response) => {
  res.json({ success: true, data: serializePaymentConfig(await findActiveBkashConfig()) });
});

export const updateBkashConfig = asyncHandler(async (req: AuthRequest, res: Response) => {
  const { number, instructions } = (req.body ?? {}) as Record<string, unknown>;
  res.json({ success: true, data: serializePaymentConfig(await saveMethodSettings("bkash", { number, instructions }, req.user!.userId)) });
});

export const getBkashPayments = asyncHandler(async (req: AuthRequest, res: Response) => {
  const status = req.query.status === "pending" || req.query.status === "completed" || req.query.status === "failed" ? req.query.status : undefined;
  const payments = await prisma.payment.findMany({
    where: { provider: "bkash", status },
    include: { user: payerSelect },
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  res.json({ success: true, data: { payments: payments.map(serializePayment) } });
});

/** Coupon columns from a validated create/update body (codes are stored upper-case) */
const couponData = (body: Record<string, unknown>) => {
  const { code, applicablePlans, ...rest } = body;
  return {
    ...rest,
    ...(typeof code === "string" && { code: code.toUpperCase() }),
    ...(applicablePlans !== undefined && { applicablePlans: asJson(applicablePlans) }),
  };
};

export const createCoupon = asyncHandler(async (req: AuthRequest, res: Response) => {
  const coupon = await prisma.coupon.create({
    data: { applicablePlans: [], ...couponData(req.body) } as Prisma.CouponCreateInput,
  });
  res.status(201).json({ success: true, data: serializeCoupon(coupon) });
});

export const getCoupons = asyncHandler(async (_req: AuthRequest, res: Response) => {
  const coupons = await prisma.coupon.findMany({ orderBy: { createdAt: "desc" } });
  res.json({ success: true, data: coupons.map(serializeCoupon) });
});

export const updateCoupon = asyncHandler(async (req: AuthRequest, res: Response) => {
  const existing = await prisma.coupon.findUnique({ where: { id: String(req.params.id) } });
  if (!existing) throw new ApiError(404, "Coupon not found");
  const coupon = await prisma.coupon.update({
    where: { id: existing.id },
    data: couponData(req.body) as Prisma.CouponUpdateInput,
  });
  res.json({ success: true, data: serializeCoupon(coupon) });
});

/** Template columns from a validated create/update body */
const templateData = (body: Record<string, unknown>) => {
  const { defaultTheme, ...rest } = body;
  return { ...rest, ...(defaultTheme !== undefined && { defaultTheme: asJson(defaultTheme) }) };
};

export const manageTemplates = asyncHandler(async (req: AuthRequest, res: Response) => {
  if (req.method === "GET" || !req.body) {
    const templates = await prisma.template.findMany({ orderBy: { sortOrder: "asc" } });
    res.json({ success: true, data: templates.map(serializeTemplate) });
    return;
  }
  const template = await prisma.template.create({
    data: { defaultTheme: {}, description: "", ...templateData(req.body) } as Prisma.TemplateCreateInput,
  });
  res.status(201).json({ success: true, data: serializeTemplate(template) });
});

export const updateTemplate = asyncHandler(async (req: AuthRequest, res: Response) => {
  const existing = await prisma.template.findUnique({ where: { id: String(req.params.id) } });
  if (!existing) throw new ApiError(404, "Template not found");
  const template = await prisma.template.update({
    where: { id: existing.id },
    data: templateData(req.body) as Prisma.TemplateUpdateInput,
  });
  res.json({ success: true, data: serializeTemplate(template) });
});

export const deleteTemplate = asyncHandler(async (req: AuthRequest, res: Response) => {
  const { count } = await prisma.template.deleteMany({ where: { id: String(req.params.id) } });
  if (!count) throw new ApiError(404, "Template not found");
  res.json({ success: true, message: "Template deleted successfully" });
});

export const manageBlogs = asyncHandler(async (_req: AuthRequest, res: Response) => {
  const blogs = await prisma.blog.findMany({
    include: { author: { select: { id: true, name: true } } },
    orderBy: { createdAt: "desc" },
  });
  res.json({ success: true, data: blogs.map(serializeBlog) });
});

export const createBlog = asyncHandler(async (req: AuthRequest, res: Response) => {
  const payload = await buildBlogPayload(req);
  if (!payload.title || !payload.slug || !payload.excerpt || !payload.content) {
    throw new ApiError(400, "Title, slug, excerpt and content are required");
  }
  const blog = await prisma.blog.create({
    data: { tags: [], ...payload, authorId: req.user!.userId } as Prisma.BlogUncheckedCreateInput,
  });
  res.status(201).json({ success: true, data: serializeBlog(blog) });
});

export const updateBlog = asyncHandler(async (req: AuthRequest, res: Response) => {
  const payload = await buildBlogPayload(req);
  const existing = await prisma.blog.findUnique({ where: { id: String(req.params.id) }, select: { id: true } });
  if (!existing) throw new ApiError(404, "Blog not found");
  const blog = await prisma.blog.update({ where: { id: existing.id }, data: payload });
  res.json({ success: true, data: serializeBlog(blog) });
});

export const getGeminiKeyStatus = asyncHandler(async (_req: AuthRequest, res: Response) => {
  await geminiKeyManager.refresh();
  const keyStats = geminiKeyManager.getKeyStats();
  const availableKeys = geminiKeyManager.getAvailableKeyCount();

  res.json({
    success: true,
    data: {
      totalKeys: keyStats.length,
      availableKeys,
      keys: keyStats.map((stat, idx) => ({
        ...stat,
        masked: `key_${idx}_${stat.isLimited ? "limited" : "active"}`,
      })),
    },
  });
});

/**
 * User activity, newest first (Admin -> Activity). Filters: `type` (an ACTIVITY_TYPES key),
 * `userId`, and `search` (the user's name or email). Also returns how often each type
 * happened in the last 24 hours, and, when filtered to one user, a summary of that user.
 */
export const getActivity = asyncHandler(async (req: AuthRequest, res: Response) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
  const type = isActivityType(req.query.type) ? req.query.type : undefined;
  const userId = typeof req.query.userId === "string" && req.query.userId.trim() ? req.query.userId.trim() : undefined;
  const search = typeof req.query.search === "string" ? req.query.search.trim() : "";

  const where: Prisma.ActivityLogWhereInput = {
    ...(type && { type }),
    ...(userId && { userId }),
    // MySQL's default collation makes `contains` case-insensitive
    ...(search && { user: { OR: [{ name: { contains: search } }, { email: { contains: search } }] } }),
  };
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);

  const [activities, total, recent, user] = await Promise.all([
    prisma.activityLog.findMany({
      where,
      include: { user: payerSelect },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.activityLog.count({ where }),
    prisma.activityLog.groupBy({
      by: ["type"],
      where: { createdAt: { gte: since }, ...(userId && { userId }) },
      _count: { _all: true },
    }),
    userId ? prisma.user.findUnique({ where: { id: userId } }) : null,
  ]);

  const labelOf = (value: string) => (isActivityType(value) ? ACTIVITY_TYPES[value] : value);

  res.json({
    success: true,
    data: {
      activities: activities.map((activity) => serializeActivity(activity, labelOf(activity.type))),
      total,
      page,
      pages: Math.ceil(total / limit),
      types: Object.entries(ACTIVITY_TYPES).map(([value, label]) => ({ type: value, label })),
      last24h: Object.fromEntries(recent.map((row) => [row.type, row._count._all])),
      user: user
        ? {
            _id: user.id,
            name: user.name,
            email: user.email,
            role: user.role,
            isEmailVerified: user.isEmailVerified,
            subscription: subscriptionOf(user),
            resumes: await prisma.resume.count({ where: { userId: user.id } }),
            createdAt: user.createdAt,
            lastLoginAt: user.lastLoginAt,
          }
        : undefined,
    },
  });
});

/** Sends a test email (to `to`, or to the signed-in admin) with the saved Email settings. */
export const sendAdminTestEmail = asyncHandler(async (req: AuthRequest, res: Response) => {
  const raw = typeof req.body?.to === "string" ? req.body.to.trim() : "";
  const to = raw || req.user!.email;
  if (!/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(to)) {
    throw new ApiError(400, "Enter one valid email address to send the test to.");
  }
  const result = await sendTestEmail(to, req.user!.email);
  res.json({ success: true, message: `Test email sent to ${to}. Check the inbox (and the spam folder).`, data: result });
});

export const testGeminiKeyConnection = asyncHandler(async (_req: AuthRequest, res: Response) => {
  const results = await testGeminiKeys();
  if (results.length === 0) throw new ApiError(400, "No Gemini API key is set. Add one under Gemini AI and save first.");
  res.json({ success: true, data: { results } });
});

// Page Content Management (CMS)
const PAGE_IDS: readonly string[] = ["home", "about", "contact", "pricing", "blog"];
const LANGUAGES: readonly string[] = ["en", "bn"];

export const getPageContent = asyncHandler(async (req: AuthRequest, res: Response) => {
  const { pageId, language = "en" } = req.query;

  // Unknown pages or languages match nothing
  if ((pageId && !PAGE_IDS.includes(String(pageId))) || (language && !LANGUAGES.includes(String(language)))) {
    res.json({ success: true, data: [] });
    return;
  }

  const contents = await prisma.pageContent.findMany({
    where: {
      isActive: true,
      ...(pageId ? { pageId: pageId as PageId } : {}),
      ...(language ? { language: language as Language } : {}),
    },
    orderBy: [{ pageId: "asc" }, { language: "asc" }],
  });

  res.json({
    success: true,
    data: contents.map(serializePageContent),
  });
});

export const createPageContent = asyncHandler(async (req: AuthRequest, res: Response) => {
  const { pageId, language = "en", content } = req.body;

  if (!pageId || !content) {
    throw new ApiError(400, "Page ID and content are required");
  }
  if (!PAGE_IDS.includes(pageId) || !LANGUAGES.includes(language)) {
    throw new ApiError(400, "Unknown page or language");
  }

  // One row per page and language: saving again replaces the content
  const pageContent = await prisma.pageContent.upsert({
    where: { pageId_language: { pageId, language } },
    create: { pageId, language, content: asJson(content), isActive: true },
    update: { content: asJson(content), isActive: true },
  });

  res.status(201).json({
    success: true,
    data: serializePageContent(pageContent),
  });
});

export const updatePageContent = asyncHandler(async (req: AuthRequest, res: Response) => {
  const id = String(req.params.id);
  const { content, isActive } = req.body;

  const existing = await prisma.pageContent.findUnique({ where: { id } });
  if (!existing) {
    throw new ApiError(404, "Page content not found");
  }

  const pageContent = await prisma.pageContent.update({
    where: { id },
    data: {
      ...(content !== undefined && { content: asJson(content) }),
      ...(isActive !== undefined && { isActive: Boolean(isActive) }),
    },
  });

  res.json({
    success: true,
    data: serializePageContent(pageContent),
  });
});

export const deletePageContent = asyncHandler(async (req: AuthRequest, res: Response) => {
  const id = String(req.params.id);

  const { count } = await prisma.pageContent.deleteMany({ where: { id } });
  if (!count) {
    throw new ApiError(404, "Page content not found");
  }

  res.json({
    success: true,
    message: "Page content deleted",
  });
});

/** Every entry, including inactive ones, for the admin content manager. */
export const getAllPageContents = asyncHandler(async (_req: AuthRequest, res: Response) => {
  const contents = await prisma.pageContent.findMany({ orderBy: [{ pageId: "asc" }, { language: "asc" }] });

  res.json({
    success: true,
    data: contents.map(serializePageContent),
  });
});

/**
 * Active entries only, for the public site. The frontend's build embeds this response in every
 * prerendered page (so the text is in the HTML crawlers index), so inactive drafts stay out of it.
 */
export const getPublicPageContents = asyncHandler(async (_req: AuthRequest, res: Response) => {
  const contents = await prisma.pageContent.findMany({
    where: { isActive: true },
    orderBy: [{ pageId: "asc" }, { language: "asc" }],
  });

  res.json({
    success: true,
    data: contents.map(serializePageContent),
  });
});

// Admin Settings Management (for env file values)
// Settings managed from Admin -> Settings (see SETTING_DEFINITIONS). Secrets are write-only:
// they are never sent back to the browser, only whether one is set and its last characters.
const secretPreview = (value: string) => {
  // A service account key: name its account rather than showing fragments of the key
  if (value.startsWith("{")) {
    try {
      const email = JSON.parse(value).client_email;
      if (typeof email === "string") return `JSON key for ${email}`;
    } catch {
      /* fall through */
    }
    return "JSON key";
  }
  const items = value.split(/[,\n]/).map((item) => item.trim()).filter(Boolean);
  const tail = (item: string) => (item.length >= 12 ? `…${item.slice(-4)}` : "••••");
  return items.length > 1 ? `${items.length} values (${items.map(tail).join(", ")})` : tail(value);
};

const normalizeSettingValue = (definition: SettingDefinition, raw: unknown): string => {
  const value = raw === undefined || raw === null ? "" : String(raw).trim();
  if (!value) return "";
  switch (definition.type) {
    case "number":
      if (!/^-?\d+$/.test(value) || Number(value) < -1) {
        throw new ApiError(400, `${definition.label} must be a whole number`);
      }
      return value;
    case "boolean":
      return ["true", "1", "yes", "on"].includes(value.toLowerCase()) ? "true" : "false";
    case "url":
      try {
        new URL(value);
      } catch {
        throw new ApiError(400, `${definition.label} must be a full URL (https://...)`);
      }
      return value.replace(/\/+$/, "");
    default:
      if (definition.key === "SEARCH_CONSOLE_CREDENTIALS") {
        let key: { client_email?: unknown; private_key?: unknown };
        try {
          key = JSON.parse(value);
        } catch {
          throw new ApiError(400, "Paste the whole JSON key file of the service account (it starts with { and ends with }).");
        }
        if (typeof key?.client_email !== "string" || typeof key?.private_key !== "string") {
          throw new ApiError(400, "That JSON has no client_email or private_key. Download a JSON key for a service account.");
        }
        return JSON.stringify(key);
      }
      if (definition.key === "EMAIL_PROVIDER") {
        const provider = value.toLowerCase();
        if (provider !== "smtp" && provider !== "resend") {
          throw new ApiError(400, `${definition.label} must be "smtp" or "resend"`);
        }
        return provider;
      }
      return value;
  }
};

export const getAdminSettings = asyncHandler(async (req: AuthRequest, res: Response) => {
  const context = { apiOrigin: apiOriginOf(req) };
  const rows = await prisma.adminSetting.findMany({
    include: { updatedBy: { select: { name: true } } },
  });
  const rowsByKey = new Map(rows.map((row) => [row.key, row]));

  const settings = await Promise.all(
    SETTING_DEFINITIONS.map(async (definition) => {
      const row = [definition.key, ...(definition.aliases ?? [])]
        .map((name) => rowsByKey.get(name))
        .find((candidate) => candidate?.value.trim());
      const source = await settingSource(definition.key, context);
      const defaultValue = await resolveDefault(definition.key, context);
      const current = (await getSetting(definition.key)) || defaultValue;
      const secret = definition.type === "secret";
      return {
        key: definition.key,
        group: definition.group,
        label: definition.label,
        type: definition.type,
        help: definition.help,
        placeholder: definition.placeholder,
        secret,
        /** The value in use: saved, from the environment, or the default */
        value: secret ? "" : current,
        defaultValue: secret ? "" : defaultValue,
        preview: secret && current ? secretPreview(current) : undefined,
        isSet: Boolean(current),
        source,
        updatedAt: source === "database" ? row?.updatedAt : undefined,
        updatedBy: source === "database" ? row?.updatedBy?.name : undefined,
      };
    })
  );

  res.json({
    success: true,
    data: {
      groups: SETTING_GROUPS.map((group) => ({
        ...group,
        settings: settings.filter((setting) => setting.group === group.id),
      })),
      // Tells the settings page it may send values base64-encoded (see decodeSettingValues)
      valueEncodings: ["base64"],
    },
  });
});

/**
 * Saves one setting ({ key, value }) or several ({ settings: { KEY: value } }).
 * An empty value removes the saved value, so the environment fallback (if any) applies
 * again; for secrets an empty value means "keep the current one" (use DELETE to clear).
 */
export const updateAdminSetting = asyncHandler(async (req: AuthRequest, res: Response) => {
  const body = req.body ?? {};
  const rawEntries: Array<[string, unknown]> =
    body.settings && typeof body.settings === "object"
      ? Object.entries(body.settings as Record<string, unknown>)
      : typeof body.key === "string"
        ? [[body.key, body.value]]
        : [];
  const entries = decodeSettingValues(rawEntries, body.encoding);

  if (entries.length === 0) throw new ApiError(400, "Setting key is required");

  const changes = entries.map(([key, raw]) => {
    const definition = settingDefinition(key);
    if (!definition) throw new ApiError(403, `Cannot modify setting: ${key}`);
    return { definition, value: normalizeSettingValue(definition, raw) };
  });

  const updatedById = req.user!.userId;
  await prisma.$transaction(
    changes.flatMap(({ definition, value }) => {
      if (!value && definition.type === "secret") return [];
      const legacy = definition.aliases?.length
        ? [prisma.adminSetting.deleteMany({ where: { key: { in: definition.aliases } } })]
        : [];
      if (!value) {
        return [...legacy, prisma.adminSetting.deleteMany({ where: { key: definition.key } })];
      }
      return [
        ...legacy,
        prisma.adminSetting.upsert({
          where: { key: definition.key },
          create: { key: definition.key, value, updatedById },
          update: { value, updatedById },
        }),
      ];
    })
  );
  invalidateSettings();

  res.json({
    success: true,
    message: changes.length === 1 ? "Setting saved" : `${changes.length} settings saved`,
  });
});

export const deleteAdminSetting = asyncHandler(async (req: AuthRequest, res: Response) => {
  const key = typeof req.params.key === 'string' ? req.params.key : '';
  const definition = settingDefinition(key);

  if (!definition) {
    throw new ApiError(403, `Cannot delete setting: ${key}`);
  }

  await prisma.adminSetting.deleteMany({ where: { key: { in: [key, ...(definition.aliases ?? [])] } } });
  invalidateSettings();

  res.json({
    success: true,
    message: 'Setting cleared',
  });
});

// Subscription Plan Management
export const getSubscriptionPlans = asyncHandler(async (_req: AuthRequest, res: Response) => {
  const plans = await prisma.subscriptionPlan.findMany({ orderBy: { sortOrder: "asc" } });
  res.json({
    success: true,
    data: plans.map(serializePlan),
  });
});

/** Free-trial length from the admin form: a whole number of days, 0 (no trial) to 90. */
const trialDaysOf = (value: unknown) => Math.min(90, Math.max(0, Math.floor(Number(value) || 0)));

export const createSubscriptionPlan = asyncHandler(async (req: AuthRequest, res: Response) => {
  const {
    name,
    slug,
    description,
    priceMonthly,
    priceYearly,
    currency = "BDT",
    features = [],
    limits,
    isActive = true,
    sortOrder = 0,
    trialDays = 0,
  } = req.body;

  if (!name || !slug) {
    throw new ApiError(400, "Plan name and slug are required");
  }

  if (typeof priceMonthly !== "number" || typeof priceYearly !== "number") {
    throw new ApiError(400, "Monthly and yearly prices must be numbers");
  }

  // Check if slug already exists
  const existing = await prisma.subscriptionPlan.findUnique({ where: { slug } });
  if (existing) {
    throw new ApiError(400, "A plan with this slug already exists");
  }

  // Limits left out take the column defaults (the free plan's)
  const plan = await prisma.subscriptionPlan.create({
    data: {
      name,
      slug,
      description: description || "",
      priceMonthly,
      priceYearly,
      currency,
      features: asJson(Array.isArray(features) ? features : []),
      ...planLimitsData(limits),
      isActive: Boolean(isActive),
      sortOrder: Number(sortOrder) || 0,
      trialDays: trialDaysOf(trialDays),
    },
  });

  res.status(201).json({
    success: true,
    data: serializePlan(plan),
  });
});

export const updateSubscriptionPlan = asyncHandler(async (req: AuthRequest, res: Response) => {
  const id = String(req.params.id);
  const updateData = { ...req.body };

  const plan = await prisma.subscriptionPlan.findUnique({ where: { id } });
  if (!plan) {
    throw new ApiError(404, "Subscription plan not found");
  }

  // Validate slug uniqueness if being updated
  if (updateData.slug && updateData.slug !== plan.slug) {
    const existing = await prisma.subscriptionPlan.findFirst({ where: { slug: updateData.slug, id: { not: id } } });
    if (existing) {
      throw new ApiError(400, "A plan with this slug already exists");
    }
  }

  // Update allowed fields
  const data: Prisma.SubscriptionPlanUpdateInput = {};
  if (updateData.name !== undefined) data.name = updateData.name;
  if (updateData.slug !== undefined) data.slug = updateData.slug;
  if (updateData.description !== undefined) data.description = updateData.description;
  if (updateData.priceMonthly !== undefined) data.priceMonthly = Number(updateData.priceMonthly);
  if (updateData.priceYearly !== undefined) data.priceYearly = Number(updateData.priceYearly);
  if (updateData.currency !== undefined) data.currency = updateData.currency;
  if (updateData.features !== undefined) data.features = asJson(updateData.features);
  if (updateData.limits !== undefined) Object.assign(data, planLimitsData(updateData.limits));
  if (updateData.isActive !== undefined) data.isActive = Boolean(updateData.isActive);
  if (updateData.sortOrder !== undefined) data.sortOrder = Number(updateData.sortOrder) || 0;
  if (updateData.trialDays !== undefined) data.trialDays = trialDaysOf(updateData.trialDays);

  const updated = await prisma.subscriptionPlan.update({ where: { id }, data });

  res.json({
    success: true,
    data: serializePlan(updated),
  });
});

export const deleteSubscriptionPlan = asyncHandler(async (req: AuthRequest, res: Response) => {
  const id = String(req.params.id);

  const { count } = await prisma.subscriptionPlan.deleteMany({ where: { id } });
  if (!count) {
    throw new ApiError(404, "Subscription plan not found");
  }

  res.json({
    success: true,
    message: "Subscription plan deleted successfully",
  });
});
