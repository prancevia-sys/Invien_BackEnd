require("dotenv").config();
const express = require("express");
const cors = require("cors");
const path = require("path");
const fs = require("fs");
const {
  createRazorpayRouter,
  createRazorpayWebhookHandler,
} = require("./services/razorpayRoutes");
const { createR2Router } = require("./services/r2Routes");
const { createAdminRouter } = require("./services/adminRoutes");
const { createMcpRouter } = require("./services/mcpRoutes");
const { createAuthRouter } = require("./services/authRoutes");

const app = express();

const HOMEPAGE_LINK_HEADER = [
  '<https://invien.prancevia.com/llms.txt>; rel="alternate"; type="text/plain"',
  '<https://invien.prancevia.com/index.md>; rel="alternate"; type="text/markdown"',
  '<https://invien.prancevia.com/sitemap.xml>; rel="sitemap"; type="application/xml"',
  '<https://invien.prancevia.com/.well-known/mcp/server-card.json>; rel="mcp-server-card"; type="application/json"',
].join(", ");

const KNOWN_SPA_ROUTE =
  /^\/($|about|service|project|education|contact|terms|terms-and-conditions|privacy|privacy-policy|refund|refund-policy|cancellation|cancellation-policy|login|register|reset-password|auth\/action|autopay|dashboard(\/.*)?|main-admin(\/.*)?)\/?$/i;

const POLICY_SSR_PAGES = {
  terms: {
    title: "Terms & Conditions — Invien by Prancevia Private Limited",
    heading: "Terms & Conditions",
    body: `<main style="max-width:760px;margin:48px auto;padding:24px;font-family:sans-serif;line-height:1.6;color:#27272a">
      <h1>Terms &amp; Conditions</h1>
      <p><strong>Effective Date:</strong> January 1, 2026 &bull; <strong>Operator:</strong> Prancevia Private Limited (CIN: U62011MH2025PTC461331 &bull; GSTIN: 27AAQCP3864J1ZQ)</p>
      <h2>1. Acceptance of Terms &amp; Eligibility</h2>
      <p>These Terms &amp; Conditions govern access to prancevia.com, invien.prancevia.com, and all software, cloud 3D visualization, BIM, and spatial workspace services provided by Prancevia Private Limited. By registering, accessing our platform, or making a payment, you confirm that you are at least 18 years old or an authorized representative of an organization and agree to these Terms.</p>
      <h2>2. Account Verification &amp; Prohibited Uses</h2>
      <p>Accounts undergo verification before workspace activation. Users must not reverse-engineer, disrupt, or exploit servers or payment systems, upload unlawful or malicious content, or attempt unauthorized access to another tenant workspace.</p>
      <h2>3. Intellectual Property</h2>
      <p>Prancevia Private Limited claims zero ownership over customer 3D models, CAD drawings, or BIM assemblies. Platform source code, interfaces, and trademarks belong exclusively to Prancevia Private Limited.</p>
      <h2>4. Pricing, Subscriptions &amp; Payment Terms</h2>
      <p>Starter (Rs. 499/mo India; $8/mo International) and Standard (Rs. 799/mo India; $14/mo International) plans and applicable activation fees (Rs. 10/Rs. 20 + 18% GST in India; $2 Company / $1 Individual USD internationally with 0% export tax) are processed securely via authorized payment gateways including Razorpay.</p>
      <h2>5. Refunds &amp; Cancellations</h2>
      <p>Subscriptions may be cancelled anytime prior to renewal. Approved refunds for duplicate charges or eligible claims are processed within 5 to 7 business days per our Refund Policy and Cancellation Policy.</p>
      <h2>6. Limitation of Liability &amp; Indemnification</h2>
      <p>Services are provided on an as-is basis. To the maximum extent permitted by law, Prancevia Private Limited shall not be liable for indirect or consequential damages, and aggregate liability shall not exceed fees paid in the preceding 3 months.</p>
      <h2>7. Governing Law &amp; Jurisdiction</h2>
      <p>These Terms are governed by the laws of India with exclusive jurisdiction of courts in Nagpur, Maharashtra, India.</p>
      <h2>8. Contact Details</h2>
      <p>Prancevia Private Limited &bull; Registered Office: Wainganga Incubation Foundation, Near Gumgaon Railway Station, Dongargaon, Wardha Road, Nagpur, Maharashtra 441108, India &bull; 2nd Office: Rashtrasant Tukadoji Maharaj Nagpur University (RTMNU), INCUBEIN Foundation, University Campus, Amravati Road, Nagpur, Maharashtra, India &bull; Email: invien.office@gmail.com &bull; Phone: +91 9529248894.</p>
      <p><a href="/privacy-policy">Privacy Policy</a> | <a href="/refund-policy">Refund Policy</a> | <a href="/cancellation-policy">Cancellation Policy</a></p>
    </main>`,
  },
  privacy: {
    title: "Privacy Policy — Invien by Prancevia Private Limited",
    heading: "Privacy Policy",
    body: `<main style="max-width:760px;margin:48px auto;padding:24px;font-family:sans-serif;line-height:1.6;color:#27272a">
      <h1>Privacy Policy</h1>
      <p><strong>Effective Date:</strong> January 1, 2026 &bull; <strong>Prancevia Private Limited</strong> (CIN: U62011MH2025PTC461331 &bull; GSTIN: 27AAQCP3864J1ZQ)</p>
      <p>Prancevia Private Limited collects registration details, authentication tokens, and payment transaction references via PCI-DSS compliant Razorpay to deliver SaaS workspaces and tax invoices. Card numbers and CVVs are never stored on our servers. We use essential cookies/session storage, do not sell personal data, protect files via TLS and tenant-isolated Cloudflare R2 storage, and honor user data access/deletion rights.</p>
      <p>Grievance Contact: invien.office@gmail.com &bull; +91 9529248894 &bull; Wainganga Incubation Foundation, Wardha Road, Nagpur, Maharashtra 441108, India &bull; 2nd Office: RTMNU INCUBEIN Foundation, Amravati Road, Nagpur, Maharashtra, India.</p>
      <p><a href="/terms-and-conditions">Terms &amp; Conditions</a> | <a href="/refund-policy">Refund Policy</a> | <a href="/cancellation-policy">Cancellation Policy</a></p>
    </main>`,
  },
  refund: {
    title: "Refund Policy — Invien by Prancevia Private Limited",
    heading: "Refund Policy",
    body: `<main style="max-width:760px;margin:48px auto;padding:24px;font-family:sans-serif;line-height:1.6;color:#27272a">
      <h1>Refund Policy</h1>
      <p><strong>Prancevia Private Limited</strong> (CIN: U62011MH2025PTC461331 &bull; GSTIN: 27AAQCP3864J1ZQ)</p>
      <p>Approved refunds for duplicate charges, failed provisioning, or eligible first-time claims within 7 days are initiated to the original payment method via Razorpay within 5 to 7 business days. Contact invien.office@gmail.com or +91 9529248894.</p>
      <p><a href="/terms-and-conditions">Terms &amp; Conditions</a> | <a href="/privacy-policy">Privacy Policy</a> | <a href="/cancellation-policy">Cancellation Policy</a></p>
    </main>`,
  },
  cancellation: {
    title: "Cancellation Policy — Invien by Prancevia Private Limited",
    heading: "Cancellation Policy",
    body: `<main style="max-width:760px;margin:48px auto;padding:24px;font-family:sans-serif;line-height:1.6;color:#27272a">
      <h1>Cancellation Policy</h1>
      <p><strong>Prancevia Private Limited</strong> (CIN: U62011MH2025PTC461331 &bull; GSTIN: 27AAQCP3864J1ZQ)</p>
      <p>Subscriptions have zero lock-in contracts and may be cancelled anytime prior to the next billing date from the workspace dashboard or by emailing invien.office@gmail.com (+91 9529248894). Access continues through the current paid cycle with no further renewal charges.</p>
      <p><a href="/terms-and-conditions">Terms &amp; Conditions</a> | <a href="/privacy-policy">Privacy Policy</a> | <a href="/refund-policy">Refund Policy</a></p>
    </main>`,
  },
};

function injectPolicyHtml(indexHtml, reqPath) {
  const clean = String(reqPath || "").replace(/\/+$/, "").toLowerCase();
  let key = "";
  if (clean === "/terms" || clean === "/terms-and-conditions") key = "terms";
  else if (clean === "/privacy" || clean === "/privacy-policy") key = "privacy";
  else if (clean === "/refund" || clean === "/refund-policy") key = "refund";
  else if (clean === "/cancellation" || clean === "/cancellation-policy") key = "cancellation";
  if (!key || !POLICY_SSR_PAGES[key]) return null;
  const page = POLICY_SSR_PAGES[key];
  return indexHtml
    .replace(/<title>[\s\S]*?<\/title>/i, `<title>${page.title}</title>`)
    .replace('<div id="root"></div>', `<div id="root">${page.body}</div>`);
}

function resolveStaticFile(relativePath, dirs) {
  for (const dir of dirs) {
    const candidate = path.join(dir, relativePath);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

// ------------------ CORS ------------------
const allowedOrigins = [
  "http://localhost:5173",
  "http://localhost:4173",
  "https://invien.prancevia.com",
  "https://prancevia.com",
];

if (process.env.CLIENT_URL) {
  allowedOrigins.push(process.env.CLIENT_URL);
}

app.use(
  cors({
    origin(origin, callback) {
      // Allow same-origin / server-to-server / native mobile requests with no Origin header
      if (!origin || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error(`Origin ${origin} not allowed by CORS`));
    },
    credentials: true,
  }),
);

// Razorpay webhook requires raw body for exact HMAC SHA-256 verification
app.post(
  "/api/razorpay/webhook",
  express.raw({ type: "application/json" }),
  createRazorpayWebhookHandler(),
);

// ------------------ Middleware ------------------
app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: true }));

// ------------------ Agent Discovery & Static Frontend Files ------------------
const distDir = path.resolve(__dirname, "dist");
const publicHtmlDir = path.resolve(__dirname, "..", "public_html");
const staticDirs = [distDir, publicHtmlDir, __dirname].filter((dir) =>
  fs.existsSync(dir),
);

function setHomepageHeaders(res) {
  res.setHeader("Link", HOMEPAGE_LINK_HEADER);
  res.vary("Accept");
}

function prefersMarkdown(req) {
  const accept = String(req.headers.accept || "").toLowerCase();
  return accept.includes("text/markdown");
}

// Serve agent discovery & Markdown content negotiation cleanly before static middleware
app.get(["/", "/index.html"], (req, res, next) => {
  setHomepageHeaders(res);

  if (prefersMarkdown(req)) {
    const mdPath = resolveStaticFile("index.md", staticDirs);
    if (mdPath) {
      res.setHeader("Content-Type", "text/markdown; charset=utf-8");
      return res.status(200).sendFile(mdPath);
    }
  }

  const indexPath = resolveStaticFile("index.html", staticDirs);
  if (indexPath) {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    return res.status(200).sendFile(indexPath);
  }
  return next();
});

for (const dir of staticDirs) {
  app.use(
    express.static(dir, {
      index: false,
      dotfiles: "allow",
      setHeaders(res, filePath) {
        if (filePath.endsWith("llms.txt") || filePath.endsWith("robots.txt")) {
          res.setHeader("Content-Type", "text/plain; charset=utf-8");
        } else if (filePath.endsWith("index.md")) {
          res.setHeader("Content-Type", "text/markdown; charset=utf-8");
          res.setHeader("Link", HOMEPAGE_LINK_HEADER);
          res.vary("Accept");
        } else if (filePath.endsWith("server-card.json")) {
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.setHeader("Access-Control-Allow-Origin", "*");
        }
      },
    }),
  );
}

// ------------------ API Routes ------------------
app.get("/api/health", (req, res) => {
  res
    .status(200)
    .json({ success: true, message: "API running successfully..." });
});

app.use("/api/razorpay", createRazorpayRouter());
app.use("/api/r2", createR2Router());
app.use("/api/admin", createAdminRouter());
app.use("/api/auth", createAuthRouter());
app.use(["/api/mcp", "/mcp"], createMcpRouter());

// ------------------ SPA Fallback & Real 404 Routing ------------------
// Only serve React index.html for known client-side routes; return HTTP 404 for unknown URLs.
app.use((req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return next();
  }
  if (req.path.startsWith("/api/")) {
    return next();
  }

  if (KNOWN_SPA_ROUTE.test(req.path)) {
    const indexPath = resolveStaticFile("index.html", staticDirs);
    if (indexPath) {
      const policyCheck = req.path.toLowerCase().replace(/\/+$/, "");
      if (
        policyCheck === "/terms" ||
        policyCheck === "/terms-and-conditions" ||
        policyCheck === "/privacy" ||
        policyCheck === "/privacy-policy" ||
        policyCheck === "/refund" ||
        policyCheck === "/refund-policy" ||
        policyCheck === "/cancellation" ||
        policyCheck === "/cancellation-policy"
      ) {
        try {
          const rawHtml = fs.readFileSync(indexPath, "utf8");
          const ssrHtml = injectPolicyHtml(rawHtml, req.path);
          if (ssrHtml) {
            res.setHeader("Content-Type", "text/html; charset=utf-8");
            return res.status(200).send(ssrHtml);
          }
        } catch (ssrErr) {
          console.warn("Policy SSR injection fallback error:", ssrErr.message);
        }
      }
      return res.status(200).sendFile(indexPath);
    }
  }

  const notFoundPath = resolveStaticFile("404.html", staticDirs);
  if (notFoundPath) {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    return res.status(404).sendFile(notFoundPath);
  }

  return res.status(404).send("404 Not Found");
});

// ------------------ Server ------------------
const PORT = process.env.PORT || 5000;

app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
