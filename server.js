require("dotenv").config();
const express = require("express");
const cors = require("cors");
const path = require("path");
const fs = require("fs");

const app = express();

// ------------------ CORS ------------------
const allowedOrigins = [
  "http://localhost:5173",
  "https://invien.prancevia.com",
  "https://prancevia.com",
];

if (process.env.CLIENT_URL) {
  allowedOrigins.push(process.env.CLIENT_URL);
}

app.use(
  cors({
    origin: allowedOrigins,
    credentials: true,
  }),
);

if (process.env.NODE_ENV === "production") {
  app.use(cors());
}

// ------------------ Middleware ------------------
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ------------------ Static Frontend Files ------------------
// Serve static assets from 'dist' or root if present
app.use(express.static(path.join(__dirname, "dist")));
app.use(express.static(__dirname));

// ------------------ API Routes ------------------
app.get("/api/health", (req, res) => {
  res
    .status(200)
    .json({ success: true, message: "API running successfully..." });
});

// ------------------ SPA Fallback Routing ------------------
// Handles React Router deep links (e.g., /main-admin, /about, /service)
app.get("*", (req, res, next) => {
  if (req.path.startsWith("/api/")) {
    return next();
  }

  const distIndex = path.join(__dirname, "dist", "index.html");
  const rootIndex = path.join(__dirname, "index.html");

  if (fs.existsSync(distIndex)) {
    return res.sendFile(distIndex);
  }
  if (fs.existsSync(rootIndex)) {
    return res.sendFile(rootIndex);
  }

  next();
});

// ------------------ Server ------------------
const PORT = process.env.PORT || 5000;

app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
