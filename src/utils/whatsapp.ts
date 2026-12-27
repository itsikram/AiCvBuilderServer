import { normalizeWalletNumber } from "../services/manualPayment.js";

/**
 * A WhatsApp number as wa.me links need it: digits with the country code, no "+" (8801712345678).
 * Bangladeshi numbers may be typed the usual ways (017..., +880..., Bangla digits). "" when it
 * isn't a number, so the site never shows a button that opens nothing.
 */
export const whatsappNumber = (value: string | undefined | null): string => {
  const local = normalizeWalletNumber(value);
  if (/^01[3-9]\d{8}$/.test(local)) return `88${local}`;
  const international = local.replace(/^(?:\+|00)/, "");
  return /^[1-9]\d{9,14}$/.test(international) ? international : "";
};
