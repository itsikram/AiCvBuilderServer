import type {
  ActivityLog,
  AdminSetting,
  Analytics,
  Blog,
  Coupon,
  CoverLetter,
  JobCircular,
  Order,
  Product,
  PageContent,
  Payment,
  PaymentConfig,
  SubscriptionPlan,
  Template,
} from "../generated/prisma/client.js";

// Responses keep the shape the API had on MongoDB (`_id`, nested limits and metrics,
// populated references), so the client works unchanged.

/** Adds the `_id` alias the client keys everything by */
export const withId = <T extends { id: string }>(row: T) => ({ _id: row.id, ...row });

type UserRef = { id: string; name: string; email?: string; avatar?: string | null };
const userRef = (user: UserRef) => ({ _id: user.id, ...user });

export const serializeTemplate = (template: Template) => ({
  ...withId(template),
  defaultTheme: (template.defaultTheme ?? {}) as Record<string, string>,
});

export const PLAN_LIMIT_KEYS = [
  "maxResumes",
  "maxAiRequests",
  "watermarkPdf",
  "premiumTemplates",
  "atsChecker",
  "coverLetters",
  "aiOptimization",
] as const;

export type PlanLimitsRecord = Pick<SubscriptionPlan, (typeof PLAN_LIMIT_KEYS)[number]>;

export const planLimitsOf = (plan: SubscriptionPlan): PlanLimitsRecord => ({
  maxResumes: plan.maxResumes,
  maxAiRequests: plan.maxAiRequests,
  watermarkPdf: plan.watermarkPdf,
  premiumTemplates: plan.premiumTemplates,
  atsChecker: plan.atsChecker,
  coverLetters: plan.coverLetters,
  aiOptimization: plan.aiOptimization,
});

/** The plan columns set by a `limits` object from the admin API; unknown or mistyped keys are dropped */
export const planLimitsData = (limits: unknown): Partial<PlanLimitsRecord> => {
  if (!limits || typeof limits !== "object") return {};
  const source = limits as Record<string, unknown>;
  const data: Record<string, number | boolean> = {};
  for (const key of PLAN_LIMIT_KEYS) {
    const value = source[key];
    if (key === "maxResumes" || key === "maxAiRequests") {
      if (typeof value === "number" && Number.isFinite(value)) data[key] = Math.trunc(value);
    } else if (typeof value === "boolean") {
      data[key] = value;
    }
  }
  return data as Partial<PlanLimitsRecord>;
};

export const serializePlan = (plan: SubscriptionPlan) => {
  const { maxResumes, maxAiRequests, watermarkPdf, premiumTemplates, atsChecker, coverLetters, aiOptimization, ...rest } =
    plan;
  return {
    _id: plan.id,
    ...rest,
    features: (plan.features ?? []) as string[],
    limits: { maxResumes, maxAiRequests, watermarkPdf, premiumTemplates, atsChecker, coverLetters, aiOptimization },
  };
};

export const serializeCoupon = (coupon: Coupon) => ({
  ...withId(coupon),
  applicablePlans: (coupon.applicablePlans ?? []) as string[],
});

export const serializePayment = (payment: Payment & { user?: UserRef | null }) => {
  const { user, ...rest } = payment;
  return {
    _id: payment.id,
    ...rest,
    providerData: (payment.providerData ?? undefined) as Record<string, unknown> | undefined,
    // Admin lists include the payer, as Mongoose's populate("userId") did
    ...(user !== undefined && { userId: user ? userRef(user) : null }),
  };
};

/**
 * What the checkout asked this customer to send, when the price rose or a coupon ended before they
 * submitted. Never more than the price: the value comes from their browser and is printed on a receipt.
 */
export const askedAmount = (payment: Payment): number => {
  const shown = Number((payment.providerData as { shownAmount?: unknown } | null)?.shownAmount);
  return shown > 0 && shown < payment.amount ? shown : payment.amount;
};

/** A payment as its own customer sees it: no admin notes or reviewer. */
export const serializeMyPayment = (payment: Payment, item: string) => {
  const amount = askedAmount(payment);
  // The recorded discount belongs to the recorded price
  const discounted = amount === payment.amount && payment.discountAmount > 0;
  return {
    _id: payment.id,
    item,
    billingCycle: payment.billingCycle,
    productSlug: payment.productSlug ?? undefined,
    amount,
    currency: payment.currency,
    provider: payment.provider,
    status: payment.status,
    transactionId: payment.transactionId,
    createdAt: payment.createdAt,
    /** The rest of what a receipt shows */
    senderNumber: payment.senderNumber ?? undefined,
    discountAmount: discounted ? payment.discountAmount : 0,
    couponCode: discounted ? payment.couponCode ?? undefined : undefined,
    reviewedAt: (payment.providerData as { reviewedAt?: string } | null)?.reviewedAt || undefined,
    premiumFrom: (payment.providerData as { premiumFrom?: string } | null)?.premiumFrom || undefined,
    premiumUntil: (payment.providerData as { premiumUntil?: string } | null)?.premiumUntil || undefined,
    declineReason:
      payment.status === "failed" ? (payment.providerData as { declineReason?: string } | null)?.declineReason || undefined : undefined,
  };
};

export const serializeBlog = (blog: Partial<Blog> & { id: string; author?: UserRef | null }) => {
  const { author, authorId, ...rest } = blog;
  return {
    _id: blog.id,
    ...rest,
    tags: (blog.tags ?? []) as string[],
    author: author !== undefined ? (author ? userRef(author) : null) : authorId,
  };
};

export const serializeCoverLetter = (letter: CoverLetter) => withId(letter);

export const serializeActivity = (activity: ActivityLog & { user?: UserRef | null }, label: string) => ({
  _id: activity.id,
  type: activity.type,
  label,
  message: activity.message,
  metadata: (activity.metadata ?? undefined) as Record<string, unknown> | undefined,
  ip: activity.ip ?? undefined,
  userAgent: activity.userAgent ?? undefined,
  createdAt: activity.createdAt,
  user: activity.user ? userRef(activity.user) : null,
});

export const serializePageContent = (page: PageContent) => ({
  ...withId(page),
  content: page.content as Record<string, unknown>,
});

export const serializePaymentConfig = (config: PaymentConfig | null) => {
  if (!config) return null;
  const { updatedById, ...rest } = config;
  return { _id: config.id, ...rest, updatedBy: updatedById };
};

export const serializeAdminSetting = (setting: AdminSetting) => {
  const { updatedById, ...rest } = setting;
  return { _id: setting.id, ...rest, updatedBy: updatedById };
};

export const serializeAnalytics = (row: Analytics) => {
  const { id, date, createdAt, updatedAt, ...metrics } = row;
  return { _id: id, date, metrics, createdAt, updatedAt };
};

export const serializeProduct = (product: Product) => withId(product);

export const serializeOrder = (order: Order & { product?: Product; user?: UserRef | null }) => {
  const { product, user, ...rest } = order;
  return {
    _id: order.id,
    ...rest,
    ...(product && { product: serializeProduct(product) }),
    ...(user !== undefined && { user: user ? userRef(user) : null }),
  };
};

export const serializeJobCircular = (job: JobCircular) => {
  const { authorId: _author, ...rest } = job;
  return {
    _id: job.id,
    ...rest,
    /** Still accepting applications (no deadline, or the deadline day hasn't ended in Bangladesh) */
    isOpen: !job.deadline || job.deadline.getTime() + 24 * 60 * 60 * 1000 > Date.now(),
  };
};
