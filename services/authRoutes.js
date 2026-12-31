const express = require("express");
const nodemailer = require("nodemailer");
const {
  getAdminAuth,
  getAdminFirestore,
  isFirebaseAdminConfigured,
} = require("./firebaseAdmin");

const RATE_WINDOW_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS_PER_IP = 20;
const MAX_ATTEMPTS_PER_PHONE = 8;
const MAX_RESET_PER_IP = 12;
const MAX_RESET_PER_EMAIL = 5;

const ipAttempts = new Map();
const phoneAttempts = new Map();
const resetIpAttempts = new Map();
const resetEmailAttempts = new Map();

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

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function getSmtpConfig() {
  const user = (process.env.SMTP_USER || process.env.GMAIL_USER || "").trim();
  const pass = (process.env.SMTP_PASS || process.env.GMAIL_APP_PASSWORD || "").trim();
  const host = (process.env.SMTP_HOST || "smtp.gmail.com").trim();
  const port = Number(process.env.SMTP_PORT || 465);
  const secure = process.env.SMTP_SECURE !== undefined
    ? String(process.env.SMTP_SECURE).toLowerCase() === "true"
    : port === 465;
  const from = (process.env.SMTP_FROM || (user ? `"Invien" <${user}>` : "")).trim();
  const replyTo = (process.env.SMTP_REPLY_TO || user || "").trim();
  return {
    configured: Boolean(user && pass),
    host,
    port,
    secure,
    user,
    pass,
    from,
    replyTo,
  };
}

function buildResetPasswordEmailHtml({ email, resetUrl, siteBase }) {
  const safeEmail = escapeHtml(email);
  const safeUrl = escapeHtml(resetUrl);
  const logoUrl = `${siteBase}/Invien_Logo.png`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Reset your Invien password</title>
</head>
<body style="margin:0;padding:0;background-color:#F4F6FA;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0F172A;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#F4F6FA;padding:36px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:540px;background-color:#FFFFFF;border:1px solid #E2E8F0;border-radius:16px;overflow:hidden;box-shadow:0 8px 24px rgba(15,23,42,0.06);">
          <tr>
            <td style="padding:28px 32px 20px 32px;border-bottom:1px solid #F1F5F9;">
              <table role="presentation" cellspacing="0" cellpadding="0">
                <tr>
                  <td style="vertical-align:middle;padding-right:12px;">
                    <img src="${logoUrl}" alt="Invien" width="38" height="38" style="display:block;border-radius:10px;border:1px solid #E2E8F0;background:#EFF6FF;" />
                  </td>
                  <td style="vertical-align:middle;">
                    <div style="font-size:18px;font-weight:800;letter-spacing:-0.02em;color:#0F172A;">Invien</div>
                    <div style="font-size:11px;font-weight:600;color:#64748B;">by Prancevia Private Limited</div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <tr>
            <td style="padding:28px 32px;">
              <h1 style="margin:0 0 12px 0;font-size:21px;font-weight:800;color:#0F172A;line-height:1.3;">
                Reset your password
              </h1>
              <p style="margin:0 0 16px 0;font-size:14px;line-height:1.6;color:#475569;">
                We received a request to reset the Invien account password associated with <strong style="color:#0F172A;">${safeEmail}</strong>.
              </p>

              <table role="presentation" cellspacing="0" cellpadding="0" style="margin:24px 0;">
                <tr>
                  <td align="center" style="border-radius:12px;background-color:#2563EB;">
                    <a href="${safeUrl}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:13px 28px;font-size:14px;font-weight:700;color:#FFFFFF;text-decoration:none;border-radius:12px;">
                      Reset Password
                    </a>
                  </td>
                </tr>
              </table>

              <p style="margin:0 0 12px 0;font-size:12px;line-height:1.6;color:#64748B;">
                This password reset link expires in 1 hour and can only be used once. If you did not request a password reset, you can safely ignore this email — your password will remain unchanged.
              </p>

              <div style="margin-top:20px;padding:12px 14px;background-color:#F8FAFC;border:1px solid #E2E8F0;border-radius:10px;">
                <div style="font-size:11px;font-weight:700;color:#475569;margin-bottom:4px;">Or copy and paste this link in your browser:</div>
                <div style="font-size:11px;line-height:1.5;word-break:break-all;color:#2563EB;">
                  <a href="${safeUrl}" style="color:#2563EB;text-decoration:underline;">${safeUrl}</a>
                </div>
              </div>
            </td>
          </tr>

          <tr>
            <td style="padding:18px 32px;background-color:#F8FAFC;border-top:1px solid #F1F5F9;font-size:11px;line-height:1.5;color:#64748B;">
              Sent by <strong style="color:#334155;">Invien</strong> &bull; Prancevia Private Limited, Nagpur, India<br />
              Need help? Contact <a href="mailto:invien.office@gmail.com" style="color:#2563EB;text-decoration:none;">invien.office@gmail.com</a>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function buildResetPasswordEmailText({ email, resetUrl }) {
  return [
    "Reset your Invien password",
    "",
    `We received a request to reset the password for your Invien account (${email}).`,
    "",
    "Open this link to choose a new password (expires in 1 hour):",
    resetUrl,
    "",
    "If you didn't request this, you can safely ignore this email.",
    "",
    "Thanks,",
    "Invien Team (Prancevia Private Limited)",
    "Support: invien.office@gmail.com",
  ].join("\n");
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

  router.post("/forgot-password", async (req, res) => {
    try {
      const cleanEmail = String(req.body?.email || "").trim().toLowerCase();
      if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        return res.status(400).json({
          success: false,
          error: "Please enter a valid email address.",
        });
      }

      const clientIp = getClientIp(req);
      if (
        !checkRateLimit(resetIpAttempts, clientIp, MAX_RESET_PER_IP) ||
        !checkRateLimit(resetEmailAttempts, cleanEmail, MAX_RESET_PER_EMAIL)
      ) {
        return res.status(429).json({
          success: false,
          error: "Too many password reset requests. Please wait 15 minutes and try again.",
        });
      }

      const smtp = getSmtpConfig();
      if (!smtp.configured || !isFirebaseAdminConfigured()) {
        return res.status(200).json({
          success: true,
          delivery: "firebase_fallback",
        });
      }

      const adminAuth = getAdminAuth();
      try {
        await adminAuth.getUserByEmail(cleanEmail);
      } catch (lookupErr) {
        if (lookupErr.code === "auth/user-not-found") {
          return res.status(404).json({
            success: false,
            error: "No Invien account found with this email address.",
          });
        }
        throw lookupErr;
      }

      const siteBase = (
        process.env.PUBLIC_SITE_URL || "https://invien.prancevia.com"
      )
        .trim()
        .replace(/\/+$/, "");

      const firebaseResetLink = await adminAuth.generatePasswordResetLink(
        cleanEmail,
        { url: `${siteBase}/login` }
      );

      let brandedResetUrl = firebaseResetLink;
      try {
        const parsed = new URL(firebaseResetLink);
        const oobCode = parsed.searchParams.get("oobCode");
        if (oobCode) {
          brandedResetUrl = `${siteBase}/reset-password?oobCode=${encodeURIComponent(
            oobCode
          )}`;
        }
      } catch {
        // Fallback to original generated link if URL parsing fails
      }

      const transporter = nodemailer.createTransport({
        host: smtp.host,
        port: smtp.port,
        secure: smtp.secure,
        auth: {
          user: smtp.user,
          pass: smtp.pass,
        },
      });

      await transporter.sendMail({
        from: smtp.from,
        replyTo: smtp.replyTo,
        to: cleanEmail,
        subject: "Reset your Invien password",
        text: buildResetPasswordEmailText({
          email: cleanEmail,
          resetUrl: brandedResetUrl,
        }),
        html: buildResetPasswordEmailHtml({
          email: cleanEmail,
          resetUrl: brandedResetUrl,
          siteBase,
        }),
      });

      return res.status(200).json({
        success: true,
        delivery: "smtp",
      });
    } catch (err) {
      console.error("[AuthRoutes] forgot-password error:", err);
      return res.status(500).json({
        success: false,
        error: "Unable to send password reset email right now. Please try again shortly.",
      });
    }
  });

  return router;
}

module.exports = { createAuthRouter };
