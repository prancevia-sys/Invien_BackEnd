const express = require("express");
const crypto = require("crypto");
const {
  FieldValue,
  requireFirebaseUser,
  isUserAuthorizedForCompany,
  getAdminFirestore,
  isFirebaseAdminConfigured,
} = require("./firebaseAdmin");

/**
 * Authoritative server-side Razorpay pricing catalog (INR for India, USD for Non-India).
 * Prevents client-side amount tampering during checkout & fulfillment.
 */
const GST_RATE_INDIA = 0.18;
const GST_RATE = GST_RATE_INDIA;

const RAZORPAY_PLAN_CATALOG = {
  FreeTrial: {
    id: "FreeTrial",
    title: "Free Trial",
    fullPriceINR: 0,
    fullPriceUSD: 0,
    creditCost: 0,
    activationFeeUsingCreditsINR: 0,
    validityDays: 65,
    isFree: true,
  },
  Starter: {
    id: "Starter",
    title: "Starter Plan",
    fullPriceINR: 499,
    fullPriceUSD: 8,
    creditCost: 499,
    activationFeeUsingCreditsINR: 10,
    validityDays: 30,
    isFree: false,
  },
  Standard: {
    id: "Standard",
    title: "Standard Plan",
    fullPriceINR: 799,
    fullPriceUSD: 14,
    creditCost: 799,
    activationFeeUsingCreditsINR: 20,
    validityDays: 30,
    isFree: false,
  },
};

const normalizePlanTier = (tier = "Starter") => {
  const s = String(tier || "").toLowerCase();
  if (s.includes("free") || s.includes("trial")) return "FreeTrial";
  if (s.includes("standard")) return "Standard";
  return "Starter";
};

const normalizePaidPlanTier = (tier = "Starter") => {
  const s = String(tier || "").toLowerCase();
  if (s.includes("standard")) return "Standard";
  return "Starter";
};

const roundCurrency = (val) => Number((Number(val) || 0).toFixed(2));
const roundCurrencyINR = roundCurrency;

const isIndividualAccountType = (accountType = "Company") => {
  const s = String(accountType || "").toLowerCase();
  return s.includes("individual") || s.includes("student");
};

const getFreeTrialCreditsForAccountType = (accountType = "Company") => {
  return isIndividualAccountType(accountType) ? 1000 : 1600;
};

const getInternationalActivationFeeUSD = (accountType = "Company") => {
  // Non-Indian activation charge: $2 for Company, $1 for Individual
  return isIndividualAccountType(accountType) ? 1 : 2;
};

const isPhoneExplicitlyNonIndian = (phone = "") => {
  const trimmed = String(phone || "").trim();
  if (!trimmed.startsWith("+")) return false;
  const digits = trimmed.replace(/[^0-9]/g, "");
  return digits.length >= 7 && !digits.startsWith("91");
};

const resolveBillingContext = (existingData = null, requestedCurrency = "") => {
  const reqCurr = String(requestedCurrency || "").trim().toUpperCase();
  if (existingData && typeof existingData === "object") {
    const explicitCurr = String(existingData.billingCurrency || existingData.currency || "")
      .trim()
      .toUpperCase();
    if (explicitCurr === "USD") {
      return {
        currency: "USD",
        billingRegion: "international",
        isInternational: true,
        country: String(existingData.country || "International").trim() || "International",
      };
    }
    if (explicitCurr === "INR") {
      return {
        currency: "INR",
        billingRegion: "india",
        isInternational: false,
        country: String(existingData.country || "India").trim() || "India",
      };
    }

    const countryRaw = String(existingData.country || existingData.billingCountry || "").trim();
    if (countryRaw) {
      const lower = countryRaw.toLowerCase();
      const isIndia = lower === "india" || lower === "in" || lower === "bharat";
      return {
        currency: isIndia ? "INR" : "USD",
        billingRegion: isIndia ? "india" : "international",
        isInternational: !isIndia,
        country: countryRaw,
      };
    }

    if (isPhoneExplicitlyNonIndian(existingData.contactNumber || existingData.mobile || existingData.phone)) {
      return {
        currency: "USD",
        billingRegion: "international",
        isInternational: true,
        country: "International",
      };
    }
  }

  if (reqCurr === "USD") {
    return {
      currency: "USD",
      billingRegion: "international",
      isInternational: true,
      country: "International",
    };
  }

  return {
    currency: "INR",
    billingRegion: "india",
    isInternational: false,
    country: String(existingData?.country || "India").trim() || "India",
  };
};

const formatInvoiceNumber = (now = new Date(), paymentId = "") => {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  const cleanSuffix = String(paymentId || "")
    .replace(/^pay_/i, "")
    .replace(/[^a-zA-Z0-9]/g, "")
    .slice(-6)
    .toUpperCase();
  const suffix = cleanSuffix || String(now.getTime()).slice(-6);
  return `INV-${y}${m}-${suffix}`;
};

const formatDisplayAmount = (amount = 0, currency = "INR") => {
  const val = roundCurrency(amount).toFixed(2);
  return String(currency).toUpperCase() === "USD" ? `$${val} USD` : `Rs. ${val}`;
};

const hasCompanyUsedActivationFee = (existingData = {}) => {
  return Boolean(
    existingData.activationFeeUsed === true ||
      existingData.subscriptionCompleted === true ||
      Number(existingData.totalCreditsUsed ?? 0) > 0 ||
      Boolean(existingData.lastPaymentId && existingData.lastPaymentId !== "FREE_TRIAL") ||
      Boolean(
        existingData.planTier &&
          String(existingData.planTier).toLowerCase() !== "freetrial"
      )
  );
};

const getSpendableCreditsFromCompany = (existingData = {}, nowMs = Date.now()) => {
  const rawBalance = Math.max(0, Number(existingData.walletBalance ?? 0));
  const expiryIso = existingData.creditsExpiryDate;
  if (expiryIso) {
    const expiryMs = new Date(expiryIso).getTime();
    if (!Number.isNaN(expiryMs) && nowMs > expiryMs) {
      return { spendableCredits: 0, isCreditsExpired: true, rawBalance };
    }
  }
  return { spendableCredits: rawBalance, isCreditsExpired: false, rawBalance };
};

const resolveAuthoritativeCheckout = ({
  tierKey = "Starter",
  existingData = null,
  useCredits = false,
  requestedMode = "",
  requestedCurrency = "",
  accountTypeOverride = "",
}) => {
  const key = normalizePaidPlanTier(tierKey);
  const plan = RAZORPAY_PLAN_CATALOG[key] || RAZORPAY_PLAN_CATALOG.Starter;
  const billing = resolveBillingContext(existingData, requestedCurrency);
  const isInternational = billing.isInternational;
  const currency = billing.currency;
  const resolvedAccountType = String(
    accountTypeOverride || existingData?.accountType || "Company"
  ).trim();
  const creditCost = Number(plan.creditCost || plan.fullPriceINR);
  const fullPriceAmount = isInternational
    ? Number(plan.fullPriceUSD)
    : Number(plan.fullPriceINR);
  const fullPriceINR = Number(plan.fullPriceINR);
  const taxRate = isInternational ? 0 : GST_RATE_INDIA;
  const taxLabel = isInternational
    ? "Export of Digital Services (0% IGST)"
    : "GST (18%)";
  const accountActivationFee = isInternational
    ? getInternationalActivationFeeUSD(resolvedAccountType)
    : Number(plan.activationFeeUsingCreditsINR);
  const modeStr = String(requestedMode || "").toLowerCase();

  if (!existingData) {
    const isActivation = modeStr === "activation_fee" || modeStr === "credits_activation";
    const baseAmount = isActivation ? accountActivationFee : fullPriceAmount;
    const taxAmount = roundCurrency(baseAmount * taxRate);
    const totalAmount = roundCurrency(baseAmount + taxAmount);
    const totalMinorUnits = Math.round(totalAmount * 100);
    return {
      tierKey: key,
      plan,
      accountType: resolvedAccountType,
      currency,
      billingRegion: billing.billingRegion,
      isInternational,
      country: billing.country,
      taxRate,
      taxLabel,
      mode: isActivation ? "activation_fee" : "full",
      creditCost,
      fullPriceAmount,
      fullPriceINR,
      hasUsedActivationFee: !isActivation,
      canUseActivationFee: isActivation,
      creditsToDeduct: isActivation ? creditCost : 0,
      creditOffsetAmount: isActivation ? fullPriceAmount : 0,
      creditOffsetINR: !isInternational && isActivation ? fullPriceINR : 0,
      activationFeeAmount: isActivation ? accountActivationFee : 0,
      activationFeeINR: !isInternational && isActivation ? accountActivationFee : 0,
      baseAmount,
      taxAmount,
      totalAmount,
      totalMinorUnits,
      baseINR: !isInternational ? baseAmount : 0,
      gstINR: !isInternational ? taxAmount : 0,
      totalINR: !isInternational ? totalAmount : 0,
      totalPaise: totalMinorUnits,
      zeroPaymentRequired: totalAmount <= 0,
    };
  }

  const hasUsedActivationFee = hasCompanyUsedActivationFee(existingData);
  const { spendableCredits, isCreditsExpired } = getSpendableCreditsFromCompany(existingData);
  const shouldApplyCredits = Boolean(useCredits) && !isCreditsExpired && spendableCredits > 0;

  if (!shouldApplyCredits) {
    const baseAmount = fullPriceAmount;
    const taxAmount = roundCurrency(baseAmount * taxRate);
    const totalAmount = roundCurrency(baseAmount + taxAmount);
    const totalMinorUnits = Math.round(totalAmount * 100);
    return {
      tierKey: key,
      plan,
      accountType: resolvedAccountType,
      currency,
      billingRegion: billing.billingRegion,
      isInternational,
      country: billing.country,
      taxRate,
      taxLabel,
      mode: "full",
      creditCost,
      fullPriceAmount,
      fullPriceINR,
      hasUsedActivationFee,
      canUseActivationFee: false,
      creditsToDeduct: 0,
      creditOffsetAmount: 0,
      creditOffsetINR: 0,
      activationFeeAmount: 0,
      activationFeeINR: 0,
      baseAmount,
      taxAmount,
      totalAmount,
      totalMinorUnits,
      baseINR: !isInternational ? baseAmount : 0,
      gstINR: !isInternational ? taxAmount : 0,
      totalINR: !isInternational ? totalAmount : 0,
      totalPaise: totalMinorUnits,
      zeroPaymentRequired: false,
    };
  }

  // First-time Welcome Credits Activation:
  // India: Rs. 10 (Starter) / Rs. 20 (Standard) + 18% GST
  // Non-India: $2.00 USD (Company) / $1.00 USD (Individual) + 0% Export Tax
  if (!hasUsedActivationFee && spendableCredits >= creditCost) {
    const activationFeeAmount = accountActivationFee;
    const taxAmount = roundCurrency(activationFeeAmount * taxRate);
    const totalAmount = roundCurrency(activationFeeAmount + taxAmount);
    const totalMinorUnits = Math.round(totalAmount * 100);
    return {
      tierKey: key,
      plan,
      accountType: resolvedAccountType,
      currency,
      billingRegion: billing.billingRegion,
      isInternational,
      country: billing.country,
      taxRate,
      taxLabel,
      mode: "activation_fee",
      creditCost,
      fullPriceAmount,
      fullPriceINR,
      hasUsedActivationFee: false,
      canUseActivationFee: true,
      creditsToDeduct: creditCost,
      creditOffsetAmount: fullPriceAmount,
      creditOffsetINR: !isInternational ? fullPriceINR : 0,
      activationFeeAmount,
      activationFeeINR: !isInternational ? activationFeeAmount : 0,
      baseAmount: activationFeeAmount,
      taxAmount,
      totalAmount,
      totalMinorUnits,
      baseINR: !isInternational ? activationFeeAmount : 0,
      gstINR: !isInternational ? taxAmount : 0,
      totalINR: !isInternational ? totalAmount : 0,
      totalPaise: totalMinorUnits,
      zeroPaymentRequired: totalAmount <= 0,
    };
  }

  // After 1st use OR when partial credits (< plan credit cost) exist:
  // Plan Activation Fee NEVER applies; apply available credits directly toward plan rental.
  const creditsToDeduct = Math.min(spendableCredits, creditCost);
  const creditOffsetAmount = isInternational
    ? creditsToDeduct >= creditCost
      ? fullPriceAmount
      : roundCurrency((creditsToDeduct / creditCost) * fullPriceAmount)
    : creditsToDeduct;
  const baseAmount = roundCurrency(Math.max(0, fullPriceAmount - creditOffsetAmount));
  const taxAmount = roundCurrency(baseAmount * taxRate);
  const totalAmount = roundCurrency(baseAmount + taxAmount);
  const totalMinorUnits = Math.round(totalAmount * 100);
  return {
    tierKey: key,
    plan,
    accountType: resolvedAccountType,
    currency,
    billingRegion: billing.billingRegion,
    isInternational,
    country: billing.country,
    taxRate,
    taxLabel,
    mode: "credits_discount",
    creditCost,
    fullPriceAmount,
    fullPriceINR,
    hasUsedActivationFee,
    canUseActivationFee: false,
    creditsToDeduct,
    creditOffsetAmount,
    creditOffsetINR: !isInternational ? creditOffsetAmount : 0,
    activationFeeAmount: 0,
    activationFeeINR: 0,
    baseAmount,
    taxAmount,
    totalAmount,
    totalMinorUnits,
    baseINR: !isInternational ? baseAmount : 0,
    gstINR: !isInternational ? taxAmount : 0,
    totalINR: !isInternational ? totalAmount : 0,
    totalPaise: totalMinorUnits,
    zeroPaymentRequired: totalAmount <= 0,
  };
};

const resolveAuthoritativeBreakdown = (
  tierKey,
  mode = "activation_fee",
  requestedCurrency = "INR",
  accountType = "Company"
) => {
  return resolveAuthoritativeCheckout({
    tierKey,
    requestedMode: mode,
    requestedCurrency,
    accountTypeOverride: accountType,
  });
};

const resolveAuthoritativeAmountINR = (tierKey, mode = "activation_fee") => {
  return resolveAuthoritativeBreakdown(tierKey, mode, "INR").totalAmount;
};

const getRazorpayAuthHeader = () => {
  const keyId = (process.env.RAZORPAY_KEY_ID || "").trim();
  const keySecret = (process.env.RAZORPAY_KEY_SECRET || "").trim();
  if (!keyId || !keySecret) return null;
  const token = Buffer.from(`${keyId}:${keySecret}`).toString("base64");
  return { keyId, keySecret, authHeader: `Basic ${token}` };
};

const timingSafeHexCompare = (expectedHex, providedHex) => {
  if (
    typeof expectedHex !== "string" ||
    typeof providedHex !== "string" ||
    expectedHex.length !== providedHex.length
  ) {
    return false;
  }
  return crypto.timingSafeEqual(
    Buffer.from(expectedHex, "utf8"),
    Buffer.from(providedHex, "utf8")
  );
};

async function verifyAndCaptureRazorpayPayment({
  creds,
  orderId = "",
  paymentId = "",
  signature = "",
  tierKey,
  mode = "full",
  requireOrderSignature = true,
  expectedAmountINR = null,
  expectedAmount = null,
  expectedCurrency = "INR",
}) {
  const cleanOrderId = String(orderId || "").trim();
  const cleanPaymentId = String(paymentId || "").trim();
  const cleanSignature = String(signature || "").trim();
  const normalizedExpectedCurrency =
    String(expectedCurrency || "INR").trim().toUpperCase() === "USD" ? "USD" : "INR";

  if (!cleanPaymentId.startsWith("pay_") || cleanPaymentId.length < 8) {
    const err = new Error("Invalid Razorpay Payment ID format. Must begin with 'pay_'.");
    err.statusCode = 400;
    throw err;
  }

  let signatureVerified = false;
  if (cleanOrderId || cleanSignature || requireOrderSignature) {
    if (!cleanOrderId.startsWith("order_") || !cleanSignature) {
      const err = new Error("Missing or invalid Razorpay order ID or payment signature.");
      err.statusCode = 400;
      throw err;
    }

    const expectedSignature = crypto
      .createHmac("sha256", creds.keySecret)
      .update(`${cleanOrderId}|${cleanPaymentId}`)
      .digest("hex");

    if (!timingSafeHexCompare(expectedSignature, cleanSignature)) {
      const err = new Error("Invalid Razorpay payment signature verification failed.");
      err.statusCode = 400;
      throw err;
    }
    signatureVerified = true;
  }

  const resolvedExpectedAmount =
    expectedAmount !== null && expectedAmount !== undefined
      ? Number(expectedAmount)
      : expectedAmountINR !== null && expectedAmountINR !== undefined
      ? Number(expectedAmountINR)
      : resolveAuthoritativeBreakdown(tierKey, mode, normalizedExpectedCurrency).totalAmount;
  const expectedAmountMinor = Math.round(resolvedExpectedAmount * 100);

  let payRes;
  let payData = {};
  try {
    payRes = await fetch(
      `https://api.razorpay.com/v1/payments/${encodeURIComponent(cleanPaymentId)}`,
      {
        method: "GET",
        headers: { Authorization: creds.authHeader },
      }
    );
    payData = await payRes.json().catch(() => ({}));
  } catch (apiErr) {
    const err = new Error(
      `Unable to verify payment status with Razorpay API: ${apiErr.message}`
    );
    err.statusCode = 502;
    throw err;
  }

  if (!payRes.ok || !payData?.id) {
    const err = new Error(
      payData?.error?.description || "Unable to verify payment record with Razorpay."
    );
    err.statusCode = payRes.status >= 400 && payRes.status < 500 ? 400 : 502;
    throw err;
  }

  if (cleanOrderId && payData.order_id && payData.order_id !== cleanOrderId) {
    const err = new Error("Payment does not match the provided Razorpay order ID.");
    err.statusCode = 400;
    throw err;
  }

  const paidCurrency = String(payData.currency || "INR").trim().toUpperCase();
  const isLiveKey = creds.keyId.startsWith("rzp_live_");
  const paidAmountMinor = Number(payData.amount || 0);

  if (isLiveKey && paidCurrency !== normalizedExpectedCurrency) {
    const err = new Error(
      `Payment currency mismatch: received ${paidCurrency}, expected ${normalizedExpectedCurrency}.`
    );
    err.statusCode = 400;
    throw err;
  }

  if (isLiveKey && paidAmountMinor < expectedAmountMinor) {
    const paidFmt = formatDisplayAmount(paidAmountMinor / 100, paidCurrency);
    const expFmt = formatDisplayAmount(expectedAmountMinor / 100, normalizedExpectedCurrency);
    const err = new Error(
      `Paid amount (${paidFmt}) is less than required plan amount (${expFmt}).`
    );
    err.statusCode = 400;
    throw err;
  }

  let finalStatus = payData.status || "created";
  if (payData.status === "authorized") {
    const capRes = await fetch(
      `https://api.razorpay.com/v1/payments/${encodeURIComponent(cleanPaymentId)}/capture`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: creds.authHeader,
        },
        body: JSON.stringify({
          amount: paidAmountMinor,
          currency: paidCurrency || normalizedExpectedCurrency,
        }),
      }
    );
    const capData = await capRes.json().catch(() => ({}));
    if (!capRes.ok || !capData?.status) {
      const err = new Error(
        capData?.error?.description || "Authorized Razorpay payment could not be captured."
      );
      err.statusCode = 502;
      throw err;
    }
    finalStatus = capData.status;
  }

  if (finalStatus !== "captured") {
    const err = new Error(`Payment status is '${finalStatus}' rather than captured.`);
    err.statusCode = 400;
    throw err;
  }

  const cardInfo = payData.card || {};
  const methodDisplay = cardInfo?.network
    ? `${cardInfo.network} ${cardInfo.type || "Card"}${cardInfo.last4 ? ` •••• ${cardInfo.last4}` : ""}`
    : payData.method || "razorpay";

  return {
    paymentId: cleanPaymentId,
    orderId: cleanOrderId || payData.order_id || null,
    signatureVerified: signatureVerified || finalStatus === "captured",
    status: finalStatus,
    currency: paidCurrency,
    amountPaise: paidAmountMinor,
    amountMinorUnits: paidAmountMinor,
    amount: roundCurrency(paidAmountMinor / 100),
    amountINR: paidCurrency === "INR" ? roundCurrency(paidAmountMinor / 100) : 0,
    method: methodDisplay,
    rawMethod: payData.method || "razorpay",
    cardNetwork: cardInfo.network || null,
    cardLast4: cardInfo.last4 || null,
    international: Boolean(payData.international || paidCurrency === "USD"),
  };
}

async function executeSubscriptionFulfillment({
  db,
  companyId,
  planTier = "Starter",
  verifiedPay = null,
  isFree = false,
  accountType = "",
  actorUid = "",
  source = "api",
}) {
  const cleanCompanyId = String(companyId || "").trim();
  const normalizedTier = isFree ? "FreeTrial" : normalizePlanTier(planTier);
  const plan = RAZORPAY_PLAN_CATALOG[normalizedTier] || RAZORPAY_PLAN_CATALOG.Starter;
  const effectiveIsFree = plan.id === "FreeTrial" || Boolean(isFree);
  const compRef = db.collection("companies").doc(cleanCompanyId);

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(compRef);
    const existingData = snap.exists ? snap.data() || {} : {};
    const resolvedAccountType = accountType || existingData.accountType || "Company";
    const resolvedCredits = effectiveIsFree
      ? getFreeTrialCreditsForAccountType(resolvedAccountType)
      : 0;

    if (!effectiveIsFree && verifiedPay) {
      const companyPaymentRef = compRef.collection("payments").doc(verifiedPay.paymentId);
      const globalPaymentRef = db.collection("razorpay_transactions").doc(verifiedPay.paymentId);
      const [existingCompanyPay, existingGlobalPay] = await Promise.all([
        tx.get(companyPaymentRef),
        tx.get(globalPaymentRef),
      ]);

      if (existingGlobalPay.exists) {
        const gData = existingGlobalPay.data() || {};
        if (gData.companyId && gData.companyId !== cleanCompanyId) {
          const err = new Error("This Razorpay Payment ID has already been redeemed on another account.");
          err.statusCode = 409;
          throw err;
        }
        if (gData.fulfilled === true) {
          const fulfilledPlan = RAZORPAY_PLAN_CATALOG[gData.planTier || plan.id] || plan;
          return {
            alreadyFulfilled: true,
            plan: fulfilledPlan,
            resolvedCredits: 0,
            preserveExistingWallet: true,
            payload: existingData,
            paymentId: verifiedPay.paymentId,
          };
        }
      }

      if (existingCompanyPay.exists) {
        const cData = existingCompanyPay.data() || {};
        if (cData.fulfilled === true || (!existingGlobalPay.exists && cData.status === "CAPTURED")) {
          const fulfilledPlan = RAZORPAY_PLAN_CATALOG[cData.planTier || plan.id] || plan;
          return {
            alreadyFulfilled: true,
            plan: fulfilledPlan,
            resolvedCredits: 0,
            preserveExistingWallet: true,
            payload: existingData,
            paymentId: verifiedPay.paymentId,
          };
        }
      }
    }

    const hasCompletedPlanBefore = Boolean(
      existingData.subscriptionCompleted === true ||
        Boolean(existingData.gatewayMandateId) ||
        Boolean(existingData.lastPaymentId) ||
        Boolean(existingData.autopayEnabled) ||
        existingData.autopayStatus === "Active" ||
        Boolean(existingData.planTier)
    );

    const preserveExistingWallet = Boolean(
      hasCompletedPlanBefore ||
        existingData.initialCreditsGranted === true ||
        existingData.creditsClaimed === true ||
        (existingData.walletBalance ?? 0) > 0
    );

    if (effectiveIsFree && preserveExistingWallet) {
      const err = new Error("Welcome credits have already been granted to this account.");
      err.statusCode = 409;
      throw err;
    }

    const resolvedActorUid =
      String(actorUid || "").trim() ||
      String(existingData.ownerUid || existingData.uid || "").trim();

    const billing = resolveBillingContext(existingData);
    const checkout = resolveAuthoritativeBreakdown(
      plan.id,
      "full",
      billing.currency,
      resolvedAccountType
    );
    const now = new Date();
    const nowIso = now.toISOString();

    let generatedInvoiceNumber = null;
    if (!effectiveIsFree && verifiedPay) {
      const companyPaymentRef = compRef.collection("payments").doc(verifiedPay.paymentId);
      const globalPaymentRef = db.collection("razorpay_transactions").doc(verifiedPay.paymentId);
      const paidCurrency = verifiedPay.currency || checkout.currency;
      const isUsd = paidCurrency === "USD";
      const paidAmount =
        verifiedPay.amount !== undefined
          ? Number(verifiedPay.amount)
          : checkout.totalAmount;
      generatedInvoiceNumber = formatInvoiceNumber(now, verifiedPay.paymentId);
      const paymentReceipt = {
        invoiceNumber: generatedInvoiceNumber,
        paymentId: verifiedPay.paymentId,
        orderId: verifiedPay.orderId || null,
        signatureVerified: verifiedPay.signatureVerified,
        companyId: cleanCompanyId,
        uid: resolvedActorUid || source,
        accountType: resolvedAccountType,
        customerName: existingData.name || cleanCompanyId,
        customerEmail: existingData.contactEmail || existingData.email || "",
        customerPhone: existingData.contactNumber || existingData.mobile || "",
        customerAddress: existingData.address || existingData.location || "",
        customerCountry: billing.country,
        billingRegion: billing.billingRegion,
        planTier: plan.id,
        mode: "full",
        creditsCredited: preserveExistingWallet ? 0 : resolvedCredits,
        creditsDeducted: 0,
        planPriceAmount: checkout.fullPriceAmount,
        activationFeeAmount: 0,
        creditOffsetAmount: 0,
        baseAmount: checkout.baseAmount,
        taxRate: checkout.taxRate,
        taxAmount: checkout.taxAmount,
        taxLabel: checkout.taxLabel,
        amountPaid: paidAmount,
        currency: paidCurrency,
        baseAmountINR: !isUsd ? checkout.baseAmount : 0,
        gstAmountINR: !isUsd ? checkout.taxAmount : 0,
        gstRate: checkout.taxRate,
        amountPaidINR: !isUsd ? paidAmount : 0,
        amountPaidUSD: isUsd ? paidAmount : 0,
        paymentMethod: verifiedPay.method || "Razorpay",
        international: Boolean(verifiedPay.international || isUsd),
        sacCode: "998314",
        status: "CAPTURED",
        fulfilled: true,
        source,
        isUpgrade: hasCompletedPlanBefore,
        verifiedAt: FieldValue.serverTimestamp(),
        createdAt: nowIso,
      };
      tx.set(companyPaymentRef, paymentReceipt, { merge: true });
      tx.set(globalPaymentRef, paymentReceipt, { merge: true });
    }

    const validityDays = 65;
    const expiryDate = new Date(now.getTime() + validityDays * 24 * 60 * 60 * 1000).toISOString();
    const subscriptionEndIso = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString();
    const isStandard = plan.id === "Standard";

    const payload = {
      planTier: plan.id,
      tier: plan.id,
      creditsClaimed: true,
      subscriptionCompleted: true,
      activationFeeUsed: existingData.activationFeeUsed === true || !effectiveIsFree,
      initialCreditsGranted: preserveExistingWallet || resolvedCredits > 0,
      walletBalance: preserveExistingWallet
        ? Number(existingData.walletBalance ?? 0)
        : resolvedCredits,
      totalCreditsClaimed: preserveExistingWallet
        ? Number(existingData.totalCreditsClaimed ?? 0)
        : resolvedCredits,
      creditsValidityDays: preserveExistingWallet
        ? existingData.creditsValidityDays ?? 65
        : validityDays,
      creditsActivationDate: preserveExistingWallet
        ? existingData.creditsActivationDate ?? nowIso
        : nowIso,
      creditsExpiryDate: preserveExistingWallet
        ? existingData.creditsExpiryDate ?? expiryDate
        : expiryDate,
      autopayEnabled: !effectiveIsFree,
      autopayStatus: "Active",
      autopaySetupDate: existingData.autopaySetupDate || nowIso,
      gatewayMandateId: verifiedPay
        ? `rzp_${verifiedPay.paymentId}`
        : `trial_${cleanCompanyId}`,
      lastPaymentId: verifiedPay ? verifiedPay.paymentId : "FREE_TRIAL",
      lastOrderId: verifiedPay?.orderId || existingData.lastOrderId || null,
      lastPaymentSignatureVerified: Boolean(verifiedPay?.signatureVerified),
      lastPaymentAmount: effectiveIsFree
        ? 0
        : verifiedPay?.amount !== undefined
        ? verifiedPay.amount
        : checkout.totalAmount,
      lastPaymentCurrency: checkout.currency,
      lastInvoiceNumber: generatedInvoiceNumber || existingData.lastInvoiceNumber || null,
      lastPaymentMethod: effectiveIsFree ? "Free Trial" : verifiedPay?.method || "Razorpay",
      lastPaymentDate: nowIso,
      lastPlanUpgradeDate: hasCompletedPlanBefore ? nowIso : null,
      subscriptionStartDate: nowIso,
      subscriptionEndDate: subscriptionEndIso,
      isUnlimitedUsage: isStandard,
      hasUnlimitedUsage: isStandard,
      monthlyUsageLimitMB: isStandard ? 6 * 1024 : 3 * 1024,
      companyStatus: "Active",
      allowSceneOpen: true,
      allowSceneDownload: true,
      updatedAt: FieldValue.serverTimestamp(),
    };

    if (snap.exists) {
      tx.update(compRef, payload);
    } else {
      tx.set(compRef, {
        id: cleanCompanyId,
        name: cleanCompanyId,
        ...payload,
        createdAt: nowIso,
      });
    }

    if (resolvedActorUid && resolvedActorUid !== "webhook") {
      const userRef = db.collection("users").doc(resolvedActorUid);
      tx.set(
        userRef,
        {
          status: "Active",
          autopayEnabled: !effectiveIsFree,
          planTier: plan.id,
          subscriptionCompleted: true,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    }

    return {
      alreadyFulfilled: false,
      plan,
      resolvedCredits,
      preserveExistingWallet,
      payload,
      paymentId: verifiedPay ? verifiedPay.paymentId : "FREE_TRIAL",
      invoiceNumber: generatedInvoiceNumber,
      currency: checkout.currency,
    };
  });
}

async function executeWalletSubscriptionFulfillment({
  db,
  companyId,
  planTier = "Starter",
  verifiedPay = null,
  idempotencyPaymentId = "",
  actorUid = "",
  source = "api",
}) {
  const cleanCompanyId = String(companyId || "").trim();
  const key = normalizePaidPlanTier(planTier);
  const plan = RAZORPAY_PLAN_CATALOG[key];
  const compRef = db.collection("companies").doc(cleanCompanyId);
  const lookupPaymentId = String(verifiedPay?.paymentId || idempotencyPaymentId || "").trim();

  return db.runTransaction(async (tx) => {
    const companyPaymentRef = lookupPaymentId
      ? compRef.collection("payments").doc(lookupPaymentId)
      : null;
    const globalPaymentRef = lookupPaymentId
      ? db.collection("razorpay_transactions").doc(lookupPaymentId)
      : null;

    const reads = [tx.get(compRef)];
    if (companyPaymentRef) reads.push(tx.get(companyPaymentRef));
    if (globalPaymentRef) reads.push(tx.get(globalPaymentRef));

    const [snap, existingCompanyPay, existingGlobalPay] = await Promise.all(reads);

    if (!snap.exists) {
      const err = new Error("Registered account record was not found.");
      err.statusCode = 404;
      throw err;
    }

    const existing = snap.data() || {};
    const checkout = resolveAuthoritativeCheckout({
      tierKey: key,
      existingData: existing,
      useCredits: true,
    });
    const cost = Number(checkout.creditsToDeduct || 0);

    if (existingGlobalPay?.exists) {
      const gData = existingGlobalPay.data() || {};
      if (gData.companyId && gData.companyId !== cleanCompanyId) {
        const err = new Error("This Razorpay Payment ID has already been redeemed on another account.");
        err.statusCode = 409;
        throw err;
      }
      if (gData.fulfilled === true) {
        const fulfilledPlan = RAZORPAY_PLAN_CATALOG[gData.planTier || key] || plan;
        return {
          alreadyFulfilled: true,
          plan: fulfilledPlan,
          cost: Number(gData.creditsDeducted ?? cost),
          breakdown: {
            ...checkout,
            activationFeeAmount: Number(gData.activationFeeAmount ?? checkout.activationFeeAmount ?? 0),
            activationFeeINR: Number(gData.baseAmountINR ?? checkout.activationFeeINR ?? 0),
            creditOffsetAmount: Number(gData.creditOffsetAmount ?? checkout.creditOffsetAmount ?? 0),
            creditOffsetINR: Number(gData.creditOffsetAmount ?? checkout.creditOffsetINR ?? 0),
            taxAmount: Number(gData.taxAmount ?? checkout.taxAmount ?? 0),
            taxLabel: gData.taxLabel || checkout.taxLabel,
            gstINR: Number(gData.gstAmountINR ?? checkout.gstINR ?? 0),
          },
          remainingBalance: Number(existing.walletBalance ?? 0),
          paymentId: verifiedPay?.paymentId || gData.paymentId,
          invoiceNumber: gData.invoiceNumber || null,
          currency: gData.currency || checkout.currency,
          totalPaid: Number(gData.amountPaid ?? 0),
          paymentMethod: gData.paymentMethod || "Razorpay",
        };
      }
    }

    if (existingCompanyPay?.exists) {
      const cData = existingCompanyPay.data() || {};
      if (cData.fulfilled === true || (!existingGlobalPay?.exists && cData.status === "CAPTURED")) {
        const fulfilledPlan = RAZORPAY_PLAN_CATALOG[cData.planTier || key] || plan;
        return {
          alreadyFulfilled: true,
          plan: fulfilledPlan,
          cost: Number(cData.creditsDeducted ?? cost),
          breakdown: {
            ...checkout,
            activationFeeAmount: Number(cData.activationFeeAmount ?? checkout.activationFeeAmount ?? 0),
            activationFeeINR: Number(cData.baseAmountINR ?? checkout.activationFeeINR ?? 0),
            creditOffsetAmount: Number(cData.creditOffsetAmount ?? checkout.creditOffsetAmount ?? 0),
            creditOffsetINR: Number(cData.creditOffsetAmount ?? checkout.creditOffsetINR ?? 0),
            taxAmount: Number(cData.taxAmount ?? checkout.taxAmount ?? 0),
            taxLabel: cData.taxLabel || checkout.taxLabel,
            gstINR: Number(cData.gstAmountINR ?? checkout.gstINR ?? 0),
          },
          remainingBalance: Number(existing.walletBalance ?? 0),
          paymentId: verifiedPay?.paymentId || cData.paymentId,
          invoiceNumber: cData.invoiceNumber || null,
          currency: cData.currency || checkout.currency,
          totalPaid: Number(cData.amountPaid ?? 0),
          paymentMethod: cData.paymentMethod || "Razorpay",
        };
      }
    }

    const statusLower = String(existing.companyStatus || "").toLowerCase();
    if (statusLower !== "active" && statusLower !== "expired") {
      const err = new Error("Account must be verified by admin before purchasing a subscription.");
      err.statusCode = 403;
      throw err;
    }

    const now = new Date();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();

    // Prevent accidental double-click duplicate credit deductions on zero-rupee renewals within 20s
    const lastPayMs = existing.lastPaymentDate ? new Date(existing.lastPaymentDate).getTime() : 0;
    if (
      !lookupPaymentId &&
      checkout.totalAmount <= 0 &&
      existing.subscriptionCompleted === true &&
      existing.planTier === key &&
      lastPayMs > 0 &&
      nowMs - lastPayMs < 20000
    ) {
      return {
        alreadyFulfilled: true,
        plan,
        cost: Number(cost),
        breakdown: checkout,
        remainingBalance: Number(existing.walletBalance ?? 0),
        paymentId: existing.lastPaymentId || null,
        invoiceNumber: existing.lastInvoiceNumber || null,
        currency: existing.lastPaymentCurrency || checkout.currency,
        totalPaid: Number(existing.lastPaymentAmount ?? 0),
        paymentMethod: existing.lastPaymentMethod || "Invien Credits Wallet",
      };
    }
    const expiryIso = existing.creditsExpiryDate;
    if (expiryIso && nowMs > new Date(expiryIso).getTime()) {
      const err = new Error("Your Invien Wallet credits expired after 65 days. Please subscribe via Razorpay.");
      err.statusCode = 400;
      throw err;
    }

    const currentBalance = Number(existing.walletBalance ?? 0);
    if (currentBalance <= 0 || cost <= 0 || currentBalance < cost) {
      const err = new Error(
        `Insufficient Invien Wallet balance (${currentBalance.toLocaleString("en-IN")} Credits available). Please complete payment via Razorpay.`
      );
      err.statusCode = 400;
      throw err;
    }

    if (checkout.totalAmount > 0 && !verifiedPay?.paymentId) {
      const err = new Error(
        `${formatDisplayAmount(checkout.totalAmount, checkout.currency)} payment via Razorpay is required to complete this subscription.`
      );
      err.statusCode = 400;
      throw err;
    }

    const resolvedActorUid =
      String(actorUid || "").trim() ||
      String(existing.ownerUid || existing.uid || "").trim();

    const remainingBalance = Math.max(0, currentBalance - cost);
    const isStandard = key === "Standard";
    const subscriptionEndIso = new Date(nowMs + 30 * 24 * 60 * 60 * 1000).toISOString();
    const walletTxId = `wallet_sub_${key.toLowerCase()}_${nowMs}`;
    const paymentIdToRecord = verifiedPay?.paymentId || `CREDITS_${nowMs}`;
    const invoiceNumber = formatInvoiceNumber(now, paymentIdToRecord);
    const paidCurrency = verifiedPay?.currency || checkout.currency;
    const isUsd = paidCurrency === "USD";
    const finalPaidAmount =
      checkout.totalAmount <= 0
        ? 0
        : verifiedPay?.amount !== undefined
        ? Number(verifiedPay.amount)
        : checkout.totalAmount;
    const paymentMethodLabel =
      checkout.mode === "activation_fee"
        ? verifiedPay?.method
          ? `Plan Activation Fee (${verifiedPay.method})`
          : "Plan Activation Fees using credits"
        : checkout.totalAmount <= 0
        ? "Invien Credits Wallet"
        : verifiedPay?.method
        ? `${verifiedPay.method} + Invien Credits`
        : "Razorpay + Invien Credits";

    const updatePayload = {
      walletBalance: remainingBalance,
      totalCreditsUsed: Number(existing.totalCreditsUsed ?? 0) + cost,
      planTier: key,
      tier: key,
      creditsClaimed: true,
      subscriptionCompleted: true,
      activationFeeUsed: true,
      autopayEnabled: false,
      autopayStatus: checkout.totalAmount <= 0 ? "Active (Wallet)" : "Active",
      gatewayMandateId:
        verifiedPay?.paymentId
          ? `rzp_${verifiedPay.paymentId}`
          : existing.gatewayMandateId || `wallet_${nowMs}`,
      lastPaymentId: paymentIdToRecord,
      lastOrderId: verifiedPay?.orderId || existing.lastOrderId || null,
      lastPaymentSignatureVerified: Boolean(verifiedPay?.signatureVerified || checkout.totalAmount <= 0),
      lastPaymentAmount: finalPaidAmount,
      lastPaymentCurrency: paidCurrency,
      lastInvoiceNumber: invoiceNumber,
      planActivationFeeBaseAmount: checkout.activationFeeAmount,
      planActivationFeeBaseINR: !isUsd ? checkout.activationFeeAmount : 0,
      planActivationGstINR: !isUsd ? checkout.taxAmount : 0,
      planActivationFeePaidAmount: checkout.mode === "activation_fee" ? finalPaidAmount : 0,
      planActivationFeePaidINR: !isUsd && checkout.mode === "activation_fee" ? finalPaidAmount : 0,
      lastPaymentMethod: paymentMethodLabel,
      lastPaymentDate: nowIso,
      lastPlanUpgradeDate: existing.subscriptionCompleted ? nowIso : null,
      subscriptionStartDate: nowIso,
      subscriptionEndDate: subscriptionEndIso,
      isUnlimitedUsage: isStandard,
      hasUnlimitedUsage: isStandard,
      monthlyUsageLimitMB: isStandard ? 6 * 1024 : 3 * 1024,
      companyStatus: "Active",
      allowSceneOpen: true,
      allowSceneDownload: true,
      updatedAt: FieldValue.serverTimestamp(),
    };

    tx.update(compRef, updatePayload);

    const paymentReceipt = {
      invoiceNumber,
      paymentId: paymentIdToRecord,
      orderId: verifiedPay?.orderId || null,
      signatureVerified: Boolean(verifiedPay?.signatureVerified || checkout.totalAmount <= 0),
      companyId: cleanCompanyId,
      uid: resolvedActorUid || source,
      accountType: checkout.accountType,
      customerName: existing.name || cleanCompanyId,
      customerEmail: existing.contactEmail || existing.email || "",
      customerPhone: existing.contactNumber || existing.mobile || "",
      customerAddress: existing.address || existing.location || "",
      customerCountry: checkout.country,
      billingRegion: checkout.billingRegion,
      planTier: key,
      mode: checkout.mode,
      creditsCredited: 0,
      creditsDeducted: cost,
      planPriceAmount: checkout.fullPriceAmount,
      activationFeeAmount: checkout.activationFeeAmount,
      creditOffsetAmount: checkout.creditOffsetAmount,
      baseAmount: checkout.baseAmount,
      taxRate: checkout.taxRate,
      taxAmount: checkout.taxAmount,
      taxLabel: checkout.taxLabel,
      amountPaid: finalPaidAmount,
      currency: paidCurrency,
      baseAmountINR: !isUsd ? checkout.baseAmount : 0,
      gstAmountINR: !isUsd ? checkout.taxAmount : 0,
      gstRate: checkout.taxRate,
      amountPaidINR: !isUsd ? finalPaidAmount : 0,
      amountPaidUSD: isUsd ? finalPaidAmount : 0,
      paymentMethod: paymentMethodLabel,
      international: Boolean(verifiedPay?.international || isUsd),
      sacCode: "998314",
      status: "CAPTURED",
      fulfilled: true,
      source,
      isUpgrade: Boolean(existing.subscriptionCompleted),
      verifiedAt: FieldValue.serverTimestamp(),
      createdAt: nowIso,
    };
    const finalCompanyPayRef = companyPaymentRef || compRef.collection("payments").doc(paymentIdToRecord);
    const finalGlobalPayRef = globalPaymentRef || db.collection("razorpay_transactions").doc(paymentIdToRecord);
    tx.set(finalCompanyPayRef, paymentReceipt, { merge: true });
    tx.set(finalGlobalPayRef, paymentReceipt, { merge: true });

    const walletTxRef = compRef.collection("wallet_transactions").doc(walletTxId);
    tx.set(walletTxRef, {
      transactionId: walletTxId,
      invoiceNumber,
      companyId: cleanCompanyId,
      type: "DEBIT",
      amount: cost,
      balanceBefore: currentBalance,
      balanceAfter: remainingBalance,
      currency: paidCurrency,
      activationFeeBaseAmount: checkout.activationFeeAmount,
      activationFeeBaseINR: !isUsd ? checkout.activationFeeAmount : 0,
      taxAmount: checkout.taxAmount,
      gstAmountINR: !isUsd ? checkout.taxAmount : 0,
      activationFeePaidAmount: finalPaidAmount,
      activationFeePaidINR: !isUsd ? finalPaidAmount : 0,
      razorpayPaymentId: verifiedPay?.paymentId || null,
      planTier: key,
      reason:
        checkout.mode === "activation_fee"
          ? isUsd
            ? `Plan Activation Fee (${checkout.accountType}): ${plan.title} (${formatDisplayAmount(finalPaidAmount, "USD")} • ${checkout.taxLabel})`
            : `Plan Activation Fees using credits: ${plan.title} (Rs. ${checkout.baseAmount} + Rs. ${checkout.taxAmount.toFixed(2)} GST = Rs. ${finalPaidAmount.toFixed(2)})`
          : `${plan.title} subscription (${cost} Credits applied${finalPaidAmount > 0 ? ` + ${formatDisplayAmount(finalPaidAmount, paidCurrency)} paid` : ", fully paid via Credits"})`,
      createdAt: nowIso,
      createdTimestamp: FieldValue.serverTimestamp(),
    });

    if (resolvedActorUid && resolvedActorUid !== "webhook") {
      const userRef = db.collection("users").doc(resolvedActorUid);
      tx.set(
        userRef,
        {
          status: "Active",
          planTier: key,
          subscriptionCompleted: true,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    }

    return {
      alreadyFulfilled: false,
      plan,
      cost,
      breakdown: checkout,
      remainingBalance,
      paymentId: paymentIdToRecord,
      invoiceNumber,
      currency: paidCurrency,
      totalPaid: finalPaidAmount,
      paymentMethod: paymentMethodLabel,
    };
  });
}

function createRazorpayRouter() {
  const router = express.Router();

  // Status probe (never leaks key_secret)
  router.get("/status", (req, res) => {
    const creds = getRazorpayAuthHeader();
    res.json({
      success: true,
      configured: Boolean(creds),
      firebaseAdminConfigured: isFirebaseAdminConfigured(),
      mode: creds?.keyId?.startsWith("rzp_live_") ? "live" : "test",
    });
  });

  // 1. Create a Razorpay Order on the server (mandatory for reliable live UPI & Auto-Capture)
  router.post("/create-order", async (req, res) => {
    try {
      const creds = getRazorpayAuthHeader();
      if (!creds) {
        return res.status(503).json({
          success: false,
          error: "Razorpay server credentials (RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET) are not configured.",
        });
      }

      const {
        tier = "Starter",
        mode = "activation_fee",
        companyId = "",
        email = "",
        useCredits,
        currency: requestedCurrency = "",
        accountType = "",
      } = req.body || {};

      const tierKey = normalizePaidPlanTier(tier);
      const shouldUseCredits =
        typeof useCredits === "boolean"
          ? useCredits
          : mode === "activation_fee" || mode === "credits_activation" || mode === "credits_discount";

      let existingData = null;
      if (String(companyId || "").trim() && isFirebaseAdminConfigured()) {
        const snap = await getAdminFirestore()
          .collection("companies")
          .doc(String(companyId).trim())
          .get();
        if (snap.exists) {
          existingData = snap.data() || {};
        }
      }

      const breakdown = resolveAuthoritativeCheckout({
        tierKey,
        existingData,
        useCredits: shouldUseCredits,
        requestedMode: mode,
        requestedCurrency,
        accountTypeOverride: accountType,
      });

      if (breakdown.zeroPaymentRequired) {
        return res.json({
          success: true,
          zeroPaymentRequired: true,
          orderId: null,
          amount: 0,
          totalAmount: 0,
          amountINR: 0,
          baseAmount: 0,
          baseAmountINR: 0,
          taxAmount: 0,
          gstAmountINR: 0,
          creditOffsetAmount: breakdown.creditOffsetAmount,
          creditOffsetINR: breakdown.creditOffsetINR,
          activationFeeAmount: 0,
          activationFeeINR: 0,
          taxRate: breakdown.taxRate,
          taxLabel: breakdown.taxLabel,
          gstRate: breakdown.taxRate,
          currency: breakdown.currency,
          billingRegion: breakdown.billingRegion,
          keyId: creds.keyId,
          tier: tierKey,
          mode: breakdown.mode,
        });
      }

      const orderCurrency = breakdown.currency;
      const totalAmount = breakdown.totalAmount;
      const totalMinorUnits = breakdown.totalMinorUnits;
      const cleanReceipt = `inv_${tierKey.toLowerCase()}_${Date.now()}`.slice(0, 40);
      const purposeText =
        breakdown.mode === "activation_fee"
          ? orderCurrency === "USD"
            ? `Plan Activation Fee (${breakdown.accountType}): ${formatDisplayAmount(totalAmount, "USD")} (Export 0% Tax)`
            : `Plan Activation Fees using credits (Rs. ${breakdown.baseAmount} + Rs. ${breakdown.taxAmount.toFixed(2)} GST = Rs. ${totalAmount.toFixed(2)})`
          : breakdown.creditOffsetAmount > 0
          ? `${tierKey} Subscription with ${breakdown.creditsToDeduct} Credits (${formatDisplayAmount(totalAmount, orderCurrency)})`
          : `${tierKey} Monthly Subscription (${formatDisplayAmount(totalAmount, orderCurrency)})`;

      const rzpRes = await fetch("https://api.razorpay.com/v1/orders", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: creds.authHeader,
        },
        body: JSON.stringify({
          amount: totalMinorUnits,
          currency: orderCurrency,
          receipt: cleanReceipt,
          payment_capture: 1,
          notes: {
            companyId: String(companyId || "").slice(0, 120),
            planTier: tierKey,
            accountType: breakdown.accountType,
            billingRegion: breakdown.billingRegion,
            currency: orderCurrency,
            mode: breakdown.mode,
            useCredits: String(Boolean(shouldUseCredits)),
            creditsToDeduct: String(breakdown.creditsToDeduct || 0),
            creditOffsetAmount: String(breakdown.creditOffsetAmount || 0),
            creditOffsetINR: String(breakdown.creditOffsetINR || 0),
            email: String(email || "").slice(0, 120),
            baseAmount: String(breakdown.baseAmount),
            baseAmountINR: String(breakdown.baseINR),
            taxAmount: String(breakdown.taxAmount),
            gstAmountINR: String(breakdown.gstINR),
            gstRate: breakdown.isInternational ? "0%" : "18%",
            purpose: purposeText,
          },
        }),
      });

      const orderData = await rzpRes.json().catch(() => ({}));
      if (!rzpRes.ok || !orderData?.id) {
        const msg =
          orderData?.error?.description ||
          orderData?.error?.reason ||
          `Razorpay order creation failed (${rzpRes.status}).`;
        return res.status(rzpRes.status >= 400 ? rzpRes.status : 502).json({
          success: false,
          error: msg,
        });
      }

      return res.json({
        success: true,
        orderId: orderData.id,
        amount: orderData.amount,
        totalAmount,
        amountINR: !breakdown.isInternational ? totalAmount : 0,
        baseAmount: breakdown.baseAmount,
        baseAmountINR: breakdown.baseINR,
        taxAmount: breakdown.taxAmount,
        gstAmountINR: breakdown.gstINR,
        creditOffsetAmount: breakdown.creditOffsetAmount,
        creditOffsetINR: breakdown.creditOffsetINR,
        activationFeeAmount: breakdown.activationFeeAmount,
        activationFeeINR: breakdown.activationFeeINR,
        taxRate: breakdown.taxRate,
        taxLabel: breakdown.taxLabel,
        gstRate: breakdown.taxRate,
        currency: orderData.currency || orderCurrency,
        billingRegion: breakdown.billingRegion,
        keyId: creds.keyId,
        tier: tierKey,
        mode: breakdown.mode,
      });
    } catch (err) {
      console.error("[Razorpay] create-order error:", err);
      return res.status(500).json({
        success: false,
        error: err.message || "Internal server error while creating Razorpay order.",
      });
    }
  });

  // 2. Verify HMAC SHA-256 signature & fail closed if Razorpay capture cannot be confirmed
  router.post("/verify-payment", async (req, res) => {
    try {
      const creds = getRazorpayAuthHeader();
      if (!creds) {
        return res.status(503).json({
          success: false,
          verified: false,
          error: "Razorpay server credentials are not configured.",
        });
      }

      const {
        razorpay_order_id = "",
        razorpay_payment_id = "",
        razorpay_signature = "",
        companyId = "",
        tier = "Starter",
        mode = "activation_fee",
        useCredits,
        currency: requestedCurrency = "",
      } = req.body || {};

      const tierKey = normalizePaidPlanTier(tier);
      const shouldUseCredits =
        typeof useCredits === "boolean"
          ? useCredits
          : mode === "activation_fee" || mode === "credits_activation" || mode === "credits_discount";

      let expectedAmount = null;
      let expectedCurrency =
        String(requestedCurrency || "").trim().toUpperCase() === "USD" ? "USD" : "INR";
      if (String(companyId || "").trim() && isFirebaseAdminConfigured()) {
        const snap = await getAdminFirestore()
          .collection("companies")
          .doc(String(companyId).trim())
          .get();
        if (snap.exists) {
          const checkout = resolveAuthoritativeCheckout({
            tierKey,
            existingData: snap.data() || {},
            useCredits: shouldUseCredits,
            requestedMode: mode,
            requestedCurrency,
          });
          expectedAmount = checkout.totalAmount;
          expectedCurrency = checkout.currency;
        }
      }

      const verification = await verifyAndCaptureRazorpayPayment({
        creds,
        orderId: razorpay_order_id,
        paymentId: razorpay_payment_id,
        signature: razorpay_signature,
        tierKey,
        mode,
        requireOrderSignature: true,
        expectedAmount,
        expectedCurrency,
      });

      return res.json({
        success: true,
        verified: true,
        signatureVerified: verification.signatureVerified,
        orderId: verification.orderId,
        paymentId: verification.paymentId,
        status: verification.status,
        currency: verification.currency,
        amount: verification.amount,
        amountINR: verification.amountINR,
      });
    } catch (err) {
      console.error("[Razorpay] verify-payment error:", err);
      return res.status(err.statusCode || 500).json({
        success: false,
        verified: false,
        error: err.message || "Failed to verify Razorpay payment.",
      });
    }
  });

  // 3. Authoritative server-side subscription fulfillment (replaces client Firestore mutations in autopay.js)
  router.post("/fulfill-subscription", requireFirebaseUser, async (req, res) => {
    try {
      const {
        companyId = "",
        planTier = "Starter",
        razorpayPaymentId = null,
        razorpayOrderId = null,
        razorpaySignature = null,
        isFreeTrial = false,
        accountType = "",
      } = req.body || {};

      const cleanCompanyId = String(companyId || "").trim();
      if (!cleanCompanyId) {
        return res.status(400).json({
          success: false,
          error: "Company identifier is required to activate plan credits.",
        });
      }

      const decoded = req.firebaseUser;
      const authorized = await isUserAuthorizedForCompany(decoded, cleanCompanyId);
      if (!authorized) {
        return res.status(403).json({
          success: false,
          error: "Forbidden: You are not authorized to manage subscriptions for this company.",
        });
      }

      const normalizedTier = isFreeTrial ? "FreeTrial" : normalizePlanTier(planTier);
      const plan = RAZORPAY_PLAN_CATALOG[normalizedTier] || RAZORPAY_PLAN_CATALOG.Starter;
      const isFree = plan.id === "FreeTrial" || Boolean(isFreeTrial);

      const db = getAdminFirestore();
      let verifiedPay = null;
      if (!isFree) {
        const creds = getRazorpayAuthHeader();
        if (!creds) {
          return res.status(503).json({
            success: false,
            error: "Razorpay server credentials are not configured.",
          });
        }
        const preSnap = await db.collection("companies").doc(cleanCompanyId).get();
        const existingPre = preSnap.exists ? preSnap.data() || {} : null;
        const checkout = resolveAuthoritativeCheckout({
          tierKey: plan.id,
          existingData: existingPre,
          useCredits: false,
          requestedMode: "full",
          accountTypeOverride: accountType,
        });
        verifiedPay = await verifyAndCaptureRazorpayPayment({
          creds,
          orderId: razorpayOrderId || "",
          paymentId: razorpayPaymentId || "",
          signature: razorpaySignature || "",
          tierKey: plan.id,
          mode: "full",
          requireOrderSignature: Boolean(razorpayOrderId || razorpaySignature),
          expectedAmount: checkout.totalAmount,
          expectedCurrency: checkout.currency,
        });
      }

      const txResult = await executeSubscriptionFulfillment({
        db,
        companyId: cleanCompanyId,
        planTier,
        verifiedPay,
        isFree,
        accountType,
        actorUid: decoded.uid,
        source: "api_fulfill_subscription",
      });

      return res.json({
        success: true,
        alreadyFulfilled: Boolean(txResult.alreadyFulfilled),
        plan: { ...txResult.plan, credits: txResult.resolvedCredits },
        grantedCredits: txResult.preserveExistingWallet ? 0 : txResult.resolvedCredits,
        paymentId: txResult.paymentId,
        invoiceNumber: txResult.invoiceNumber || null,
        currency: txResult.currency || "INR",
        payload: txResult.payload,
      });
    } catch (err) {
      console.error("[Razorpay] fulfill-subscription error:", err);
      return res.status(err.statusCode || 500).json({
        success: false,
        error: err.message || "Failed to fulfill subscription.",
      });
    }
  });

  // 4. Authoritative server-side wallet + Plan Activation Fee fulfillment
  router.post("/wallet-subscribe", requireFirebaseUser, async (req, res) => {
    try {
      const {
        companyId = "",
        planTier = "Starter",
        razorpayPaymentId = null,
        razorpayOrderId = null,
        razorpaySignature = null,
      } = req.body || {};

      const cleanCompanyId = String(companyId || "").trim();
      if (!cleanCompanyId) {
        return res.status(400).json({
          success: false,
          error: "Company identifier is required to purchase a subscription.",
        });
      }

      const decoded = req.firebaseUser;
      const authorized = await isUserAuthorizedForCompany(decoded, cleanCompanyId);
      if (!authorized) {
        return res.status(403).json({
          success: false,
          error: "Forbidden: You are not authorized to activate subscriptions for this company.",
        });
      }

      const key = normalizePaidPlanTier(planTier);
      const db = getAdminFirestore();
      const preSnap = await db.collection("companies").doc(cleanCompanyId).get();
      if (!preSnap.exists) {
        return res.status(404).json({
          success: false,
          error: "Registered account record was not found.",
        });
      }

      const cleanPaymentId = String(razorpayPaymentId || "").trim();
      if (cleanPaymentId) {
        const [globalPaySnap, companyPaySnap] = await Promise.all([
          db.collection("razorpay_transactions").doc(cleanPaymentId).get(),
          db.collection("companies").doc(cleanCompanyId).collection("payments").doc(cleanPaymentId).get(),
        ]);

        const globalData = globalPaySnap.exists ? globalPaySnap.data() || {} : null;
        if (globalData?.companyId && globalData.companyId !== cleanCompanyId) {
          return res.status(409).json({
            success: false,
            error: "This Razorpay Payment ID has already been redeemed on another account.",
          });
        }

        const fulfilledRecord =
          globalData?.fulfilled === true
            ? globalData
            : companyPaySnap.exists &&
              (companyPaySnap.data()?.fulfilled === true || companyPaySnap.data()?.status === "CAPTURED")
            ? companyPaySnap.data() || {}
            : null;

        if (fulfilledRecord) {
          const preData = preSnap.data() || {};
          const fulfilledKey = normalizePaidPlanTier(fulfilledRecord.planTier || key);
          const fulfilledPlan = RAZORPAY_PLAN_CATALOG[fulfilledKey] || RAZORPAY_PLAN_CATALOG[key];
          const paidCurr = fulfilledRecord.currency || preData.lastPaymentCurrency || "INR";
          const paidAmt = Number(fulfilledRecord.amountPaid ?? 0);
          return res.json({
            success: true,
            alreadyFulfilled: true,
            plan: fulfilledPlan,
            currency: paidCurr,
            billingRegion: fulfilledRecord.billingRegion || preData.billingRegion || "india",
            invoiceNumber: fulfilledRecord.invoiceNumber || preData.lastInvoiceNumber || null,
            deductedCredits: Number(fulfilledRecord.creditsDeducted ?? fulfilledPlan.priceINR ?? 0),
            activationFeeAmount: Number(fulfilledRecord.activationFeeAmount ?? 0),
            activationFeeINR: Number(fulfilledRecord.baseAmountINR ?? fulfilledRecord.activationFeeAmount ?? 0),
            creditOffsetAmount: Number(fulfilledRecord.creditOffsetAmount ?? 0),
            creditOffsetINR: Number(fulfilledRecord.creditOffsetAmount ?? 0),
            taxAmount: Number(fulfilledRecord.taxAmount ?? 0),
            taxLabel: fulfilledRecord.taxLabel || (paidCurr === "USD" ? "Export of Services (0% GST)" : "GST (18%)"),
            gstAmountINR: Number(fulfilledRecord.gstAmountINR ?? fulfilledRecord.taxAmount ?? 0),
            totalPayable: paidAmt,
            totalPayableINR: paidCurr === "INR" ? paidAmt : 0,
            remainingBalance: Number(preData.walletBalance ?? 0),
            paymentId: fulfilledRecord.paymentId || cleanPaymentId,
            paymentMethod: fulfilledRecord.paymentMethod || "Razorpay",
          });
        }
      }

      const checkout = resolveAuthoritativeCheckout({
        tierKey: key,
        existingData: preSnap.data() || {},
        useCredits: true,
      });

      let verifiedPay = null;
      if (checkout.totalAmount > 0) {
        const creds = getRazorpayAuthHeader();
        if (!creds) {
          return res.status(503).json({
            success: false,
            error: "Razorpay server credentials are not configured.",
          });
        }

        verifiedPay = await verifyAndCaptureRazorpayPayment({
          creds,
          orderId: razorpayOrderId || "",
          paymentId: cleanPaymentId,
          signature: razorpaySignature || "",
          tierKey: key,
          mode: checkout.mode,
          requireOrderSignature: Boolean(razorpayOrderId || razorpaySignature),
          expectedAmount: checkout.totalAmount,
          expectedCurrency: checkout.currency,
        });
      }

      const txResult = await executeWalletSubscriptionFulfillment({
        db,
        companyId: cleanCompanyId,
        planTier: key,
        verifiedPay,
        idempotencyPaymentId: cleanPaymentId,
        actorUid: decoded.uid,
        source: "api_wallet_subscribe",
      });

      const paidCurrency = txResult.currency || checkout.currency;
      const paidTotal =
        txResult.totalPaid !== undefined
          ? txResult.totalPaid
          : checkout.totalAmount <= 0
          ? 0
          : verifiedPay?.amount !== undefined
          ? verifiedPay.amount
          : checkout.totalAmount;

      return res.json({
        success: true,
        alreadyFulfilled: Boolean(txResult.alreadyFulfilled),
        plan: txResult.plan,
        currency: paidCurrency,
        billingRegion: checkout.billingRegion,
        invoiceNumber: txResult.invoiceNumber || null,
        deductedCredits: txResult.cost,
        activationFeeAmount: txResult.breakdown?.activationFeeAmount ?? checkout.activationFeeAmount,
        activationFeeINR: txResult.breakdown?.activationFeeINR ?? checkout.activationFeeINR,
        creditOffsetAmount: txResult.breakdown?.creditOffsetAmount ?? checkout.creditOffsetAmount,
        creditOffsetINR: txResult.breakdown?.creditOffsetINR ?? checkout.creditOffsetINR,
        taxAmount: txResult.breakdown?.taxAmount ?? checkout.taxAmount,
        taxLabel: txResult.breakdown?.taxLabel ?? checkout.taxLabel,
        gstAmountINR: txResult.breakdown?.gstINR ?? checkout.gstINR,
        totalPayable: paidTotal,
        totalPayableINR: paidCurrency === "INR" ? paidTotal : 0,
        remainingBalance: txResult.remainingBalance,
        paymentId: txResult.paymentId,
        paymentMethod: txResult.paymentMethod || "Invien Credits Wallet",
      });
    } catch (err) {
      console.error("[Razorpay] wallet-subscribe error:", err);
      return res.status(err.statusCode || 500).json({
        success: false,
        error: err.message || "Failed to activate subscription using Invien Wallet.",
      });
    }
  });

  // 5. Server-side idempotent welcome credits grant once an account is Active
  router.post("/ensure-welcome-credits", requireFirebaseUser, async (req, res) => {
    try {
      const cleanCompanyId = String(req.body?.companyId || "").trim();
      if (!cleanCompanyId) {
        return res.status(400).json({ success: false, error: "Company identifier is required." });
      }

      const decoded = req.firebaseUser;
      const authorized = await isUserAuthorizedForCompany(decoded, cleanCompanyId);
      if (!authorized) {
        return res.status(403).json({
          success: false,
          error: "Forbidden: You are not authorized to provision welcome credits for this studio.",
        });
      }

      const db = getAdminFirestore();
      const compRef = db.collection("companies").doc(cleanCompanyId);
      const now = new Date();
      const nowIso = now.toISOString();
      const validityDays = 65;
      const expiryDate = new Date(now.getTime() + validityDays * 24 * 60 * 60 * 1000).toISOString();

      const txResult = await db.runTransaction(async (tx) => {
        const snap = await tx.get(compRef);
        if (!snap.exists) {
          return { granted: false, credits: 0 };
        }

        const data = snap.data() || {};
        const statusLower = String(data.companyStatus || "").toLowerCase();
        const alreadyProvisioned = Boolean(
          data.initialCreditsGranted === true ||
            data.creditsClaimed === true ||
            data.subscriptionCompleted === true ||
            Boolean(data.planTier) ||
            Boolean(data.creditsExpiryDate) ||
            (data.walletBalance ?? 0) > 0
        );

        if (statusLower !== "active" || alreadyProvisioned) {
          return { granted: false, credits: Number(data.walletBalance ?? 0) };
        }

        const grantCredits = getFreeTrialCreditsForAccountType(data.accountType || "Company");

        tx.update(compRef, {
          walletBalance: grantCredits,
          totalCreditsClaimed: grantCredits,
          initialCreditsGranted: true,
          creditsClaimed: true,
          creditsValidityDays: validityDays,
          creditsActivationDate: nowIso,
          creditsExpiryDate: expiryDate,
          subscriptionCompleted: false,
          updatedAt: FieldValue.serverTimestamp(),
        });

        const walletTxRef = compRef.collection("wallet_transactions").doc("activation_welcome_grant");
        tx.set(walletTxRef, {
          transactionId: "activation_welcome_grant",
          companyId: cleanCompanyId,
          type: "CREDIT",
          amount: grantCredits,
          balanceBefore: 0,
          balanceAfter: grantCredits,
          accountType: data.accountType || "Company",
          reason: "Account Verification Welcome Credits (65-day validity)",
          validityDays,
          expiresAt: expiryDate,
          createdAt: nowIso,
          createdTimestamp: FieldValue.serverTimestamp(),
        });

        return { granted: true, credits: grantCredits };
      });

      return res.json({ success: true, ...txResult });
    } catch (err) {
      console.error("[Razorpay] ensure-welcome-credits error:", err);
      return res.status(err.statusCode || 500).json({
        success: false,
        error: err.message || "Failed to provision welcome credits.",
      });
    }
  });

  return router;
}

/**
 * Raw-body webhook handler for asynchronous Razorpay lifecycle events.
 * Fails closed unless RAZORPAY_WEBHOOK_SECRET and valid X-Razorpay-Signature are present.
 */
function createRazorpayWebhookHandler() {
  return async (req, res) => {
    try {
      const webhookSecret = (process.env.RAZORPAY_WEBHOOK_SECRET || "").trim();
      if (!webhookSecret) {
        return res.status(503).json({
          success: false,
          error: "RAZORPAY_WEBHOOK_SECRET is not configured on the server.",
        });
      }

      const providedSignature = String(req.headers["x-razorpay-signature"] || "").trim();
      const rawBody = Buffer.isBuffer(req.body)
        ? req.body
        : Buffer.from(typeof req.body === "string" ? req.body : JSON.stringify(req.body || {}));

      const expectedSignature = crypto
        .createHmac("sha256", webhookSecret)
        .update(rawBody)
        .digest("hex");

      if (!timingSafeHexCompare(expectedSignature, providedSignature)) {
        return res.status(400).json({ success: false, error: "Invalid webhook signature." });
      }

      const event = JSON.parse(rawBody.toString("utf8"));
      const eventName = event?.event || "";
      const paymentEntity = event?.payload?.payment?.entity;

      if (
        (eventName === "payment.captured" || eventName === "order.paid") &&
        paymentEntity?.id &&
        isFirebaseAdminConfigured()
      ) {
        const db = getAdminFirestore();
        const paymentId = String(paymentEntity.id).trim();
        const notes = paymentEntity.notes || {};
        const companyId = String(
          notes.companyId || notes.company_id || notes.company_name || ""
        ).trim();
        const noteTier = String(notes.planTier || notes.plan_tier || "").trim();
        const noteMode = String(notes.mode || "").trim().toLowerCase();

        if (companyId) {
          const globalRef = db.collection("razorpay_transactions").doc(paymentId);
          const globalSnap = await globalRef.get();

          if (globalSnap.exists && globalSnap.data()?.fulfilled === true) {
            return res.json({
              success: true,
              received: true,
              alreadyFulfilled: true,
              event: eventName,
            });
          }

          let autoFulfilled = false;
          let autoFulfillNote = "";

          if (noteTier) {
            const eventCurrency = String(paymentEntity.currency || "INR").trim().toUpperCase();
            const eventMinor = Number(paymentEntity.amount || 0);
            const eventMajor = roundCurrency(eventMinor / 100);
            const verifiedPay = {
              paymentId,
              orderId: paymentEntity.order_id || null,
              signatureVerified: true,
              status: "captured",
              currency: eventCurrency,
              amountMinorUnits: eventMinor,
              amountPaise: eventMinor,
              amount: eventMajor,
              amountINR: eventCurrency === "INR" ? eventMajor : 0,
              international: Boolean(paymentEntity.international || eventCurrency === "USD"),
              method: paymentEntity.method || "razorpay",
            };

            try {
              if (
                noteMode === "activation_fee" ||
                noteMode === "credits_activation" ||
                noteMode === "credits_discount"
              ) {
                await executeWalletSubscriptionFulfillment({
                  db,
                  companyId,
                  planTier: noteTier,
                  verifiedPay,
                  actorUid: String(notes.uid || "").trim(),
                  source: "webhook",
                });
                autoFulfilled = true;
              } else if (noteMode === "full") {
                await executeSubscriptionFulfillment({
                  db,
                  companyId,
                  planTier: noteTier,
                  verifiedPay,
                  isFree: false,
                  actorUid: String(notes.uid || "").trim(),
                  source: "webhook",
                });
                autoFulfilled = true;
              }
            } catch (fulfillErr) {
              autoFulfillNote = fulfillErr.message || "Deferred to client API fulfillment.";
              console.warn(
                `[Razorpay] Webhook auto-fulfillment notice for ${paymentId}:`,
                autoFulfillNote
              );
            }
          }

          if (!autoFulfilled) {
            await db.runTransaction(async (tx) => {
              const latestGlobal = await tx.get(globalRef);
              if (latestGlobal.exists && latestGlobal.data()?.fulfilled === true) {
                return;
              }
              tx.set(
                globalRef,
                {
                  paymentId,
                  orderId: paymentEntity.order_id || null,
                  companyId,
                  planTier: noteTier || "Starter",
                  mode: noteMode || "unknown",
                  amountPaid: Number(paymentEntity.amount || 0) / 100,
                  amountPaidINR:
                    String(paymentEntity.currency || "INR").toUpperCase() === "INR"
                      ? Number(paymentEntity.amount || 0) / 100
                      : 0,
                  currency: paymentEntity.currency || "INR",
                  status: "CAPTURED",
                  fulfilled: false,
                  source: "webhook",
                  webhookFulfillmentNote: autoFulfillNote || "Awaiting API fulfillment",
                  signatureVerified: true,
                  verifiedAt: FieldValue.serverTimestamp(),
                  createdAt: new Date().toISOString(),
                },
                { merge: true }
              );
            });
          }
        }
      }

      return res.json({ success: true, received: true, event: eventName });
    } catch (err) {
      console.error("[Razorpay] webhook error:", err);
      return res.status(500).json({ success: false, error: "Webhook processing failed." });
    }
  };
}

module.exports = {
  createRazorpayRouter,
  createRazorpayWebhookHandler,
  GST_RATE,
  RAZORPAY_PLAN_CATALOG,
  normalizePlanTier,
  resolveAuthoritativeCheckout,
  resolveAuthoritativeBreakdown,
  resolveAuthoritativeAmountINR,
  timingSafeHexCompare,
};
