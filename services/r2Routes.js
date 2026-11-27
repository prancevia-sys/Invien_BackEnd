const express = require("express");
const { S3Client, PutObjectCommand, DeleteObjectCommand } = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");
const {
  requireFirebaseUser,
  isDecodedTokenAdmin,
  resolveCompanyIdForUser,
  isUserAuthorizedForCompany,
  isFirebaseAdminConfigured,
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

      const cleanFolder = sanitizeFolder(folder);
      const isTempConverter = cleanFolder === "temp_converter" || cleanFolder.startsWith("temp_converter/");
      const decoded = req.firebaseUser;

      if (!isTempConverter && !isDecodedTokenAdmin(decoded)) {
        const targetCompanyId = String(companyId || (await resolveCompanyIdForUser(decoded)) || "").trim();
        if (!targetCompanyId) {
          return res.status(403).json({
            success: false,
            error: "No authorized company association found for this account.",
          });
        }
        const authorized = await isUserAuthorizedForCompany(decoded, targetCompanyId);
        if (!authorized) {
          return res.status(403).json({
            success: false,
            error: "Forbidden: You are not authorized to upload files for this company.",
          });
        }
      }

      const cleanName = sanitizeFileName(fileName);
      const uniquePrefix = isTempConverter && decoded?.uid ? `${decoded.uid}/` : "";
      const key = `${cleanFolder}/${uniquePrefix}${Date.now()}-${cleanName}`;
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
      });
    } catch (err) {
      console.error("[R2] presign-upload error:", err);
      return res.status(500).json({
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
      const isOwnTemp = key.startsWith(`temp_converter/${decoded.uid}/`);
      const isAdmin = isDecodedTokenAdmin(decoded);

      if (!isAdmin && !isOwnTemp) {
        const targetCompanyId = String(companyId || (await resolveCompanyIdForUser(decoded)) || "").trim();
        if (!targetCompanyId) {
          return res.status(403).json({
            success: false,
            error: "Forbidden: Only admins or authorized studio owners can delete persistent R2 objects.",
          });
        }
        const authorized = await isUserAuthorizedForCompany(decoded, targetCompanyId);
        if (!authorized) {
          return res.status(403).json({
            success: false,
            error: "Forbidden: You are not authorized to delete objects for this company.",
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
      return res.status(500).json({
        success: false,
        error: err.message || "Failed to delete object from Cloudflare R2.",
      });
    }
  });

  return router;
}

module.exports = { createR2Router };
