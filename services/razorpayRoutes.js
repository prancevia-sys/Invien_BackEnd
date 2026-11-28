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
 * Authoritative server-side Razorpay pricing catalog (in INR).
 * Prevents client-side amount tampering during checkout & fulfillment.
 */
const GST_RATE = 0.18;

const RAZORPAY_PLAN_CATALOG = {
  FreeTrial: {
    id: "FreeTrial",
    title: "Free Trial",
    fullPriceINR: 0,
    activationFeeUsingCreditsINR: 0,
    validityDays: 65,
    isFree: true,
  },
  Starter: {
    id: "Starter",
    title: "Starter Plan",
    fullPriceINR: 499,
    activationFeeUsingCreditsINR: 10,
    validityDays: 30,
    isFree: false,
  },
  Standard: {
    id: "Standard",
    title: "Standard Plan",
    fullPriceINR: 799,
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

const roundCurrencyINR = (val) => Number((Number(val) || 0).toFixed(2));

const getFreeTrialCreditsForAccountType = (accountType = "Company") => {
  const s = String(accountType || "").toLowerCase();
  if (s.includes("individual") || s.includes("student")) {
    return 1000;
  }
  return 1600;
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
}) => {
  const key = normalizePaidPlanTier(tierKey);
  const plan = RAZORPAY_PLAN_CATALOG[key] || RAZORPAY_PLAN_CATALOG.Starter;
  const fullPriceINR = Number(plan.fullPriceINR);
  const modeStr = String(requestedMode || "").toLowerCase();

  if (!existingData) {
    const isActivation = modeStr === "activation_fee" || modeStr === "credits_activation";
    const baseINR = isActivation ? Number(plan.activationFeeUsingCreditsINR) : fullPriceINR;
    const gstINR = roundCurrencyINR(baseINR * GST_RATE);
    const totalINR = roundCurrencyINR(baseINR + gstINR);
    return {
      tierKey: key,
      plan,
      mode: isActivation ? "activation_fee" : "full",
      fullPriceINR,
      hasUsedActivationFee: !isActivation,
      canUseActivationFee: isActivation,
      creditsToDeduct: isActivation ? fullPriceINR : 0,
      creditOffsetINR: isActivation ? fullPriceINR : 0,
      activationFeeINR: isActivation ? Number(plan.activationFeeUsingCreditsINR) : 0,
      baseINR,
      gstINR,
      totalINR,
      totalPaise: Math.round(totalINR * 100),
      zeroPaymentRequired: totalINR <= 0,
    };
  }

  const hasUsedActivationFee = hasCompanyUsedActivationFee(existingData);
  const { spendableCredits, isCreditsExpired } = getSpendableCreditsFromCompany(existingData);
  const shouldApplyCredits = Boolean(useCredits) && !isCreditsExpired && spendableCredits > 0;

  if (!shouldApplyCredits) {
    const baseINR = fullPriceINR;
    const gstINR = roundCurrencyINR(baseINR * GST_RATE);
    const totalINR = roundCurrencyINR(baseINR + gstINR);
    return {
      tierKey: key,
      plan,
      mode: "full",
      fullPriceINR,
      hasUsedActivationFee,
      canUseActivationFee: false,
      creditsToDeduct: 0,
      creditOffsetINR: 0,
      activationFeeINR: 0,
      baseINR,
      gstINR,
      totalINR,
      totalPaise: Math.round(totalINR * 100),
      zeroPaymentRequired: false,
    };
  }

  // First-time Welcome Credits Activation: Rs. 10 (Starter) / Rs. 20 (Standard) + 18% GST
  if (!hasUsedActivationFee && spendableCredits >= fullPriceINR) {
    const activationFeeINR = Number(plan.activationFeeUsingCreditsINR);
    const gstINR = roundCurrencyINR(activationFeeINR * GST_RATE);
    const totalINR = roundCurrencyINR(activationFeeINR + gstINR);
    return {
      tierKey: key,
      plan,
      mode: "activation_fee",
      fullPriceINR,
      hasUsedActivationFee: false,
      canUseActivationFee: true,
      creditsToDeduct: fullPriceINR,
      creditOffsetINR: fullPriceINR,
      activationFeeINR,
      baseINR: activationFeeINR,
      gstINR,
      totalINR,
      totalPaise: Math.round(totalINR * 100),
      zeroPaymentRequired: false,
    };
  }

  // After 1st use OR when partial credits (< plan price) exist:
  // Plan Activation Fee NEVER applies; subtract available credits directly from Rs. 499 / Rs. 799.
  const creditOffsetINR = Math.min(spendableCredits, fullPriceINR);
  const baseINR = roundCurrencyINR(Math.max(0, fullPriceINR - creditOffsetINR));
  const gstINR = roundCurrencyINR(baseINR * GST_RATE);
  const totalINR = roundCurrencyINR(baseINR + gstINR);
  return {
    tierKey: key,
    plan,
    mode: "credits_discount",
    fullPriceINR,
    hasUsedActivationFee,
    canUseActivationFee: false,
    creditsToDeduct: creditOffsetINR,
    creditOffsetINR,
    activationFeeINR: 0,
    baseINR,
    gstINR,
    totalINR,
    totalPaise: Math.round(totalINR * 100),
    zeroPaymentRequired: totalINR <= 0,
  };
};

const resolveAuthoritativeBreakdown = (tierKey, mode = "activation_fee") => {
  return resolveAuthoritativeCheckout({ tierKey, requestedMode: mode });
};

const resolveAuthoritativeAmountINR = (tierKey, mode = "activation_fee") => {
  return resolveAuthoritativeBreakdown(tierKey, mode).totalINR;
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
}) {
  const cleanOrderId = String(orderId || "").trim();
  const cleanPaymentId = String(paymentId || "").trim();
  const cleanSignature = String(signature || "").trim();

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

  const resolvedExpectedINR =
    expectedAmountINR !== null && expectedAmountINR !== undefined
      ? Number(expectedAmountINR)
      : resolveAuthoritativeAmountINR(tierKey, mode);
  const expectedAmountPaise = Math.round(resolvedExpectedINR * 100);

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

  // Allow test-mode ₹1/₹2 hosted pages ONLY when Razorpay credentials are test keys; live payments must match authoritative INR amount
  const isLiveKey = creds.keyId.startsWith("rzp_live_");
  const paidAmountPaise = Number(payData.amount || 0);
  if (isLiveKey && paidAmountPaise < expectedAmountPaise) {
    const err = new Error(
      `Paid amount (₹${(paidAmountPaise / 100).toFixed(2)}) is less than required plan amount (₹${(expectedAmountPaise / 100).toFixed(2)}).`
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
          amount: paidAmountPaise,
          currency: payData.currency || "INR",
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

  return {
    paymentId: cleanPaymentId,
    orderId: cleanOrderId || payData.order_id || null,
    signatureVerified: signatureVerified || finalStatus === "captured",
    status: finalStatus,
    amountPaise: paidAmountPaise,
    amountINR: paidAmountPaise / 100,
    method: payData.method || "razorpay",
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

    if (!effectiveIsFree && verifiedPay) {
      const companyPaymentRef = compRef.collection("payments").doc(verifiedPay.paymentId);
      const globalPaymentRef = db.collection("razorpay_transactions").doc(verifiedPay.paymentId);
      const breakdown = resolveAuthoritativeBreakdown(plan.id, "full");
      const paymentReceipt = {
        paymentId: verifiedPay.paymentId,
        orderId: verifiedPay.orderId || null,
        signatureVerified: verifiedPay.signatureVerified,
        companyId: cleanCompanyId,
        uid: resolvedActorUid || source,
        planTier: plan.id,
        creditsCredited: preserveExistingWallet ? 0 : resolvedCredits,
        baseAmountINR: breakdown.baseINR,
        gstAmountINR: breakdown.gstINR,
        gstRate: GST_RATE,
        amountPaidINR: verifiedPay.amountINR || breakdown.totalINR,
        currency: "INR",
        paymentMethod: "Razorpay",
        status: "CAPTURED",
        fulfilled: true,
        source,
        isUpgrade: hasCompletedPlanBefore,
        verifiedAt: FieldValue.serverTimestamp(),
        createdAt: new Date().toISOString(),
      };
      tx.set(companyPaymentRef, paymentReceipt, { merge: true });
      tx.set(globalPaymentRef, paymentReceipt, { merge: true });
    }

    const now = new Date();
    const nowIso = now.toISOString();
    const validityDays = 65;
    const expiryDate = new Date(now.getTime() + validityDays * 24 * 60 * 60 * 1000).toISOString();
    const subscriptionEndIso = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString();
    const isStandard = plan.id === "Standard";
    const breakdown = resolveAuthoritativeBreakdown(plan.id, "full");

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
      lastPaymentAmount: effectiveIsFree ? 0 : verifiedPay?.amountINR || breakdown.totalINR,
      lastPaymentMethod: effectiveIsFree ? "Free Trial" : "Razorpay",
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
    };
  });
}

async function executeWalletSubscriptionFulfillment({
  db,
  companyId,
  planTier = "Starter",
  verifiedPay = null,
  actorUid = "",
  source = "api",
}) {
  const cleanCompanyId = String(companyId || "").trim();
  const key = normalizePaidPlanTier(planTier);
  const plan = RAZORPAY_PLAN_CATALOG[key];
  const compRef = db.collection("companies").doc(cleanCompanyId);

  return db.runTransaction(async (tx) => {
    const companyPaymentRef = verifiedPay?.paymentId
      ? compRef.collection("payments").doc(verifiedPay.paymentId)
      : null;
    const globalPaymentRef = verifiedPay?.paymentId
      ? db.collection("razorpay_transactions").doc(verifiedPay.paymentId)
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
          breakdown: checkout,
          remainingBalance: Number(existing.walletBalance ?? 0),
          paymentId: verifiedPay?.paymentId || gData.paymentId,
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
          breakdown: checkout,
          remainingBalance: Number(existing.walletBalance ?? 0),
          paymentId: verifiedPay?.paymentId || cData.paymentId,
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

    if (checkout.totalINR > 0 && !verifiedPay?.paymentId) {
      const err = new Error(
        `Rs. ${checkout.totalINR.toFixed(2)} payment via Razorpay is required to complete this subscription.`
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
    const paymentMethodLabel =
      checkout.mode === "activation_fee"
        ? "Plan Activation Fees using credits"
        : checkout.totalINR <= 0
        ? "Invien Credits Wallet"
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
      autopayStatus: checkout.totalINR <= 0 ? "Active (Wallet)" : "Active",
      gatewayMandateId:
        verifiedPay?.paymentId
          ? `rzp_${verifiedPay.paymentId}`
          : existing.gatewayMandateId || `wallet_${nowMs}`,
      lastPaymentId: paymentIdToRecord,
      lastOrderId: verifiedPay?.orderId || existing.lastOrderId || null,
      lastPaymentSignatureVerified: Boolean(verifiedPay?.signatureVerified || checkout.totalINR <= 0),
      lastPaymentAmount: checkout.totalINR <= 0 ? 0 : verifiedPay?.amountINR || checkout.totalINR,
      planActivationFeeBaseINR: checkout.activationFeeINR,
      planActivationGstINR: checkout.gstINR,
      planActivationFeePaidINR: checkout.mode === "activation_fee" ? verifiedPay?.amountINR || checkout.totalINR : 0,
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
      paymentId: paymentIdToRecord,
      orderId: verifiedPay?.orderId || null,
      signatureVerified: Boolean(verifiedPay?.signatureVerified || checkout.totalINR <= 0),
      companyId: cleanCompanyId,
      uid: resolvedActorUid || source,
      planTier: key,
      creditsCredited: 0,
      creditsDeducted: cost,
      baseAmountINR: checkout.baseINR,
      gstAmountINR: checkout.gstINR,
      gstRate: GST_RATE,
      amountPaidINR: checkout.totalINR <= 0 ? 0 : verifiedPay?.amountINR || checkout.totalINR,
      currency: "INR",
      paymentMethod: paymentMethodLabel,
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
      companyId: cleanCompanyId,
      type: "DEBIT",
      amount: cost,
      balanceBefore: currentBalance,
      balanceAfter: remainingBalance,
      activationFeeBaseINR: checkout.activationFeeINR,
      gstAmountINR: checkout.gstINR,
      activationFeePaidINR: checkout.totalINR <= 0 ? 0 : verifiedPay?.amountINR || checkout.totalINR,
      razorpayPaymentId: verifiedPay?.paymentId || null,
      planTier: key,
      reason:
        checkout.mode === "activation_fee"
          ? `Plan Activation Fees using credits: ${plan.title} (Rs. ${checkout.baseINR} + Rs. ${checkout.gstINR.toFixed(2)} GST = Rs. ${(verifiedPay?.amountINR || checkout.totalINR).toFixed(2)})`
          : `${plan.title} subscription (${cost} Credits applied${checkout.totalINR > 0 ? ` + Rs. ${(verifiedPay?.amountINR || checkout.totalINR).toFixed(2)} paid` : ", fully paid via Credits"})`,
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
      });

      if (breakdown.zeroPaymentRequired) {
        return res.json({
          success: true,
          zeroPaymentRequired: true,
          orderId: null,
          amount: 0,
          amountINR: 0,
          baseAmountINR: 0,
          gstAmountINR: 0,
          creditOffsetINR: breakdown.creditOffsetINR,
          activationFeeINR: 0,
          gstRate: GST_RATE,
          currency: "INR",
          keyId: creds.keyId,
          tier: tierKey,
          mode: breakdown.mode,
        });
      }

      const amountINR = breakdown.totalINR;
      const amountPaise = breakdown.totalPaise;
      const cleanReceipt = `inv_${tierKey.toLowerCase()}_${Date.now()}`.slice(0, 40);

      const rzpRes = await fetch("https://api.razorpay.com/v1/orders", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: creds.authHeader,
        },
        body: JSON.stringify({
          amount: amountPaise,
          currency: "INR",
          receipt: cleanReceipt,
          payment_capture: 1,
          notes: {
            companyId: String(companyId || "").slice(0, 120),
            planTier: tierKey,
            mode: breakdown.mode,
            useCredits: String(Boolean(shouldUseCredits)),
            creditOffsetINR: String(breakdown.creditOffsetINR || 0),
            email: String(email || "").slice(0, 120),
            baseAmountINR: String(breakdown.baseINR),
            gstAmountINR: String(breakdown.gstINR),
            gstRate: "18%",
            purpose:
              breakdown.mode === "activation_fee"
                ? `Plan Activation Fees using credits (Rs. ${breakdown.baseINR} + Rs. ${breakdown.gstINR.toFixed(2)} GST = Rs. ${amountINR.toFixed(2)})`
                : breakdown.creditOffsetINR > 0
                ? `${tierKey} Subscription with Rs. ${breakdown.creditOffsetINR} Credits (Rs. ${breakdown.baseINR} + Rs. ${breakdown.gstINR.toFixed(2)} GST = Rs. ${amountINR.toFixed(2)})`
                : `${tierKey} Monthly Subscription (Rs. ${breakdown.baseINR} + Rs. ${breakdown.gstINR.toFixed(2)} GST = Rs. ${amountINR.toFixed(2)})`,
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
        amountINR,
        baseAmountINR: breakdown.baseINR,
        gstAmountINR: breakdown.gstINR,
        creditOffsetINR: breakdown.creditOffsetINR,
        activationFeeINR: breakdown.activationFeeINR,
        gstRate: GST_RATE,
        currency: orderData.currency || "INR",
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
      } = req.body || {};

      const tierKey = normalizePaidPlanTier(tier);
      const shouldUseCredits =
        typeof useCredits === "boolean"
          ? useCredits
          : mode === "activation_fee" || mode === "credits_activation" || mode === "credits_discount";

      let expectedAmountINR = null;
      if (String(companyId || "").trim() && isFirebaseAdminConfigured()) {
        const snap = await getAdminFirestore()
          .collection("companies")
          .doc(String(companyId).trim())
          .get();
        if (snap.exists) {
          expectedAmountINR = resolveAuthoritativeCheckout({
            tierKey,
            existingData: snap.data() || {},
            useCredits: shouldUseCredits,
            requestedMode: mode,
          }).totalINR;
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
        expectedAmountINR,
      });

      return res.json({
        success: true,
        verified: true,
        signatureVerified: verification.signatureVerified,
        orderId: verification.orderId,
        paymentId: verification.paymentId,
        status: verification.status,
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

      let verifiedPay = null;
      if (!isFree) {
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
          paymentId: razorpayPaymentId || "",
          signature: razorpaySignature || "",
          tierKey: plan.id,
          mode: "full",
          requireOrderSignature: Boolean(razorpayOrderId || razorpaySignature),
        });
      }

      const db = getAdminFirestore();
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

      const checkout = resolveAuthoritativeCheckout({
        tierKey: key,
        existingData: preSnap.data() || {},
        useCredits: true,
      });

      let verifiedPay = null;
      if (checkout.totalINR > 0) {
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
          paymentId: razorpayPaymentId || "",
          signature: razorpaySignature || "",
          tierKey: key,
          mode: checkout.mode,
          requireOrderSignature: Boolean(razorpayOrderId || razorpaySignature),
          expectedAmountINR: checkout.totalINR,
        });
      }

      const txResult = await executeWalletSubscriptionFulfillment({
        db,
        companyId: cleanCompanyId,
        planTier: key,
        verifiedPay,
        actorUid: decoded.uid,
        source: "api_wallet_subscribe",
      });

      return res.json({
        success: true,
        alreadyFulfilled: Boolean(txResult.alreadyFulfilled),
        plan: txResult.plan,
        deductedCredits: txResult.cost,
        activationFeeINR: txResult.breakdown?.activationFeeINR ?? checkout.activationFeeINR,
        creditOffsetINR: txResult.breakdown?.creditOffsetINR ?? checkout.creditOffsetINR,
        gstAmountINR: txResult.breakdown?.gstINR ?? checkout.gstINR,
        totalPayableINR:
          checkout.totalINR <= 0 ? 0 : verifiedPay?.amountINR || checkout.totalINR,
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
            const verifiedPay = {
              paymentId,
              orderId: paymentEntity.order_id || null,
              signatureVerified: true,
              status: "captured",
              amountPaise: Number(paymentEntity.amount || 0),
              amountINR: Number(paymentEntity.amount || 0) / 100,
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
                  amountPaidINR: Number(paymentEntity.amount || 0) / 100,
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
