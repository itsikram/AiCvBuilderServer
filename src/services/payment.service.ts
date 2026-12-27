import SSLCommerzPayment from "sslcommerz-lts";
import { v4 as uuidv4 } from "uuid";
import { integrations } from "./settings.service.js";
import { prisma } from "../config/database.js";
import { asJson } from "../models/Resume.js";
import { activatePremium, PASS_DAYS, type PassCycle } from "./subscription.service.js";
import { incrementMetrics } from "./analytics.service.js";
import { ApiError } from "../utils/ApiError.js";
import { recordPaymentOutcome } from "./activity.service.js";
import { cancelOrdersForPayment, fulfillOrderForPayment, reopenOrdersForPayment } from "./order.service.js";
import { bdDate, notifyUser } from "./notification.service.js";
import {
  ACCOUNT_TYPES,
  isAccountType,
  isWalletNumber,
  MANUAL_METHODS,
  manualPaymentProblem,
  METHOD_NAMES,
  normalizeTransactionId,
  normalizeWalletNumber,
  PLACEHOLDER_PREFIX,
  typicalReviewMinutes,
  type ManualMethod,
} from "./manualPayment.js";
import { Prisma, type Payment, type PaymentConfig, type PaymentProvider, type PaymentStatus, type Product } from "../generated/prisma/client.js";

const PASS_LENGTHS: Record<PassCycle, string> = { weekly: "7-day", monthly: "30-day", yearly: "1-year" };

export const isPassCycle = (value: unknown): value is PassCycle => typeof value === "string" && Object.hasOwn(PASS_DAYS, value);

/** The price of a Premium pass (7-day, 30-day or 1-year), after a coupon if one applies. */
export const calculatePrice = async (
  planSlug: string,
  billingCycle: PassCycle,
  couponCode?: string
): Promise<{ amount: number; discount: number; plan: { name: string } }> => {
  const plan = await prisma.subscriptionPlan.findFirst({ where: { slug: planSlug, isActive: true } });
  if (!plan) throw new ApiError(404, "Plan not found");
  if (!isPassCycle(billingCycle)) throw new ApiError(400, "Choose a 7-day, 30-day or 1-year pass");

  let amount = billingCycle === "yearly" ? plan.priceYearly : billingCycle === "weekly" ? plan.priceWeekly : plan.priceMonthly;
  if (billingCycle === "weekly" && !(amount > 0)) throw new ApiError(400, "The 7-day pass isn't available right now");
  let discount = 0;

  if (couponCode) {
    const coupon = await prisma.coupon.findFirst({
      where: { code: couponCode.toUpperCase(), isActive: true, validUntil: { gte: new Date() } },
    });
    if (coupon && coupon.usedCount < coupon.maxUses) {
      const applicablePlans = (coupon.applicablePlans ?? []) as string[];
      if (!applicablePlans.length || applicablePlans.includes(planSlug)) {
        discount =
          coupon.discountType === "percentage"
            ? (amount * coupon.discountValue) / 100
            : coupon.discountValue;
        // Whole taka, in the customer's favour: people type this amount into their wallet app
        const discounted = Math.max(0, Math.floor(amount - discount));
        discount = amount - discounted;
        amount = discounted;
      }
    }
  }

  return { amount, discount, plan: { name: plan.name } };
};

export interface PurchaseInput {
  planSlug?: string;
  billingCycle?: unknown;
  couponCode?: string;
  /** Buy a one-time product instead of a Premium pass */
  productSlug?: string;
  /** For services: what the customer wants, and which CV it is about */
  orderNotes?: string;
  resumeId?: string;
}

/** What a checkout is for: a Premium pass or a one-time product, with its price. */
export interface Purchase {
  label: string;
  amount: number;
  discount: number;
  planSlug: string;
  billingCycle: PassCycle | null;
  couponCode?: string;
  product?: Product;
  orderNotes?: string;
  resumeId?: string;
}

export const resolvePurchase = async (userId: string, input: PurchaseInput): Promise<Purchase> => {
  if (input.productSlug) {
    const product = await prisma.product.findFirst({ where: { slug: String(input.productSlug), isActive: true } });
    if (!product) throw new ApiError(404, "That product isn't available.");
    const notes = typeof input.orderNotes === "string" ? input.orderNotes.trim().slice(0, 4000) : "";
    let resumeId: string | undefined;
    if (input.resumeId) {
      const resume = await prisma.resume.findFirst({ where: { id: String(input.resumeId), userId }, select: { id: true } });
      if (!resume) throw new ApiError(404, "CV not found");
      resumeId = resume.id;
    }
    if (product.kind === "service" && !notes && !resumeId) {
      throw new ApiError(400, "Tell us what you need, or pick the CV this is about.");
    }
    return { label: product.name, amount: product.price, discount: 0, planSlug: product.slug, billingCycle: null, product, orderNotes: notes || undefined, resumeId };
  }
  const planSlug = String(input.planSlug || "premium");
  const billingCycle = isPassCycle(input.billingCycle) ? input.billingCycle : "monthly";
  const { amount, discount, plan } = await calculatePrice(planSlug, billingCycle, input.couponCode);
  return { label: `${plan.name} ${PASS_LENGTHS[billingCycle]} pass`, amount, discount, planSlug, billingCycle, couponCode: input.couponCode || undefined };
};

/** Records a pending payment (and, for a product, its order awaiting payment). */
export const createPendingPayment = async (
  userId: string,
  purchase: Purchase,
  provider: PaymentProvider,
  transactionId: string,
  providerData?: Record<string, unknown>,
  senderNumber?: string
) => {
  const payment = await prisma.payment.create({
    data: {
      userId,
      planSlug: purchase.planSlug,
      billingCycle: purchase.billingCycle,
      productSlug: purchase.product?.slug ?? null,
      amount: purchase.amount,
      currency: "BDT",
      provider,
      status: "pending",
      transactionId,
      senderNumber,
      providerData: providerData ? asJson(providerData) : undefined,
      couponCode: purchase.couponCode,
      discountAmount: purchase.discount,
    },
  });
  if (purchase.product) {
    await prisma.order.create({
      data: {
        userId,
        productId: purchase.product.id,
        paymentId: payment.id,
        amount: purchase.amount,
        currency: purchase.product.currency,
        notes: purchase.orderNotes,
        resumeId: purchase.resumeId,
      },
    });
  }
  return payment;
};

type PaymentRow = {
  id: string;
  userId: string | null;
  billingCycle: PassCycle | null;
  productSlug: string | null;
  couponCode: string | null;
  amount: number;
  currency: string;
};

/** Keeps the dates a pass covers on its payment, for the customer's receipt. Premium is already on, so a failure here only leaves them off. */
const recordPremiumPeriod = async (paymentId: string, cycle: PassCycle, until: Date | null) => {
  if (!until) return;
  try {
    const row = await prisma.payment.findUniqueOrThrow({ where: { id: paymentId }, select: { providerData: true } });
    await prisma.payment.update({
      where: { id: paymentId },
      data: {
        providerData: asJson({
          ...((row.providerData as Record<string, unknown> | null) ?? {}),
          premiumFrom: new Date(until.getTime() - PASS_DAYS[cycle] * 24 * 60 * 60 * 1000).toISOString(),
          premiumUntil: until.toISOString(),
        }),
      },
    });
  } catch (error) {
    console.error("Could not save the Premium dates on payment", paymentId, error);
  }
};

/** Gives what a now-completed payment bought (a pass or a product), counts the coupon and the revenue. */
export const completePayment = async (payment: PaymentRow) => {
  if (payment.productSlug) {
    await fulfillOrderForPayment(payment.id);
    await incrementMetrics({ revenue: payment.amount });
    return;
  }
  const user = payment.userId ? await prisma.user.findUnique({ where: { id: payment.userId } }) : null;
  if (user) {
    const cycle = payment.billingCycle ?? "monthly";
    await activatePremium(user, cycle);
    await recordPremiumPeriod(payment.id, cycle, user.subscriptionExpiresAt);
    notifyUser(user, {
      subject: "Payment confirmed: your Premium is active",
      heading: "Thanks, your Premium is active",
      paragraphs: [
        `We've confirmed your payment of ${payment.currency} ${payment.amount.toLocaleString("en-US")}.`,
        user.subscriptionExpiresAt ? `Premium is active until ${bdDate(user.subscriptionExpiresAt)}. It doesn't renew by itself.` : "Premium is active on your account.",
      ],
      link: { label: "Open my dashboard", path: "/dashboard" },
    });
  }

  if (payment.couponCode) {
    await prisma.coupon.updateMany({ where: { code: payment.couponCode }, data: { usedCount: { increment: 1 } } });
  }

  await incrementMetrics({ revenue: payment.amount, premiumConversions: 1 });
};

/** A payment that failed or was rejected: its order (if any) is cancelled. */
export const failPayment = async (payment: { id: string }) => {
  await cancelOrdersForPayment(payment.id);
};

export const initiateSSLCommerzPayment = async (
  userId: string,
  input: PurchaseInput,
  /** This API's public origin, which completes the default IPN URL */
  apiOrigin?: string
) => {
  const ssl = await integrations.sslcommerz({ apiOrigin });
  if (!ssl.storeId || !ssl.storePass) {
    throw new ApiError(503, "Payment gateway not configured");
  }

  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw new ApiError(404, "User not found");

  const purchase = await resolvePurchase(userId, input);
  const transactionId = `CHK-${uuidv4().slice(0, 12).toUpperCase()}`;
  await createPendingPayment(userId, purchase, "sslcommerz", transactionId);

  const sslcz = new SSLCommerzPayment(ssl.storeId, ssl.storePass, ssl.isLive);

  const paymentData = {
    total_amount: purchase.amount,
    currency: "BDT",
    tran_id: transactionId,
    success_url: ssl.successUrl,
    fail_url: ssl.failUrl,
    cancel_url: ssl.cancelUrl,
    ipn_url: ssl.ipnUrl,
    shipping_method: "NO",
    product_name: `AI CV Builder BD: ${purchase.label}`,
    product_category: purchase.product ? "Digital service" : "Subscription",
    product_profile: "non-physical-goods",
    cus_name: user.name,
    cus_email: user.email,
    cus_add1: "Dhaka",
    cus_city: "Dhaka",
    cus_country: "Bangladesh",
    cus_phone: "01700000000",
  };

  const apiResponse = await sslcz.init(paymentData);
  if (!apiResponse?.GatewayPageURL) {
    throw new ApiError(502, "Failed to initiate payment");
  }

  return { gatewayUrl: apiResponse.GatewayPageURL, transactionId };
};

/**
 * Asks SSLCommerz itself whether a payment is good. The callback's own fields prove nothing:
 * anyone can post to that address.
 */
const sslcommerzConfirms = async (payment: Payment, valId: string): Promise<boolean> => {
  const ssl = await integrations.sslcommerz();
  if (!ssl.storeId || !ssl.storePass || !valId) return false;
  const result = await new SSLCommerzPayment(ssl.storeId, ssl.storePass, ssl.isLive).validate({ val_id: encodeURIComponent(valId) });
  return (
    (result?.status === "VALID" || result?.status === "VALIDATED") &&
    result.tran_id === payment.transactionId &&
    Number(result.amount) >= payment.amount
  );
};

export const handleSSLCommerzIPN = async (body: Record<string, string>) => {
  const { tran_id, status, val_id } = body ?? {};
  // Only SSLCommerz checkouts: a bKash, Nagad or Rocket payment is approved by an admin, never here
  const payment = tran_id
    ? await prisma.payment.findFirst({ where: { transactionId: String(tran_id), provider: "sslcommerz" } })
    : null;
  if (!payment) throw new ApiError(404, "Payment not found");

  if (payment.status === "completed") return { message: "Already processed" };

  if (status === "VALID" || status === "VALIDATED") {
    if (!(await sslcommerzConfirms(payment, String(val_id ?? "")))) {
      throw new ApiError(400, "SSLCommerz did not confirm this payment");
    }
    const { count } = await prisma.payment.updateMany({
      where: { id: payment.id, status: { not: "completed" } },
      data: { status: "completed", providerData: asJson({ ...body }) },
    });
    if (!count) return { message: "Already processed" };
    await completePayment(payment);
    recordPaymentOutcome(payment, true, "confirmed by SSLCommerz");
    return { message: "Payment successful" };
  }

  const { count } = await prisma.payment.updateMany({ where: { id: payment.id, status: "pending" }, data: { status: "failed" } });
  if (!count) return { message: "Already processed" };
  await failPayment(payment);
  recordPaymentOutcome(payment, false, `failed at SSLCommerz (${status || "no status"})`, { gatewayStatus: status });
  return { message: "Payment failed" };
};

// ---------------------------------------------------------------------------------------------
// Manual payments: bKash, Nagad and Rocket. The customer sends the money to the number set in
// Admin -> Payments and submits their number and transaction ID; an admin checks it and approves
// or declines it.
// ---------------------------------------------------------------------------------------------

/** The current settings row of each manual method that has one (saving adds a row and retires the last). */
export const getMethodConfigs = async (): Promise<Partial<Record<ManualMethod, PaymentConfig>>> => {
  const rows = await prisma.paymentConfig.findMany({
    where: { provider: { in: [...MANUAL_METHODS] }, isActive: true },
    orderBy: { updatedAt: "asc" },
  });
  return Object.fromEntries(rows.map((row) => [row.provider, row]));
};

const isOpen = (config?: PaymentConfig): config is PaymentConfig & { number: string } => Boolean(config?.enabled && config.number?.trim());

/** Which wallets checkout offers right now: names only, since their numbers are for signed-in customers. */
export const openWallets = async (): Promise<ManualMethod[]> => {
  const configs = await getMethodConfigs();
  return MANUAL_METHODS.filter((method) => isOpen(configs[method]));
};

/** How long the latest payments waited to be checked (up to 30 of them, from the last 60 days). */
const recentReviewMinutes = async (): Promise<number | null> => {
  const payments = await prisma.payment.findMany({
    where: {
      provider: { in: [...MANUAL_METHODS] },
      status: { in: ["completed", "failed"] },
      createdAt: { gte: new Date(Date.now() - 60 * 24 * 3600_000) },
      NOT: { transactionId: { startsWith: PLACEHOLDER_PREFIX } },
    },
    orderBy: { createdAt: "desc" },
    take: 30,
    select: { createdAt: true, providerData: true },
  });
  return typicalReviewMinutes(
    payments.map((payment) => {
      const details = payment.providerData as { reviewedAt?: string; resubmittedAt?: string } | null;
      return { submittedAt: details?.resubmittedAt ? new Date(details.resubmittedAt) : payment.createdAt, reviewedAt: details?.reviewedAt };
    })
  );
};

/** What checkout offers: the switched-on wallets with their numbers, and cards once SSLCommerz is set up. */
export const getCheckoutMethods = async () => {
  const [configs, ssl, reviewMinutes] = await Promise.all([getMethodConfigs(), integrations.sslcommerz(), recentReviewMinutes()]);
  return {
    methods: MANUAL_METHODS.flatMap((method) => {
      const config = configs[method];
      return isOpen(config)
        ? [
            {
              method,
              name: METHOD_NAMES[method],
              number: config.number,
              accountType: config.accountType,
              accountName: config.accountName,
              instructions: config.instructions,
            },
          ]
        : [];
    }),
    card: Boolean(ssl.storeId && ssl.storePass),
    /** How long payments usually wait to be checked, measured; null until enough have been */
    reviewMinutes,
  };
};

/** Every manual method's settings for the admin page, set up or not. */
export const getMethodSettings = async () => {
  const configs = await getMethodConfigs();
  return MANUAL_METHODS.map((method) => ({
    method,
    name: METHOD_NAMES[method],
    number: configs[method]?.number ?? "",
    accountType: configs[method]?.accountType ?? "personal",
    accountName: configs[method]?.accountName ?? "",
    instructions: configs[method]?.instructions ?? "",
    enabled: isOpen(configs[method]),
    updatedAt: configs[method]?.updatedAt ?? null,
  }));
};

export const saveMethodSettings = async (method: ManualMethod, input: Record<string, unknown>, adminId: string) => {
  const enabled = input.enabled !== false;
  const number = normalizeWalletNumber(input.number);
  // A method that is off may be saved without a number
  if ((enabled || number) && !isWalletNumber(method, number)) {
    throw new ApiError(400, `Enter your ${METHOD_NAMES[method]} number as 11 digits, like 017XXXXXXXX.`);
  }
  if (input.accountType !== undefined && !isAccountType(input.accountType)) {
    throw new ApiError(400, `Account type must be ${ACCOUNT_TYPES.join(", ")}`);
  }
  const previous = (await getMethodConfigs())[method];
  return prisma.$transaction(async (tx) => {
    await tx.paymentConfig.updateMany({ where: { provider: method, isActive: true }, data: { isActive: false } });
    return tx.paymentConfig.create({
      data: {
        provider: method,
        number,
        accountType: isAccountType(input.accountType) ? input.accountType : previous?.accountType ?? "personal",
        // An admin page loaded before this field existed doesn't send it: keep the saved name
        accountName: typeof input.accountName === "string" ? input.accountName.trim().slice(0, 80) : previous?.accountName ?? "",
        instructions: typeof input.instructions === "string" ? input.instructions.trim().slice(0, 1000) : "",
        enabled,
        isActive: true,
        updatedById: adminId,
      },
    });
  });
};

const duplicateTransaction = () =>
  new ApiError(409, "This transaction ID has already been submitted. If it's yours, it is on your Billing page.", true, undefined, "TRX_DUPLICATE");

/** How often a customer can ask for the same declined payment to be checked again. */
const MAX_RESUBMISSIONS = 2;

/** Whether a checkout is for exactly what an earlier payment was for. */
const isSameItem = (payment: Payment, input: PurchaseInput) =>
  input.productSlug
    ? payment.productSlug === String(input.productSlug)
    : !payment.productSlug &&
      payment.planSlug === String(input.planSlug || "premium") &&
      payment.billingCycle === (isPassCycle(input.billingCycle) ? input.billingCycle : "monthly");

/**
 * The price the checkout showed, when it isn't the real one: the price or coupon can change between
 * showing the amount and submitting. It comes from the customer's browser, so it is a claim, not proof.
 */
const differentAmount = (shown: unknown, real: number) => {
  const amount = Number(shown);
  return Number.isFinite(amount) && amount > 0 && amount !== real ? Math.round(amount) : undefined;
};

/**
 * A customer's own declined payment, submitted again with the same transaction ID: back to waiting,
 * with the earlier decision kept for the admin who looks at it next. The transaction ID is unique, so
 * without this "check it and submit again" would always be refused. The wallet, the length of a pass
 * and a forgotten coupon can be corrected. An order belongs to its product, so that can't change.
 */
const resubmitDeclinedPayment = async (
  existing: Payment,
  method: ManualMethod,
  senderNumber: string,
  /** Our number for the wallet chosen now */
  ourNumber: string | null | undefined,
  /** Only when the customer changed or added something */
  purchase: Purchase | undefined,
  shown: unknown
) => {
  const wasPass = !existing.productSlug;
  const otherPass = purchase && (purchase.planSlug !== existing.planSlug || purchase.billingCycle !== existing.billingCycle);
  if (purchase && (wasPass ? Boolean(purchase.product) : purchase.product?.slug !== existing.productSlug)) {
    throw new ApiError(
      409,
      "This transaction ID was submitted for something else. Don't pay again: contact us and we'll sort it out.",
      true,
      undefined,
      "TRX_OTHER_ITEM"
    );
  }
  const details = (existing.providerData as Record<string, unknown> | null) ?? {};
  const resubmissions = Number(details.resubmissions) || 0;
  if (resubmissions >= MAX_RESUBMISSIONS) {
    throw new ApiError(
      409,
      "We've already checked this payment again and couldn't confirm it. Please contact us with a screenshot of your payment message.",
      true,
      undefined,
      "TRX_CHECKED_AGAIN"
    );
  }
  // The first submission's price stays, unless they correct the pass or add the coupon they left out
  const addsCoupon = purchase && purchase.discount > 0 && !existing.discountAmount && purchase.amount + purchase.discount === existing.amount;
  const repriced = wasPass && (otherPass || addsCoupon) ? purchase : undefined;
  const { count } = await prisma.payment.updateMany({
    where: { id: existing.id, status: "failed" },
    data: {
      status: "pending",
      senderNumber,
      provider: method,
      ...(repriced && {
        planSlug: repriced.planSlug,
        billingCycle: repriced.billingCycle,
        amount: repriced.amount,
        discountAmount: repriced.discount,
        couponCode: repriced.couponCode ?? null,
      }),
      providerData: asJson({
        ...details,
        ...(existing.provider !== method && { sentTo: ourNumber }),
        ...(repriced && { shownAmount: differentAmount(shown, repriced.amount) }),
        declineReason: "",
        previousDecline: details.declineReason || "Declined without a reason",
        resubmissions: resubmissions + 1,
        resubmittedAt: new Date().toISOString(),
      }),
    },
  });
  if (!count) throw duplicateTransaction();
  await reopenOrdersForPayment(existing.id);
  if (purchase?.orderNotes || purchase?.resumeId) {
    await prisma.order.updateMany({
      where: { paymentId: existing.id, status: "awaiting_payment" },
      data: { ...(purchase.orderNotes && { notes: purchase.orderNotes }), ...(purchase.resumeId && { resumeId: purchase.resumeId }) },
    });
  }
  return prisma.payment.findUniqueOrThrow({ where: { id: existing.id } });
};

/** Records a payment the customer says they made, for an admin to review. */
export const submitManualPayment = async (
  userId: string,
  method: ManualMethod,
  details: { senderNumber: unknown; transactionId: unknown; shownAmount?: unknown },
  input: PurchaseInput
) => {
  const config = (await getMethodConfigs())[method];
  const senderNumber = normalizeWalletNumber(details.senderNumber);
  const transactionId = normalizeTransactionId(details.transactionId);
  const problem = manualPaymentProblem(method, { senderNumber, transactionId, ourNumber: config?.number });
  if (problem) throw new ApiError(400, problem);

  const existing = await prisma.payment.findUnique({ where: { transactionId } });
  if (existing && (existing.userId !== userId || existing.status !== "failed")) throw duplicateTransaction();
  // Asking for another look at money already sent works even if that wallet or item is no longer offered
  const sameAgain = existing && existing.provider === method && isSameItem(existing, input);
  if (sameAgain && !(input.couponCode && !existing.discountAmount) && !input.orderNotes && !input.resumeId) {
    return resubmitDeclinedPayment(existing, method, senderNumber, config?.number, undefined, undefined);
  }
  if (!sameAgain && !isOpen(config)) throw new ApiError(503, `${METHOD_NAMES[method]} payments aren't available right now. Please choose another method.`);
  const purchase = await resolvePurchase(userId, input);
  if (existing) return resubmitDeclinedPayment(existing, method, senderNumber, config?.number, purchase, details.shownAmount);
  try {
    return await createPendingPayment(
      userId,
      purchase,
      method,
      transactionId,
      // The money is already sent, so the payment is taken at any price; the admin sees what the browser says it asked for
      { sentTo: config?.number, submittedAt: new Date().toISOString(), shownAmount: differentAmount(details.shownAmount, purchase.amount) },
      senderNumber
    );
  } catch (error) {
    // The same ID submitted twice at the same moment
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") throw duplicateTransaction();
    throw error;
  }
};

const alreadyReviewed = () => new ApiError(409, "This payment has already been reviewed. Reload the page to see its status.");

/**
 * An admin's decision. Approving gives what was bought exactly once: the status changes in one
 * conditional update, so a second click or a second admin changes nothing. A declined payment can
 * still be approved later (the money turned up); an approved one can't be declined.
 */
export const reviewPayment = async (
  id: string,
  /** seenAt: the payment's updatedAt when the admin's page loaded it */
  decision: {
    status?: unknown;
    note?: unknown;
    seenAt?: unknown;
    /** Whether the amount the checkout showed is what arrived, when it isn't the price */
    receivedShown?: unknown;
  },
  admin: { userId: string; email: string }
) => {
  const { status } = decision;
  if (status !== "completed" && status !== "failed") throw new ApiError(400, "Status must be completed or failed");
  const payment = await prisma.payment.findUnique({ where: { id }, include: { user: { select: { id: true, name: true, email: true } } } });
  if (!payment) throw new ApiError(404, "Payment not found");

  const approve = status === "completed";
  const note = typeof decision.note === "string" ? decision.note.trim().slice(0, 1000) : "";
  const open: PaymentStatus[] = approve ? ["pending", "failed", "cancelled"] : ["pending"];
  if (!open.includes(payment.status)) throw alreadyReviewed();
  // A customer can correct a declined payment, also its pass, so an admin decides only on what they saw
  if (typeof decision.seenAt === "string" && new Date(decision.seenAt).getTime() !== payment.updatedAt.getTime()) {
    throw new ApiError(409, "This payment has changed since you opened it. Check it again before you decide.");
  }
  // Only the admin can tell which amount arrived. It then counts in the totals, on the order and on the receipt.
  const details = (payment.providerData as Record<string, unknown> | null) ?? {};
  const shown = Number(details.shownAmount);
  const answered = approve && shown > 0 && typeof decision.receivedShown === "boolean";
  const amount = answered && decision.receivedShown ? shown : payment.amount;
  const { count } = await prisma.payment.updateMany({
    where: { id, status: { in: open }, updatedAt: payment.updatedAt },
    data: {
      status,
      ...(amount !== payment.amount && { amount, discountAmount: 0 }),
      providerData: asJson({
        ...details,
        ...(answered && { shownAmount: undefined }),
        // The customer sees why a payment was declined; a note on an approved one is for admins
        reviewNotes: approve ? note : "",
        declineReason: approve ? "" : note,
        reviewedBy: admin.userId,
        reviewedByEmail: admin.email,
        reviewedAt: new Date().toISOString(),
      }),
    },
  });
  if (!count) throw alreadyReviewed();

  const method = METHOD_NAMES[payment.provider];
  if (approve) {
    // An earlier decline cancelled the order, and it may still be cancelled when the payment is waiting again
    await reopenOrdersForPayment(payment.id);
    if (amount !== payment.amount) await prisma.order.updateMany({ where: { paymentId: payment.id }, data: { amount } });
    await completePayment({ ...payment, amount });
  } else {
    await failPayment(payment);
    if (payment.user) {
      notifyUser(payment.user, {
        subject: "We couldn't confirm your payment",
        heading: "We couldn't confirm your payment",
        paragraphs: [
          `We checked our ${method} account for ${payment.currency} ${payment.amount.toLocaleString("en-US")} with transaction ID ${payment.transactionId}, but couldn't confirm it.`,
          ...(note ? [`Reason: ${note}`] : []),
          "If you did send the money, check the transaction ID in your payment message and submit it again, or contact us with a screenshot.",
        ],
        link: { label: "Open billing", path: "/dashboard/billing" },
      });
    }
  }
  recordPaymentOutcome({ ...payment, amount }, approve, `${approve ? "approved" : "declined"} by an admin (${method})`, {
    reviewNotes: note || undefined,
    reviewedBy: admin.email,
  });
  return prisma.payment.findUniqueOrThrow({ where: { id }, include: { user: { select: { id: true, name: true, email: true } } } });
};

/** Checkouts that were opened but have no payment behind them (a gateway page left, or the old Nagad placeholder). */
export const UNPAID_CHECKOUT = [
  { status: "pending", provider: "sslcommerz" },
  { status: "pending", transactionId: { startsWith: PLACEHOLDER_PREFIX } },
] satisfies Prisma.PaymentWhereInput[];

/** What each payment was for, in words ("Premium 30-day pass", or the product's name). */
export const paymentItemNames = async (payments: Array<Pick<Payment, "id" | "planSlug" | "billingCycle" | "productSlug">>) => {
  const [products, plans] = await Promise.all([
    prisma.product.findMany({ where: { slug: { in: payments.flatMap((p) => p.productSlug ?? []) } }, select: { slug: true, name: true } }),
    prisma.subscriptionPlan.findMany({ select: { slug: true, name: true } }),
  ]);
  const names = new Map([...products, ...plans].map((row) => [row.slug, row.name]));
  return new Map(
    payments.map((p) => [
      p.id,
      p.productSlug
        ? names.get(p.productSlug) ?? p.productSlug
        : `${names.get(p.planSlug) ?? p.planSlug}${p.billingCycle ? ` ${PASS_LENGTHS[p.billingCycle]} pass` : ""}`,
    ])
  );
};
