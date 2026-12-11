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

const app = express();

const HOMEPAGE_LINK_HEADER = [
  '<https://invien.prancevia.com/llms.txt>; rel="alternate"; type="text/plain"',
  '<https://invien.prancevia.com/index.md>; rel="alternate"; type="text/markdown"',
  '<https://invien.prancevia.com/sitemap.xml>; rel="sitemap"; type="application/xml"',
  '<https://invien.prancevia.com/.well-known/mcp/server-card.json>; rel="mcp-server-card"; type="application/json"',
].join(", ");

const KNOWN_SPA_ROUTE =
  /^\/($|about|service|project|education|contact|terms|terms-and-conditions|privacy|privacy-policy|refund|refund-policy|cancellation|cancellation-policy|login|register|autopay|dashboard(\/.*)?|main-admin(\/.*)?)\/?$/i;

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
