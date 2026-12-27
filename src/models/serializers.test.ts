import { test } from "node:test";
import assert from "node:assert/strict";
import type { Payment } from "../generated/prisma/client.js";
import { serializeMyPayment } from "./serializers.js";

const payment = (fields: Partial<Payment>) =>
  ({ id: "p1", amount: 199, discountAmount: 0, couponCode: null, status: "pending", providerData: null, ...fields }) as Payment;

test("a customer sees the lower amount the checkout asked for, without a discount that doesn't add up", () => {
  const mine = serializeMyPayment(payment({ discountAmount: 20, couponCode: "OLD20", providerData: { shownAmount: 159 } }), "Premium");
  assert.equal(mine.amount, 159);
  assert.equal(mine.discountAmount, 0);
  assert.equal(mine.couponCode, undefined);
});

test("a receipt never shows more than the price, whatever the browser claimed", () => {
  for (const shownAmount of [5000, 0, -5, "abc", undefined]) {
    assert.equal(serializeMyPayment(payment({ providerData: { shownAmount } as Payment["providerData"] }), "Premium").amount, 199, String(shownAmount));
  }
});

test("admin notes stay with the admins, and the decline reason shows only while declined", () => {
  const data = { reviewNotes: "looks odd", reviewedByEmail: "a@b.c", declineReason: "Not found" };
  const declined = serializeMyPayment(payment({ status: "failed", providerData: data }), "Premium");
  assert.equal(declined.declineReason, "Not found");
  assert.ok(!JSON.stringify(declined).includes("looks odd") && !JSON.stringify(declined).includes("a@b.c"));
  assert.equal(serializeMyPayment(payment({ status: "completed", providerData: data }), "Premium").declineReason, undefined);
});
