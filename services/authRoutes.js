const express = require("express");
const {
  getAdminAuth,
  getAdminFirestore,
  isFirebaseAdminConfigured,
} = require("./firebaseAdmin");

const RATE_WINDOW_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS_PER_IP = 20;
const MAX_ATTEMPTS_PER_PHONE = 8;

const ipAttempts = new Map();
const phoneAttempts = new Map();

function getClientIp(req) {
  const fwd = req.headers["x-forwarded-for"];
  if (typeof fwd === "string" && fwd.trim()) {
    return fwd.split(",")[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || "unknown";
}

function checkRateLimit(store, key, limit) {
  const now = Date.now();
  const entry = store.get(key);
  if (!entry || now - entry.windowStart > RATE_WINDOW_MS) {
    store.set(key, { count: 1, windowStart: now });
    return true;
  }
  if (entry.count >= limit) {
    return false;
  }
  entry.count += 1;
  return true;
}

function normalizePhoneDigits(raw) {
  return String(raw || "").replace(/\D/g, "");
}

function isPhoneMatch(inputRaw, storedRaw) {
  const a = normalizePhoneDigits(inputRaw).replace(/^0+/, "");
  const b = normalizePhoneDigits(storedRaw).replace(/^0+/, "");
  if (!a || !b || a.length < 7 || b.length < 7) return false;
  if (a === b) return true;

  // Allow matching 10-digit national number against country-prefixed number (e.g. "9529248894" vs "+91 9529248894"),
  // while keeping two different full country-coded numbers distinct.
  if ((a.length === 10 || b.length === 10) && a.length >= 10 && b.length >= 10) {
    return a.slice(-10) === b.slice(-10);
  }
  return false;
}

async function verifyPasswordWithFirebaseRest(email, password) {
  const apiKey = (
    process.env.FIREBASE_WEB_API_KEY ||
    process.env.VITE_FIREBASE_API_KEY ||
    "AIzaSyCuDOxzkpc_Ux7IfuwJGoFKOW1n86xgdBU"
  ).trim();

  const endpoint = `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(
    apiKey
  )}`;

  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email,
      password,
      returnSecureToken: true,
    }),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const code = data?.error?.message || "AUTH_FAILED";
    const err = new Error(code);
    err.code = code;
    err.status = response.status;
    throw err;
  }

  return data;
}

function createAuthRouter() {
  const router = express.Router();

  router.post("/login-mobile", async (req, res) => {
    try {
      const { mobile, identifier, password } = req.body || {};
      const rawPhone = String(mobile || identifier || "").trim();
      const normalizedDigits = normalizePhoneDigits(rawPhone).replace(/^0+/, "");

      if (!normalizedDigits || normalizedDigits.length < 7 || normalizedDigits.length > 15) {
        return res.status(400).json({
          success: false,
          error: "Please enter a valid registered mobile number.",
        });
      }

      if (!password || typeof password !== "string") {
        return res.status(400).json({
          success: false,
          error: "Please enter your password.",
        });
      }

      const clientIp = getClientIp(req);
      const phoneRateKey =
        normalizedDigits.length >= 10 ? normalizedDigits.slice(-10) : normalizedDigits;

      if (
        !checkRateLimit(ipAttempts, clientIp, MAX_ATTEMPTS_PER_IP) ||
        !checkRateLimit(phoneAttempts, phoneRateKey, MAX_ATTEMPTS_PER_PHONE)
      ) {
        return res.status(429).json({
          success: false,
          error: "Too many sign-in attempts. Please wait 15 minutes or sign in using your Email Address.",
        });
      }

      if (!isFirebaseAdminConfigured()) {
        return res.status(503).json({
          success: false,
          error: "Authentication service is temporarily unavailable. Please sign in with your Email Address.",
        });
      }

      const db = getAdminFirestore();
      const adminAuth = getAdminAuth();

      const companiesSnap = await db
        .collection("companies")
        .select(
          "contactNumber",
          "mobile",
          "phone",
          "contactEmail",
          "adminEmail",
          "email",
          "authProvider",
          "ownerUid",
          "uid"
        )
        .get();

      const matchedAccounts = [];
      companiesSnap.forEach((docSnap) => {
        const d = docSnap.data() || {};
        const candidatePhones = [d.contactNumber, d.mobile, d.phone].filter(Boolean);
        const matched = candidatePhones.some((num) => isPhoneMatch(rawPhone, num));
        if (!matched) return;

        const resolvedEmail = String(
          d.contactEmail || d.adminEmail || d.email || ""
        )
          .trim()
          .toLowerCase();

        if (resolvedEmail) {
          matchedAccounts.push({
            companyId: docSnap.id,
            email: resolvedEmail,
            authProvider: d.authProvider || "",
            uid: d.ownerUid || d.uid || "",
          });
        }
      });

      if (matchedAccounts.length === 0) {
        return res.status(401).json({
          success: false,
          error: "Invalid mobile number or password. Please try again.",
        });
      }

      // Deduplicate by email (in case duplicate docs point to the same email)
      const uniqueByEmail = new Map();
      for (const acc of matchedAccounts) {
        if (!uniqueByEmail.has(acc.email)) {
          uniqueByEmail.set(acc.email, acc);
        }
      }

      if (uniqueByEmail.size > 1) {
        return res.status(409).json({
          success: false,
          error: "Multiple accounts share this mobile number. Please sign in with your Email Address.",
        });
      }

      const targetAccount = Array.from(uniqueByEmail.values())[0];

      try {
        const authResult = await verifyPasswordWithFirebaseRest(
          targetAccount.email,
          password
        );
        const uid = authResult.localId;
        const customToken = await adminAuth.createCustomToken(uid);

        return res.status(200).json({
          success: true,
          customToken,
          companyId: targetAccount.companyId,
        });
      } catch (authErr) {
        const code = String(authErr.code || "");
        if (code.includes("TOO_MANY_ATTEMPTS_TRY_LATER")) {
          return res.status(429).json({
            success: false,
            error: "Too many failed attempts. Please wait a few minutes or reset your password.",
          });
        }

        // Check if account is Google-only (no password provider linked)
        try {
          const userRecord = await adminAuth.getUserByEmail(targetAccount.email);
          const hasPasswordProvider = (userRecord.providerData || []).some(
            (p) => p.providerId === "password"
          );
          if (!hasPasswordProvider && targetAccount.authProvider === "google") {
            return res.status(400).json({
              success: false,
              error: "This account was registered with Google Sign-In. Please click 'Continue with Google' above.",
            });
          }
        } catch {
          // ignore lookup failure; fall through to standard invalid credential error
        }

        return res.status(401).json({
          success: false,
          error: "Invalid mobile number or password. Please try again.",
        });
      }
    } catch (err) {
      console.error("[AuthRoutes] login-mobile error:", err);
      return res.status(500).json({
        success: false,
        error: "Unable to complete mobile sign-in right now. Please try Email Address or try again.",
      });
    }
  });

  return router;
}

module.exports = { createAuthRouter };
