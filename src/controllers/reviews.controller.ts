import { Response } from "express";
import { z } from "zod";
import { prisma } from "../config/database.js";
import type { Prisma, Review } from "../generated/prisma/client.js";
import { AuthRequest } from "../middleware/auth.middleware.js";
import { recordActivity } from "../services/activity.service.js";
import { announceReview } from "../services/notification.service.js";
import { reviewDecisionSchema, reviewEligibility, reviewInputSchema, shownAverage } from "../services/reviewRules.js";
import { ApiError } from "../utils/ApiError.js";
import { asyncHandler } from "../utils/asyncHandler.js";

// Customer reviews. A signed-in user writes one about their own use of the site; an admin checks it
// in Admin -> Reviews; published ones are public. The rules are in services/reviewRules.ts.

const parse = <T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> => {
  const result = schema.safeParse(body ?? {});
  // The messages are written for the person filling in the form
  if (!result.success) throw new ApiError(400, result.error.errors[0].message);
  return result.data;
};

/** Which of these users have paid for something here. Read when needed, so a refund removes the badge. */
const paidUserIds = async (userIds: string[]): Promise<Set<string>> => {
  if (!userIds.length) return new Set();
  const payments = await prisma.payment.findMany({
    where: { userId: { in: userIds }, status: "completed", amount: { gt: 0 } },
    select: { userId: true },
    distinct: ["userId"],
  });
  return new Set(payments.flatMap((payment) => payment.userId ?? []));
};

const serializePublic = (review: Review, paid: Set<string>) => ({
  _id: review.id,
  rating: review.rating,
  text: review.text,
  displayName: review.displayName,
  detail: review.detail,
  language: review.language,
  reply: review.reply || undefined,
  /** They have a completed payment, not only a free account */
  verifiedBuyer: paid.has(review.userId),
  createdAt: review.publishedAt ?? review.createdAt,
});

const serializeMine = (review: Review) => ({
  _id: review.id,
  rating: review.rating,
  text: review.text,
  displayName: review.displayName,
  detail: review.detail,
  language: review.language,
  status: review.status,
  hiddenReason: review.hiddenReason ?? undefined,
  reply: review.reply || undefined,
  updatedAt: review.updatedAt,
});

const publicQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(1000).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(12),
});

/** Published reviews, newest first, with their number and (from a few reviews on) their average. */
export const listPublicReviews = asyncHandler(async (req: AuthRequest, res: Response) => {
  const { page, limit } = parse(publicQuerySchema, req.query);
  const where = { status: "published" } as const;
  const [reviews, summary] = await Promise.all([
    prisma.review.findMany({ where, orderBy: [{ publishedAt: "desc" }, { id: "asc" }], skip: (page - 1) * limit, take: limit }),
    prisma.review.aggregate({ where, _avg: { rating: true }, _count: { _all: true } }),
  ]);
  const paid = await paidUserIds(reviews.map((review) => review.userId));
  res.set("Cache-Control", "public, max-age=60");
  res.json({
    success: true,
    data: {
      reviews: reviews.map((review) => serializePublic(review, paid)),
      total: summary._count._all,
      average: shownAverage(summary._avg.rating, summary._count._all),
    },
  });
});

const eligibilityOf = async (userId: string) => {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, name: true, email: true, role: true, resumesCreated: true, _count: { select: { resumes: true } } },
  });
  if (!user) throw new ApiError(404, "User not found");
  return { user, eligibility: reviewEligibility(user, user._count.resumes) };
};

/** The signed-in user's review, and whether they can write one. */
export const getMyReview = asyncHandler(async (req: AuthRequest, res: Response) => {
  const [review, { eligibility }] = await Promise.all([
    prisma.review.findUnique({ where: { userId: req.user!.userId } }),
    eligibilityOf(req.user!.userId),
  ]);
  res.json({ success: true, data: { review: review ? serializeMine(review) : null, eligibility } });
});

const NOT_ELIGIBLE = {
  admin: "Admin accounts can't review the site.",
  no_cv: "Make a CV first, then tell others how it went.",
} as const;

/** Writes or changes the signed-in user's review. A changed review is checked again before it shows. */
export const saveMyReview = asyncHandler(async (req: AuthRequest, res: Response) => {
  const { user, eligibility } = await eligibilityOf(req.user!.userId);
  if (eligibility !== "ok") throw new ApiError(403, NOT_ELIGIBLE[eligibility]);
  const { consent: _consent, ...input } = parse(reviewInputSchema, req.body);

  // A reply was written to the old text, so it goes with it
  const data = { ...input, status: "pending", hiddenReason: null, reply: null, publishedAt: null } as const;
  const review = await prisma.review.upsert({ where: { userId: user.id }, create: { userId: user.id, ...data }, update: data });
  announceReview(req, user, review);
  res.json({ success: true, data: serializeMine(review) });
});

export const deleteMyReview = asyncHandler(async (req: AuthRequest, res: Response) => {
  const { count } = await prisma.review.deleteMany({ where: { userId: req.user!.userId } });
  if (!count) throw new ApiError(404, "You haven't written a review");
  res.json({ success: true, message: "Review deleted" });
});

// ---------------------------------------------------------------------------------------------
// Admin -> Reviews
// ---------------------------------------------------------------------------------------------

const adminQuerySchema = z.object({
  status: z.enum(["pending", "published", "hidden", "all"]).default("pending"),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

const withUser = { user: { select: { id: true, name: true, email: true } } } satisfies Prisma.ReviewInclude;
type ReviewWithUser = Prisma.ReviewGetPayload<{ include: typeof withUser }>;

const serializeAdmin = ({ user, ...review }: ReviewWithUser, paid: Set<string>) => ({
  _id: review.id,
  ...review,
  verifiedBuyer: paid.has(review.userId),
  user: { _id: user.id, name: user.name, email: user.email },
});

export const listReviews = asyncHandler(async (req: AuthRequest, res: Response) => {
  const { status, page, limit } = parse(adminQuerySchema, req.query);
  const where: Prisma.ReviewWhereInput = status === "all" ? {} : { status };
  const [reviews, total, pending] = await Promise.all([
    prisma.review.findMany({ where, include: withUser, orderBy: { updatedAt: "desc" }, skip: (page - 1) * limit, take: limit }),
    prisma.review.count({ where }),
    prisma.review.count({ where: { status: "pending" } }),
  ]);
  const paid = await paidUserIds(reviews.map((review) => review.userId));
  res.json({
    success: true,
    data: { reviews: reviews.map((review) => serializeAdmin(review, paid)), total, pending, page, pages: Math.max(1, Math.ceil(total / limit)) },
  });
});

/** Publishes or hides a review, or adds a public reply. The customer's words are never edited. */
export const decideReview = asyncHandler(async (req: AuthRequest, res: Response) => {
  const { status, hiddenReason, reply, seenAt } = parse(reviewDecisionSchema, req.body);
  const id = String(req.params.id);
  const review = await prisma.review.findUnique({ where: { id } });
  if (!review) throw new ApiError(404, "Review not found");
  // The customer may have changed the text while the admin was reading: nobody has checked that one yet
  const changed = () => new ApiError(409, "The customer has changed this review since you opened it. Read the new text first.");
  if (seenAt && seenAt.getTime() !== review.updatedAt.getTime()) throw changed();

  const { count } = await prisma.review.updateMany({
    where: { id, updatedAt: review.updatedAt },
    data: {
      ...(status && {
        status,
        hiddenReason: status === "hidden" ? hiddenReason : null,
        // Publishing again after hiding keeps the first date
        publishedAt: status === "published" ? review.publishedAt ?? new Date() : review.publishedAt,
      }),
      ...(reply !== undefined && { reply: reply || null }),
    },
  });
  if (!count) throw changed();
  const updated = await prisma.review.findUniqueOrThrow({ where: { id }, include: withUser });
  if (status && status !== review.status) {
    recordActivity({
      userId: review.userId,
      type: "review.checked",
      message: status === "published" ? "Review published by an admin" : status === "hidden" ? `Review hidden by an admin (${hiddenReason})` : "Review moved back to waiting by an admin",
      metadata: { reviewId: id, status, hiddenReason, reviewedBy: req.user!.email },
    });
  }
  res.json({ success: true, data: serializeAdmin(updated, await paidUserIds([updated.userId])) });
});
