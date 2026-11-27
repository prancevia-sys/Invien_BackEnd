const express = require("express");
const {
  requireAdmin,
  getAdminAuth,
  getFirebaseAdminStatus,
} = require("./firebaseAdmin");

function createAdminRouter() {
  const router = express.Router();

  // Status check (does not leak credentials)
  router.get("/status", (req, res) => {
    const fbStatus = getFirebaseAdminStatus();
    res.json({
      success: true,
      firebaseAdminConfigured: fbStatus.configured,
      message: fbStatus.configured
        ? "Firebase Admin verification active."
        : fbStatus.error,
    });
  });

  // Verifies bearer ID token belongs to an authorized Main Admin / Owner
  router.get("/me", requireAdmin, (req, res) => {
    const user = req.firebaseUser || {};
    res.json({
      success: true,
      authenticated: true,
      admin: {
        uid: user.uid,
        email: user.email || "",
        name: user.name || "Company Owner",
        role: user.role || (user.admin ? "superadmin" : "owner"),
        hasCustomClaim: Boolean(user.admin === true),
      },
    });
  });

  // Grants or revokes { admin: true, role: "superadmin" } Firebase Custom Claim
  router.post("/set-claim", requireAdmin, async (req, res) => {
    try {
      const { email, uid, grant = true } = req.body || {};
      const auth = getAdminAuth();
      let targetRecord = null;

      if (uid) {
        targetRecord = await auth.getUser(String(uid).trim());
      } else if (email) {
        targetRecord = await auth.getUserByEmail(String(email).trim());
      } else {
        return res.status(400).json({
          success: false,
          error: "Provide either email or uid to update admin claim.",
        });
      }

      const existingClaims = targetRecord.customClaims || {};
      const nextClaims = {
        ...existingClaims,
        admin: Boolean(grant),
        role: grant ? "superadmin" : "user",
      };

      await auth.setCustomUserClaims(targetRecord.uid, nextClaims);

      return res.json({
        success: true,
        uid: targetRecord.uid,
        email: targetRecord.email,
        claims: nextClaims,
      });
    } catch (err) {
      console.error("[AdminRoutes] set-claim error:", err);
      return res.status(500).json({
        success: false,
        error: err.message || "Failed to update Firebase custom claim.",
      });
    }
  });

  return router;
}

module.exports = { createAdminRouter };
