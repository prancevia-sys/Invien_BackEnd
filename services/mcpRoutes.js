const express = require("express");

const PLATFORM_INFO = {
  brand: "Invien",
  company: "Prancevia Private Limited",
  cin: "U62011MH2025PTC461331",
  gstin: "27AAQCP3864J1ZQ",
  website: "https://invien.prancevia.com",
  corporateWebsite: "https://prancevia.com",
  headquarters:
    "Wainganga Incubation Foundation, Near Gumgaon Railway Station, Dongargaon, Wardha Road, Nagpur, Maharashtra 441108, India",
  secondOffice:
    "Rashtrasant Tukadoji Maharaj Nagpur University (RTMNU), INCUBEIN Foundation, University Campus, Amravati Road, Nagpur, Maharashtra, India",
  capabilities: [
    "Real-time interactive 3D architectural walkthroughs",
    "2D CAD drawings synchronized with 3D spatial environments",
    "AR spatial visualization mode",
    "Tenant-isolated Cloudflare R2 asset vault with 256-bit SSL",
    "Desktop Unity Studio integrated with web subscription & GST billing",
  ],
  links: {
    home: "https://invien.prancevia.com/",
    about: "https://invien.prancevia.com/about",
    service: "https://invien.prancevia.com/service",
    project: "https://invien.prancevia.com/project",
    education: "https://invien.prancevia.com/education",
    contact: "https://invien.prancevia.com/contact",
    terms: "https://invien.prancevia.com/terms",
    privacy: "https://invien.prancevia.com/privacy",
    llmsTxt: "https://invien.prancevia.com/llms.txt",
    markdown: "https://invien.prancevia.com/index.md",
    sitemap: "https://invien.prancevia.com/sitemap.xml",
  },
};

const SUBSCRIPTION_PLANS = [
  {
    id: "starter",
    name: "Starter Plan",
    monthlyInr: 499,
    annualInr: 4999,
    monthlyUsd: 8,
    storageGb: 3,
    seats: 1,
    activationFeeInr: 10,
    gstRatePercent: 18,
    features: [
      "3 GB Project Cloud Asset Storage",
      "Dedicated multi-scene 3D cloud streaming",
      "1 Solo Architect Seat included",
      "Standard Email & WhatsApp support",
    ],
  },
  {
    id: "standard",
    name: "Standard Plan",
    monthlyInr: 799,
    annualInr: 7999,
    monthlyUsd: 14,
    storageGb: 6,
    seats: 3,
    activationFeeInr: 20,
    gstRatePercent: 18,
    features: [
      "6 GB Project Cloud Vault (2x capacity)",
      "Dedicated high-bandwidth cloud streaming",
      "Multi-user collaborative walkthroughs (3 seats)",
      "Priority 3D streaming & AR Technology suite",
    ],
  },
];

function calculateCheckout({
  planId = "starter",
  billingCycle = "monthly",
  availableCredits = 0,
  hasUsedActivationFee = false,
}) {
  const normalizedPlan =
    SUBSCRIPTION_PLANS.find((p) => p.id === String(planId).toLowerCase()) ||
    SUBSCRIPTION_PLANS[0];
  const isAnnual = String(billingCycle).toLowerCase() === "annual";
  const basePriceInr = isAnnual
    ? normalizedPlan.annualInr
    : normalizedPlan.monthlyInr;
  const credits = Math.max(0, Number(availableCredits) || 0);
  const canUseFirstTimeActivation =
    !isAnnual && !hasUsedActivationFee && credits >= basePriceInr;

  const creditsApplied = canUseFirstTimeActivation
    ? basePriceInr
    : !isAnnual && credits > 0
    ? Math.min(credits, basePriceInr)
    : 0;
  const taxableSubtotalInr = canUseFirstTimeActivation
    ? normalizedPlan.activationFeeInr
    : Number(Math.max(0, basePriceInr - creditsApplied).toFixed(2));
  const gstAmountInr = Number((taxableSubtotalInr * 0.18).toFixed(2));
  const totalPayableInr = Number((taxableSubtotalInr + gstAmountInr).toFixed(2));

  return {
    planId: normalizedPlan.id,
    planName: normalizedPlan.name,
    billingCycle: isAnnual ? "annual" : "monthly",
    currency: "INR",
    basePriceInr,
    creditsApplied,
    remainingCreditsAfterPurchase: credits - creditsApplied,
    activationFeeInr: canUseFirstTimeActivation ? normalizedPlan.activationFeeInr : 0,
    taxableSubtotalInr,
    gstRatePercent: 18,
    gstAmountInr,
    totalPayableInr,
    pricingMode: canCoverWithCredits
      ? "credits_wallet_plus_activation_fee"
      : "standard_subscription_plus_gst",
  };
}

const MCP_TOOLS = [
  {
    name: "get_invien_platform_info",
    description:
      "Retrieve Invien platform capabilities, Prancevia Private Limited registration (CIN/GSTIN), and public page URLs.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "list_subscription_plans",
    description:
      "List Invien Starter and Standard subscription plans, cloud storage quotas, seat counts, and Welcome Credits rules.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "calculate_plan_checkout",
    description:
      "Calculate exact checkout subtotal, Invien Credits Wallet coverage, Plan Activation Fee, and 18% GST payable in INR.",
    inputSchema: {
      type: "object",
      properties: {
        planId: {
          type: "string",
          enum: ["starter", "standard"],
          description: "Target subscription plan identifier.",
        },
        billingCycle: {
          type: "string",
          enum: ["monthly", "annual"],
          description: "Billing interval (monthly or annual).",
        },
        availableCredits: {
          type: "number",
          description:
            "Available Invien Welcome Credits balance (1,600 for verified companies, 1,000 for verified individuals).",
        },
      },
      required: ["planId"],
    },
  },
  {
    name: "get_contact_and_legal_links",
    description:
      "Get verified contact channels (email, phone, Nagpur HQ) and legal documentation links.",
    inputSchema: { type: "object", properties: {} },
  },
];

function runMcpTool(name, args = {}) {
  switch (name) {
    case "get_invien_platform_info":
      return PLATFORM_INFO;
    case "list_subscription_plans":
      return {
        creditConversion: "1 Credit = Rs. 1 (valid 65 days for verified users)",
        welcomeBonus: { companyCredits: 1600, individualCredits: 1000 },
        plans: SUBSCRIPTION_PLANS,
      };
    case "calculate_plan_checkout":
      return calculateCheckout(args);
    case "get_contact_and_legal_links":
      return {
        email: "mailto:invien.office@gmail.com",
        phone: "tel:+919529248894",
        address: PLATFORM_INFO.headquarters,
        secondOffice: PLATFORM_INFO.secondOffice,
        linkedin: "https://www.linkedin.com/company/prancevia/",
        corporateSite: PLATFORM_INFO.corporateWebsite,
        terms: PLATFORM_INFO.links.terms,
        privacy: PLATFORM_INFO.links.privacy,
        contact: PLATFORM_INFO.links.contact,
      };
    default:
      return null;
  }
}

function createMcpRouter() {
  const router = express.Router();

  router.get("/", (req, res) => {
    res.status(200).json({
      protocolVersion: "2025-11-25",
      serverInfo: {
        name: "com.prancevia.invien/spatial-workspace",
        version: "1.0.0",
      },
      capabilities: {
        tools: { listChanged: false },
        resources: { subscribe: false, listChanged: false },
        prompts: { listChanged: false },
      },
      serverCard: "https://invien.prancevia.com/.well-known/mcp/server-card.json",
    });
  });

  router.post("/", (req, res) => {
    const body = req.body || {};
    const { id = null, method, params = {} } = body;

    if (body.jsonrpc !== "2.0" || !method) {
      return res.status(400).json({
        jsonrpc: "2.0",
        id,
        error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" },
      });
    }

    if (method === "initialize") {
      return res.json({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2025-11-25",
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
          },
          serverInfo: {
            name: "com.prancevia.invien/spatial-workspace",
            version: "1.0.0",
          },
        },
      });
    }

    if (method === "tools/list") {
      return res.json({
        jsonrpc: "2.0",
        id,
        result: { tools: MCP_TOOLS },
      });
    }

    if (method === "tools/call") {
      const output = runMcpTool(params.name, params.arguments || {});
      if (!output) {
        return res.status(404).json({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Unknown tool: ${params.name}` },
        });
      }
      return res.json({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
          structuredContent: output,
        },
      });
    }

    if (method === "resources/list") {
      return res.json({
        jsonrpc: "2.0",
        id,
        result: {
          resources: [
            {
              uri: "https://invien.prancevia.com/llms.txt",
              name: "Invien llms.txt",
              mimeType: "text/plain",
            },
            {
              uri: "https://invien.prancevia.com/index.md",
              name: "Invien Homepage Markdown",
              mimeType: "text/markdown",
            },
          ],
        },
      });
    }

    return res.status(404).json({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  });

  return router;
}

module.exports = { createMcpRouter };
