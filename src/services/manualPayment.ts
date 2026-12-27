// Manual mobile-wallet payments: the customer sends money to the number shown at checkout, then
// submits the number they paid from and the transaction ID for an admin to check. This file only
// holds the rules for those values (no database), so it can be tested on its own.

export const MANUAL_METHODS = ["bkash", "nagad", "rocket"] as const;
export type ManualMethod = (typeof MANUAL_METHODS)[number];

export const METHOD_NAMES: Record<ManualMethod | "sslcommerz", string> = {
  bkash: "bKash",
  nagad: "Nagad",
  rocket: "Rocket",
  sslcommerz: "SSLCommerz",
};

export const ACCOUNT_TYPES = ["personal", "merchant", "agent"] as const;
export type AccountType = (typeof ACCOUNT_TYPES)[number];

export const isManualMethod = (value: unknown): value is ManualMethod => (MANUAL_METHODS as readonly unknown[]).includes(value);
export const isAccountType = (value: unknown): value is AccountType => (ACCOUNT_TYPES as readonly unknown[]).includes(value);

/**
 * Transaction IDs the old Nagad placeholder made up ("NG-..."). Nobody paid for those, so they are
 * not payments to review.
 */
export const PLACEHOLDER_PREFIX = "NG-";

const asciiDigits = (value: string) => value.replace(/[০-৯]/g, (digit) => String("০১২৩৪৫৬৭৮৯".indexOf(digit)));

/** A Bangladeshi mobile number as 01XXXXXXXXX, from the usual ways people type it (+880, spaces, Bangla digits). */
export const normalizeWalletNumber = (value: unknown): string =>
  asciiDigits(String(value ?? ""))
    .replace(/[\s\-().]/g, "")
    .replace(/^(?:\+|00)?88(?=01)/, "")
    .replace(/^(?:\+|00)?880?(?=1[3-9]\d{8}$)/, "0")
    .replace(/^(?=1[3-9]\d{8}$)/, "0");

/** 11 digits; a Rocket account number may also have its 12th check digit. */
export const isWalletNumber = (method: ManualMethod, number: string): boolean =>
  /^01[3-9]\d{8}$/.test(number) || (method === "rocket" && /^01[3-9]\d{9}$/.test(number));

/** The same account, whether or not a Rocket number was typed with its check digit. */
export const sameWallet = (a: string, b: string): boolean => a.slice(0, 11) === b.slice(0, 11);

/** Transaction IDs are stored upper-case without spaces, so the same one can't be used twice. */
export const normalizeTransactionId = (value: unknown): string => asciiDigits(String(value ?? "")).replace(/\s+/g, "").toUpperCase();

/** Letters and digits only; the wallets use 8 to 10, with room for changes on their side. */
export const isTransactionId = (value: string): boolean => /^[A-Z0-9]{6,20}$/.test(value);

/** Fewer reviewed payments than this say nothing about how long a check takes. */
export const MIN_REVIEW_SAMPLES = 5;

/**
 * How long payments really waited to be checked: the median, in minutes, so one slow night doesn't
 * decide it. Null when too few have been checked; checkout then shows no figure.
 */
export const typicalReviewMinutes = (reviews: Array<{ submittedAt: Date; reviewedAt: unknown }>): number | null => {
  const minutes = reviews
    .map(({ submittedAt, reviewedAt }) => (new Date(String(reviewedAt)).getTime() - submittedAt.getTime()) / 60_000)
    .filter((value) => Number.isFinite(value) && value >= 0)
    .sort((a, b) => a - b);
  if (minutes.length < MIN_REVIEW_SAMPLES) return null;
  const middle = Math.floor(minutes.length / 2);
  return Math.max(1, Math.round(minutes.length % 2 ? minutes[middle] : (minutes[middle - 1] + minutes[middle]) / 2));
};

/** What is wrong with a submitted payment, in words for the customer; null when it looks right. */
export const manualPaymentProblem = (
  method: ManualMethod,
  { senderNumber, transactionId, ourNumber }: { senderNumber: string; transactionId: string; ourNumber?: string | null }
): string | null => {
  const name = METHOD_NAMES[method];
  if (!senderNumber) return `Enter the ${name} number you paid from.`;
  if (!isWalletNumber(method, senderNumber)) return `Enter the ${name} number you paid from as 11 digits, like 017XXXXXXXX.`;
  if (ourNumber && sameWallet(senderNumber, normalizeWalletNumber(ourNumber))) {
    return `Enter the ${name} number you paid from, not the number you sent the money to.`;
  }
  if (!transactionId) return "Enter the transaction ID (TrxID) from your payment message.";
  if (/^01[3-9]\d{8}$/.test(transactionId)) return "That looks like a mobile number. Enter the transaction ID (TrxID) from your payment message.";
  if (!isTransactionId(transactionId)) return "Check the transaction ID: it has only letters and numbers, usually 8 to 10 of them.";
  return null;
};
