import { z } from "zod";

// The rules for customer reviews (no database), so they can be tested on their own.
//
// Reviews are only worth showing if they are real, so the rules protect that: only someone who has
// made a CV here can write one, admins can't, there is one per account, and an admin can hide a
// review only for one of HIDDEN_REASONS. "It is critical" is deliberately not among them.

export const HIDDEN_REASONS = ["spam", "abusive", "private_info", "not_genuine"] as const;
export type HiddenReason = (typeof HIDDEN_REASONS)[number];

/** An average of one or two reviews says little, so the public pages show it from this many on. */
export const MIN_REVIEWS_FOR_AVERAGE = 3;

// Invisible and direction-changing characters, which could make a name or text read differently.
// The zero-width joiners (200C, 200D) are kept: Bangla spelling uses them.
const HIDDEN_CHARACTERS = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u200B\u200E\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;

const oneLine = (value: string) => value.replace(/\s+/g, " ").replace(HIDDEN_CHARACTERS, "").trim();
const paragraphs = (value: string) =>
  value
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, " ")
    .replace(HIDDEN_CHARACTERS, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

const LINK = /https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|net|org|info|xyz|online|shop|site|link|ly|me)\b/i;
const EMAIL = /[^\s@]+@[^\s@]+\.[a-z]{2,}/i;
/** A Bangladeshi mobile number, also with spaces, dashes or Bangla digits */
const PHONE = /(?:\+?88|৮৮)?[\s-]?[0০][\s-]?[1১][\s-]?[3-9৩-৯](?:[\s.-]?[0-9০-৯]){8}/;

const noContactDetails = (value: string, ctx: z.RefinementCtx) => {
  if (EMAIL.test(value) || PHONE.test(value)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Leave out phone numbers and email addresses: reviews are public." });
  } else if (LINK.test(value)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Leave out links: reviews with links aren't shown." });
  }
};

export const reviewInputSchema = z.object({
  rating: z.number({ required_error: "Choose 1 to 5 stars", invalid_type_error: "Choose 1 to 5 stars" }).int().min(1, "Choose 1 to 5 stars").max(5, "Choose 1 to 5 stars"),
  text: z
    .string({ required_error: "Write a few words about your experience" })
    .max(4000, "Keep your review under 1,000 characters")
    .transform(paragraphs)
    .pipe(
      z
        .string()
        .min(15, "Write a few words about your experience (at least 15 characters)")
        .max(1000, "Keep your review under 1,000 characters")
        .superRefine(noContactDetails)
    ),
  displayName: z
    .string({ required_error: "Enter the name to show with your review" })
    .max(200, "Use a name of up to 60 characters")
    .transform(oneLine)
    .pipe(z.string().min(2, "Enter the name to show with your review").max(60, "Use a name of up to 60 characters").superRefine(noContactDetails)),
  /** Who they are, in their own words: "Fresher, Rajshahi" */
  detail: z
    .string()
    .max(300, "Use up to 80 characters")
    .default("")
    .transform(oneLine)
    .pipe(z.string().max(80, "Use up to 80 characters").superRefine(noContactDetails)),
  language: z.enum(["en", "bn"]).default("en"),
  /** They agreed that the review, name and detail are shown publicly */
  consent: z.literal(true, { errorMap: () => ({ message: "Tick the box to agree that your review is shown on the site." }) }),
});

export const reviewDecisionSchema = z
  .object({
    status: z.enum(["pending", "published", "hidden"]).optional(),
    hiddenReason: z.enum(HIDDEN_REASONS).optional(),
    /** The review's `updatedAt` as the admin saw it, so a newer text is never published unread */
    seenAt: z.coerce.date().optional(),
    reply: z.string().max(4000).transform(paragraphs).pipe(z.string().max(1000, "Keep the reply under 1,000 characters")).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.status === "hidden" && !value.hiddenReason) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["hiddenReason"],
        message: "Choose why this review is hidden. Critical but genuine reviews should be published.",
      });
    }
  });

/** Whether a user may review, or why not. */
export const reviewEligibility = (user: { role: string; resumesCreated: number }, savedCvs: number): "ok" | "admin" | "no_cv" => {
  if (user.role === "admin") return "admin";
  return user.resumesCreated > 0 || savedCvs > 0 ? "ok" : "no_cv";
};

/** The average as shown (one decimal), or null while there are too few reviews to mean anything. */
export const shownAverage = (average: number | null | undefined, count: number): number | null =>
  average == null || count < MIN_REVIEWS_FOR_AVERAGE ? null : Math.round(average * 10) / 10;
