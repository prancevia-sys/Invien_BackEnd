const fs = require("fs");
const path = require("path");
const { initializeApp, getApp, getApps, cert, applicationDefault } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");

let initAttempted = false;
let initError = null;
let initializedApp = null;

function parseServiceAccountFromEnv() {
  const rawJson = (process.env.FIREBASE_SERVICE_ACCOUNT_JSON || "").trim();
  if (rawJson) {
    if (rawJson.startsWith("{")) {
      return JSON.parse(rawJson);
    }
    // Support file path in FIREBASE_SERVICE_ACCOUNT_JSON or base64 JSON
    const resolvedPath = path.resolve(rawJson);
    if (fs.existsSync(resolvedPath)) {
      return JSON.parse(fs.readFileSync(resolvedPath, "utf8"));
    }
    const decoded = Buffer.from(rawJson, "base64").toString("utf8");
    if (decoded.trim().startsWith("{")) {
      return JSON.parse(decoded);
    }
    throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON is neither valid JSON, base64 JSON, nor an existing file path.");
  }

  const explicitPath = (process.env.FIREBASE_SERVICE_ACCOUNT_PATH || "").trim();
  if (explicitPath) {
    const resolved = path.resolve(explicitPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`FIREBASE_SERVICE_ACCOUNT_PATH file not found: ${resolved}`);
    }
    return JSON.parse(fs.readFileSync(resolved, "utf8"));
  }

  const defaultLocalPath = path.resolve(__dirname, "..", "serviceAccountKey.json");
  if (fs.existsSync(defaultLocalPath)) {
    return JSON.parse(fs.readFileSync(defaultLocalPath, "utf8"));
  }

  return null;
}

function getFirebaseAdminApp() {
  const apps = getApps();
  if (apps && apps.length > 0) {
    initializedApp = getApp();
    return initializedApp;
  }
  if (initAttempted) {
    return initializedApp;
  }
  initAttempted = true;

  try {
    const serviceAccount = parseServiceAccountFromEnv();
    const projectId = (process.env.FIREBASE_PROJECT_ID || serviceAccount?.project_id || "design-engine-c655e").trim();

    if (serviceAccount) {
      initializedApp = initializeApp({
        credential: cert(serviceAccount),
        projectId,
      });
      initError = null;
      return initializedApp;
    }

    if ((process.env.GOOGLE_APPLICATION_CREDENTIALS || "").trim()) {
      initializedApp = initializeApp({
        credential: applicationDefault(),
        projectId,
      });
      initError = null;
      return initializedApp;
    }

    initError =
      "Firebase Admin credentials are not configured. Set FIREBASE_SERVICE_ACCOUNT_JSON, FIREBASE_SERVICE_ACCOUNT_PATH, GOOGLE_APPLICATION_CREDENTIALS, or place serviceAccountKey.json in Invien_BackEnd-main.";
    return null;
  } catch (err) {
    initError = err.message || "Failed to initialize Firebase Admin SDK.";
    console.error("[FirebaseAdmin] Initialization error:", initError);
    return null;
  }
}

function isFirebaseAdminConfigured() {
  return Boolean(getFirebaseAdminApp());
}

function getFirebaseAdminStatus() {
  const app = getFirebaseAdminApp();
  return {
    configured: Boolean(app),
    error: app ? null : initError,
  };
}

function getAdminAuth() {
  const app = getFirebaseAdminApp();
  if (!app) {
    throw new Error(initError || "Firebase Admin Auth is not configured.");
  }
  return getAuth(app);
}

function getAdminFirestore() {
  const app = getFirebaseAdminApp();
  if (!app) {
    throw new Error(initError || "Firebase Admin Firestore is not configured.");
  }
  return getFirestore(app);
}

function getConfiguredAdminEmails() {
  const raw = process.env.ADMIN_EMAILS || process.env.ADMIN_OWNER_EMAIL || "prancevia@gmail.com,pratiknande@prancevia.com";
  return raw
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

function extractBearerToken(req) {
  const authHeader = req.headers.authorization || req.headers.Authorization || "";
  if (typeof authHeader !== "string" || !authHeader.startsWith("Bearer ")) {
    return null;
  }
  const token = authHeader.slice(7).trim();
  return token || null;
}

function isDecodedTokenAdmin(decoded) {
  if (!decoded) return false;
  if (decoded.admin === true || decoded.superadmin === true) return true;
  const role = String(decoded.role || "").toLowerCase();
  if (role === "admin" || role === "superadmin" || role === "owner") return true;

  const email = String(decoded.email || "").trim().toLowerCase();
  if (email && getConfiguredAdminEmails().includes(email)) {
    return true;
  }
  return false;
}

async function verifyRequestUser(req) {
  if (!isFirebaseAdminConfigured()) {
    const err = new Error(initError || "Firebase Admin SDK is not configured on the server.");
    err.statusCode = 503;
    throw err;
  }

  const token = extractBearerToken(req);
  if (!token) {
    const err = new Error("Missing Bearer authentication token.");
    err.statusCode = 401;
    throw err;
  }

  try {
    const decoded = await getAdminAuth().verifyIdToken(token);
    return decoded;
  } catch (verifyErr) {
    const err = new Error("Invalid or expired Firebase authentication token.");
    err.statusCode = 401;
    err.cause = verifyErr;
    throw err;
  }
}

async function requireFirebaseUser(req, res, next) {
  try {
    req.firebaseUser = await verifyRequestUser(req);
    next();
  } catch (err) {
    return res.status(err.statusCode || 401).json({
      success: false,
      error: err.message || "Authentication required.",
    });
  }
}

async function requireAdmin(req, res, next) {
  try {
    const decoded = await verifyRequestUser(req);
    if (!isDecodedTokenAdmin(decoded)) {
      return res.status(403).json({
        success: false,
        error: "Forbidden: This account does not have Invien Main Admin privileges.",
      });
    }
    req.firebaseUser = decoded;
    req.isAdmin = true;
    next();
  } catch (err) {
    return res.status(err.statusCode || 401).json({
      success: false,
      error: err.message || "Admin authentication required.",
    });
  }
}

async function resolveCompanyIdForUser(decodedUser) {
  if (!decodedUser) return "";
  const db = getAdminFirestore();
  const uid = decodedUser.uid;
  const email = String(decodedUser.email || "").trim().toLowerCase();

  // 1. Authoritative check on companies collection by ownerUid or contactEmail/email
  if (uid) {
    const byOwnerUid = await db.collection("companies").where("ownerUid", "==", uid).limit(1).get();
    if (!byOwnerUid.empty) return byOwnerUid.docs[0].id;
  }

  if (email) {
    const byContactEmail = await db.collection("companies").where("contactEmail", "==", email).limit(1).get();
    if (!byContactEmail.empty) return byContactEmail.docs[0].id;

    const byEmail = await db.collection("companies").where("email", "==", email).limit(1).get();
    if (!byEmail.empty) return byEmail.docs[0].id;

    // 2. Authoritative check on collaborators/{email}
    const collabSnap = await db.collection("collaborators").doc(email).get();
    if (collabSnap.exists) {
      const collab = collabSnap.data() || {};
      const collabCompany = String(collab.companyId || collab.companyName || "").trim();
      if (collabCompany) return collabCompany;
    }
  }

  // 3. Fallback: check users/{uid} ONLY if verified against actual company ownership or collaborator doc
  const userSnap = await db.collection("users").doc(uid).get();
  if (userSnap.exists) {
    const user = userSnap.data() || {};
    const candidateCompany = String(user.companyId || user.companyName || "").trim();
    if (candidateCompany && (await isUserAuthorizedForCompany(decodedUser, candidateCompany))) {
      return candidateCompany;
    }
  }

  return "";
}

async function isUserAuthorizedForCompany(decodedUser, companyId) {
  if (!decodedUser || !companyId) return false;
  if (isDecodedTokenAdmin(decodedUser)) return true;

  const db = getAdminFirestore();
  const cleanCompanyId = String(companyId).trim();
  const uid = decodedUser.uid;
  const email = String(decodedUser.email || "").trim().toLowerCase();

  const reads = [db.collection("companies").doc(cleanCompanyId).get()];
  if (email) {
    reads.push(db.collection("collaborators").doc(email).get());
  }

  const [compSnap, collabSnap] = await Promise.all(reads);

  if (compSnap.exists) {
    const comp = compSnap.data() || {};
    const compEmails = [comp.adminEmail, comp.contactEmail, comp.email]
      .filter((v) => typeof v === "string" && v.trim())
      .map((v) => v.trim().toLowerCase());
    if (
      comp.ownerUid === uid ||
      comp.uid === uid ||
      comp.createdByUid === uid ||
      (email && compEmails.includes(email))
    ) {
      return true;
    }
  }

  if (collabSnap && collabSnap.exists) {
    const collab = collabSnap.data() || {};
    const collabCompany = String(collab.companyId || collab.companyName || "").trim();
    if (collabCompany && collabCompany === cleanCompanyId) {
      return true;
    }
  }

  return false;
}

module.exports = {
  FieldValue,
  getFirebaseAdminApp,
  isFirebaseAdminConfigured,
  getFirebaseAdminStatus,
  getAdminAuth,
  getAdminFirestore,
  isDecodedTokenAdmin,
  verifyRequestUser,
  requireFirebaseUser,
  requireAdmin,
  resolveCompanyIdForUser,
  isUserAuthorizedForCompany,
};
