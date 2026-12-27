import { test } from "node:test";
import assert from "node:assert/strict";
import { isWalletNumber, manualPaymentProblem, normalizeTransactionId, normalizeWalletNumber, sameWallet, typicalReviewMinutes } from "./manualPayment.js";

test("mobile numbers are read however they are typed", () => {
  for (const typed of ["01712345678", "+8801712345678", "8801712345678", "008801712345678", "+88 01712-345678", "1712345678", "০১৭১২৩৪৫৬৭৮", " 0171 234 5678 "]) {
    assert.equal(normalizeWalletNumber(typed), "01712345678", typed);
  }
  assert.equal(normalizeWalletNumber(undefined), "");
});

test("only Rocket numbers may have a 12th check digit", () => {
  assert.equal(isWalletNumber("rocket", "017123456789"), true);
  assert.equal(isWalletNumber("bkash", "017123456789"), false);
  assert.equal(isWalletNumber("nagad", "01712345678"), true);
  assert.equal(isWalletNumber("nagad", "01212345678"), false);
  assert.equal(sameWallet("01712345678", "017123456789"), true);
});

test("transaction IDs are upper-case without spaces", () => {
  assert.equal(normalizeTransactionId(" 9a7b 6c5d4e "), "9A7B6C5D4E");
  assert.equal(normalizeTransactionId("১২৩৪৫৬৭৮৯০"), "1234567890");
});

test("a customer's own number and a real-looking transaction ID are accepted", () => {
  const ourNumber = "01812345678";
  const check = (method: "bkash" | "nagad" | "rocket", senderNumber: string, transactionId: string) =>
    manualPaymentProblem(method, { senderNumber, transactionId, ourNumber });
  assert.equal(check("bkash", "01712345678", "9A7B6C5D4E"), null);
  assert.equal(check("nagad", "01712345678", "71R5ABCD"), null);
  assert.equal(check("rocket", "017123456789", "1234567890"), null);
  assert.match(check("bkash", "01812345678", "9A7B6C5D4E") ?? "", /not the number you sent the money to/);
  assert.match(check("bkash", "", "9A7B6C5D4E") ?? "", /you paid from/);
  assert.match(check("bkash", "12345", "9A7B6C5D4E") ?? "", /11 digits/);
  assert.match(check("bkash", "01712345678", "") ?? "", /transaction ID/);
  assert.match(check("bkash", "01712345678", "01712345678") ?? "", /looks like a mobile number/);
  assert.match(check("bkash", "01712345678", "NG-12345678") ?? "", /only letters and numbers/);
});

test("the usual checking time is the median of enough real reviews", () => {
  const submittedAt = new Date("2026-12-01T10:00:00Z");
  const after = (minutes: number) => ({ submittedAt, reviewedAt: new Date(submittedAt.getTime() + minutes * 60_000).toISOString() });
  assert.equal(typicalReviewMinutes([10, 20, 30, 40].map(after)), null);
  assert.equal(typicalReviewMinutes([10, 20, 30, 40, 5000].map(after)), 30);
  assert.equal(typicalReviewMinutes([10, 20, 30, 40, 50, 5000].map(after)), 35);
  // Payments without a review time, or with a broken one, are left out
  assert.equal(typicalReviewMinutes([...[10, 20, 30, 40].map(after), { submittedAt, reviewedAt: undefined }, { submittedAt, reviewedAt: "x" }]), null);
});
