import { test } from "node:test";
import assert from "node:assert/strict";
import { whatsappNumber } from "./whatsapp.js";

test("Bangladeshi numbers get the country code, however they are typed", () => {
  for (const typed of ["01712345678", "+880 1712-345678", "8801712345678", "০১৭১২৩৪৫৬৭৮"]) {
    assert.equal(whatsappNumber(typed), "8801712345678", typed);
  }
});

test("other countries' numbers are kept, and anything else hides the button", () => {
  assert.equal(whatsappNumber("+971 50 123 4567"), "971501234567");
  for (const typed of [undefined, null, "", "call me", "017123", "0123456789"]) assert.equal(whatsappNumber(typed), "", String(typed));
});
