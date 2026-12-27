import { test } from "node:test";
import assert from "node:assert/strict";
import { reviewDecisionSchema, reviewEligibility, reviewInputSchema, shownAverage } from "./reviewRules.js";

const good = { rating: 4, text: "I made my first CV in one evening and sent it the same night.", displayName: "Rahim U.", detail: "Fresher, Rajshahi", language: "en", consent: true };
const problem = (input: unknown) => {
  const result = reviewInputSchema.safeParse(input);
  return result.success ? null : result.error.errors[0].message;
};

test("a normal review is accepted, in English and Bangla", () => {
  assert.equal(problem(good), null);
  assert.equal(problem({ ...good, text: "সিভি বানানো খুব সহজ ছিল, ধন্যবাদ।", displayName: "রহিম", detail: "", language: "bn" }), null);
  assert.equal(problem({ ...good, detail: undefined }), null);
});

test("the text is tidied, keeping paragraphs and Bangla joiners", () => {
  const result = reviewInputSchema.parse({ ...good, text: "  Good tool.\r\n\r\n\r\n\r\nWorks on my\tphone.\u202E ", displayName: " Rahim \n  U. " });
  assert.equal(result.text, "Good tool.\n\nWorks on my phone.");
  assert.equal(result.displayName, "Rahim U.");
  const joiner = "র\u200D্যাব নিয়ে লেখা সিভিটা ভালো হয়েছে";
  assert.equal(reviewInputSchema.parse({ ...good, text: joiner }).text, joiner);
});

test("stars, length and consent are required", () => {
  for (const rating of [0, 6, 4.5, "5", undefined]) assert.ok(problem({ ...good, rating }), String(rating));
  assert.match(problem({ ...good, text: "Nice" }) ?? "", /at least 15/);
  assert.match(problem({ ...good, text: `${" ".repeat(30)}Nice` }) ?? "", /at least 15/);
  assert.match(problem({ ...good, text: "a".repeat(1001) }) ?? "", /1,000/);
  assert.match(problem({ ...good, consent: false }) ?? "", /Tick the box/);
  assert.match(problem({ ...good, consent: undefined }) ?? "", /Tick the box/);
  assert.match(problem({ ...good, displayName: "R" }) ?? "", /name to show/);
});

test("contact details and links are turned away, ordinary numbers are not", () => {
  for (const text of ["Call me on 01712-345678 for CV help", "Call me on +88 017 1234 5678 for help", "Call me on +880 1712-345678 for help", "Call me on +880-1712345678 for help", "Mobile 01712.345678 any time", "ফোন করুন ০১৭১২৩৪৫৬৭৮ নম্বরে এখনই", "Write to me at rahim@example.com today"]) {
    assert.match(problem({ ...good, text }) ?? "", /phone numbers and email/, text);
  }
  for (const text of ["Better prices at https://example.com today", "Visit www.example today for CV help", "See cheapcv.xyz for a better deal"]) {
    assert.match(problem({ ...good, text }) ?? "", /links/, text);
  }
  assert.match(problem({ ...good, displayName: "01712345678" }) ?? "", /phone numbers/);
  assert.equal(problem({ ...good, text: "Paid 99 taka in 2026, got 5 interviews. SSC 2018, HSC 2020." }), null);
  assert.equal(problem({ ...good, text: "Applied 10-12-2026, joined 01.01.2027 with 100 1500 taka more." }), null);
});

test("a review can only be hidden with a reason", () => {
  assert.equal(reviewDecisionSchema.safeParse({ status: "hidden" }).success, false);
  assert.equal(reviewDecisionSchema.safeParse({ status: "hidden", hiddenReason: "too_critical" }).success, false);
  assert.equal(reviewDecisionSchema.safeParse({ status: "hidden", hiddenReason: "spam" }).success, true);
  assert.equal(reviewDecisionSchema.safeParse({ status: "published" }).success, true);
  assert.equal(reviewDecisionSchema.safeParse({ reply: "Thank you" }).success, true);
});

test("only customers who made a CV can review, and admins can't", () => {
  assert.equal(reviewEligibility({ role: "user", resumesCreated: 0 }, 0), "no_cv");
  assert.equal(reviewEligibility({ role: "user", resumesCreated: 1 }, 0), "ok");
  assert.equal(reviewEligibility({ role: "user", resumesCreated: 0 }, 1), "ok");
  assert.equal(reviewEligibility({ role: "admin", resumesCreated: 5 }, 5), "admin");
});

test("the average shows only once there are enough reviews", () => {
  assert.equal(shownAverage(5, 2), null);
  assert.equal(shownAverage(null, 0), null);
  assert.equal(shownAverage(4.6666, 3), 4.7);
});
