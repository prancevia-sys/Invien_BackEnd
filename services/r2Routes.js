const express = require("express");
const { S3Client, PutObjectCommand, DeleteObjectCommand } = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");
const {
  requireFirebaseUser,
  isDecodedTokenAdmin,
  resolveCompanyIdForUser,
  isUserAuthorizedForCompany,
  isFirebaseAdminConfigured,
  getAdminFirestore,
} = require("./firebaseAdmin");

const MAX_PRESIGN_SIZE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB

function getR2Config() {
  const accountId = (process.env.R2_ACCOUNT_ID || "").trim();
  const accessKeyId = (process.env.R2_ACCESS_KEY_ID || "").trim();
  const secretAccessKey = (process.env.R2_SECRET_ACCESS_KEY || "").trim();
  const bucketName = (process.env.R2_BUCKET_NAME || "invien-user-assets").trim();
  const publicDomain = (
    process.env.R2_PUBLIC_DOMAIN || "https://pub-1fc2c5635b6a419b8a2300099c96a6f3.r2.dev"
  )
    .trim()
    .replace(/\/+$/, "");

  if (!accountId || !accessKeyId || !secretAccessKey) {
    return null;
  }

  return { accountId, accessKeyId, secretAccessKey, bucketName, publicDomain };
}

function createS3Client(cfg) {
  return new S3Client({
    region: "auto",
    endpoint: `https://${cfg.accountId}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
    },
  });
}

function sanitizeFolder(folder = "assets") {
  const cleaned = String(folder || "assets")
    .trim()
    .replace(/\\/g, "/")
    .replace(/\.\.+/g, "")
    .replace(/[^a-zA-Z0-9/_-]/g, "_")
    .replace(/^\/+|\/+$/g, "");
  return cleaned || "assets";
}

function sanitizeFileName(name = "upload.bin") {
  const base = String(name || "upload.bin").split(/[\\/]/).pop() || "upload.bin";
  return base.replace(/[^a-zA-Z0-9.-]/g, "_") || "upload.bin";
}

function sanitizeOwnerSlug(raw = "") {
  const slug = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "account";
}

function normalizeAccountRoot(accountType = "") {
  return String(accountType || "").trim().toLowerCase() === "individual"
    ? "individuals"
    : "companies";
}

/**
 * Resolves the authorized Cloudflare R2 storage folder prefix for a user/company/individual.
 * Output prefix follows: companies/<slug> or individuals/<slug> (or admin/<slug> for admin-only uploads).
 */
async function resolveR2OwnerScope(decoded, requestedCompanyId = "", fallbackAccountType = "") {
  const isAdmin = isDecodedTokenAdmin(decoded);
  let targetCompanyId = String(requestedCompanyId || "").trim();

  if (!targetCompanyId) {
    targetCompanyId = String((await resolveCompanyIdForUser(decoded)) || "").trim();
  }

  if (!targetCompanyId) {
    if (isAdmin) {
      const adminSlug = sanitizeOwnerSlug(
        decoded?.email?.split("@")[0] || decoded?.uid || "main-admin"
      );
      return {
        companyId: "",
        accountType: "Admin",
        rootFolder: "admin",
        ownerSlug: adminSlug,
        prefix: `admin/${adminSlug}`,
        isAdminScope: true,
      };
    }
    return null;
  }

  const authorized = await isUserAuthorizedForCompany(decoded, targetCompanyId);
  if (!authorized) {
    const err = new Error("Forbidden: You are not authorized to access storage for this account.");
    err.statusCode = 403;
    throw err;
  }

  let accountType = fallbackAccountType || "Company";
  let displayName = targetCompanyId;

  if (isFirebaseAdminConfigured()) {
    try {
      const compSnap = await getAdminFirestore().collection("companies").doc(targetCompanyId).get();
      if (compSnap.exists) {
        const compData = compSnap.data() || {};
        if (compData.accountType) {
          accountType = compData.accountType;
        }
        if (compData.name) {
          displayName = compData.name;
        }
      }
    } catch (err) {
      console.warn("[R2] Failed to read accountType from Firestore, using fallback:", err.message);
    }
  }

  const rootFolder = normalizeAccountRoot(accountType);
  const ownerSlug = sanitizeOwnerSlug(displayName || targetCompanyId);

  return {
    companyId: targetCompanyId,
    accountType,
    rootFolder,
    ownerSlug,
    prefix: `${rootFolder}/${ownerSlug}`,
    isAdminScope: false,
  };
}

function isOwnTempKey(key = "", uid = "") {
  if (!key || !uid) return false;
  if (key.startsWith(`temp_converter/${uid}/`)) return true;
  const escapedUid = uid.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^temp_converter/(companies|individuals)/[^/]+/${escapedUid}/`).test(key);
}

function extractR2Key(keyOrUrl, publicDomain) {
  if (!keyOrUrl || typeof keyOrUrl !== "string") return "";
  let key = keyOrUrl.trim();
  const normalizedBase = String(publicDomain || "").replace(/\/+$/, "");

  if (normalizedBase && key.startsWith(normalizedBase)) {
    key = key.slice(normalizedBase.length);
  } else if (/^https?:\/\//i.test(key)) {
    try {
      key = new URL(key).pathname;
    } catch {
      return "";
    }
  }

  key = key.replace(/^\/+/, "");
  if (!key || key.includes("..")) return "";
  return key;
}

function createR2Router() {
  const router = express.Router();

  router.get("/status", (req, res) => {
    const cfg = getR2Config();
    res.json({
      success: true,
      configured: Boolean(cfg),
      firebaseAdminConfigured: isFirebaseAdminConfigured(),
      bucketName: cfg ? cfg.bucketName : null,
      publicDomain: cfg ? cfg.publicDomain : null,
    });
  });

  // POST /api/r2/presign-upload
  router.post("/presign-upload", requireFirebaseUser, async (req, res) => {
    try {
      const cfg = getR2Config();
      if (!cfg) {
        return res.status(503).json({
          success: false,
          error:
            "Cloudflare R2 credentials (R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY) are not configured on the backend.",
        });
      }

      const {
        fileName = "",
        contentType = "application/octet-stream",
        folder = "assets",
        sizeBytes = 0,
        companyId = "",
        accountType = "",
      } = req.body || {};

      if (!fileName || typeof fileName !== "string") {
        return res.status(400).json({ success: false, error: "fileName is required." });
      }

      const numericSize = Number(sizeBytes) || 0;
      if (numericSize < 0 || numericSize > MAX_PRESIGN_SIZE_BYTES) {
        return res.status(400).json({
          success: false,
          error: "Requested file size exceeds the allowed 2 GB single-object upload limit.",
        });
      }

      let cleanFolder = sanitizeFolder(folder);
      const isTempConverter = cleanFolder === "temp_converter" || cleanFolder.startsWith("temp_converter/");
      const decoded = req.firebaseUser;

      let ownerScope = null;
      if (isTempConverter) {
        try {
          ownerScope = await resolveR2OwnerScope(decoded, companyId, accountType);
        } catch (scopeErr) {
          if (scopeErr?.statusCode === 403) {
            return res.status(403).json({
              success: false,
              error: scopeErr.message,
            });
          }
        }
      } else {
        ownerScope = await resolveR2OwnerScope(decoded, companyId, accountType);
        if (!ownerScope) {
          return res.status(403).json({
            success: false,
            error: "No authorized company or individual association found for this account.",
          });
        }
      }

      const cleanName = sanitizeFileName(fileName);
      let key = "";
      if (isTempConverter) {
        const tempOwner =
          ownerScope && !ownerScope.isAdminScope ? `${ownerScope.prefix}/` : "";
        const uidPart = decoded?.uid ? `${decoded.uid}/` : "";
        key = `${cleanFolder}/${tempOwner}${uidPart}${Date.now()}-${cleanName}`;
      } else {
        if (cleanFolder.startsWith(`${ownerScope.prefix}/`)) {
          cleanFolder = cleanFolder.slice(ownerScope.prefix.length + 1) || "assets";
        }
        key = `${ownerScope.prefix}/${cleanFolder}/${Date.now()}-${cleanName}`;
      }

      const mimeType = String(contentType || "application/octet-stream").trim() || "application/octet-stream";

      const s3 = createS3Client(cfg);
      const command = new PutObjectCommand({
        Bucket: cfg.bucketName,
        Key: key,
        ContentType: mimeType,
      });

      const uploadUrl = await getSignedUrl(s3, command, { expiresIn: 900 });
      const fileUrl = `${cfg.publicDomain}/${key}`;

      return res.json({
        success: true,
        uploadUrl,
        key,
        fileUrl,
        contentType: mimeType,
        expiresIn: 900,
        ownerPrefix: ownerScope?.prefix || "",
        accountType: ownerScope?.accountType || "",
        companyId: ownerScope?.companyId || "",
      });
    } catch (err) {
      console.error("[R2] presign-upload error:", err);
      return res.status(err.statusCode || 500).json({
        success: false,
        error: err.message || "Failed to generate presigned Cloudflare R2 upload URL.",
      });
    }
  });

  // POST /api/r2/delete
  router.post("/delete", requireFirebaseUser, async (req, res) => {
    try {
      const cfg = getR2Config();
      if (!cfg) {
        return res.status(503).json({
          success: false,
          error:
            "Cloudflare R2 credentials (R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY) are not configured on the backend.",
        });
      }

      const { keyOrUrl = "", companyId = "" } = req.body || {};
      const key = extractR2Key(keyOrUrl, cfg.publicDomain);
      if (!key) {
        return res.status(400).json({ success: false, error: "Valid R2 object key or URL is required." });
      }

      const decoded = req.firebaseUser;
      const isOwnTemp = isOwnTempKey(key, decoded?.uid);
      const isAdmin = isDecodedTokenAdmin(decoded);

      if (!isAdmin && !isOwnTemp) {
        const ownerScope = await resolveR2OwnerScope(decoded, companyId);
        if (!ownerScope) {
          return res.status(403).json({
            success: false,
            error: "Forbidden: Only admins or authorized studio/individual owners can delete persistent R2 objects.",
          });
        }

        const isTenantScopedKey =
          key.startsWith("companies/") ||
          key.startsWith("individuals/") ||
          key.startsWith("admin/");
        if (isTenantScopedKey && !key.startsWith(`${ownerScope.prefix}/`)) {
          return res.status(403).json({
            success: false,
            error: "Forbidden: You can only delete files stored inside your own account folder.",
          });
        }
      }

      const s3 = createS3Client(cfg);
      await s3.send(
        new DeleteObjectCommand({
          Bucket: cfg.bucketName,
          Key: key,
        })
      );

      return res.json({
        success: true,
        deleted: true,
        key,
      });
    } catch (err) {
      console.error("[R2] delete error:", err);
      return res.status(err.statusCode || 500).json({
        success: false,
        error: err.message || "Failed to delete object from Cloudflare R2.",
      });
    }
  });

  return router;
}

module.exports = { createR2Router };
