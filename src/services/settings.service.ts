import { prisma } from "../config/database.js";
import { config, DEFAULT_GEMINI_MODEL } from "../config/index.js";
import { BUILT_IN_PLAN_LIMITS } from "./planDefaults.js";
import { defaultSearchConsoleProperty } from "./searchConsoleProperty.js";

// Admin-editable settings (Admin -> Settings) are read on hot paths such as every AI
// request, so they are cached in process memory for a minute. Updates through the
// admin API call invalidateSettings(), so the admin's own process sees them at once.
//
// Credentials and integration settings live here instead of .env: a value saved in
// Admin -> Settings wins, and the environment variable of the same name is only a
// fallback (so existing deployments keep working until the admin fills the form).
// Bootstrap values the server needs before it can reach the database (DB_*, JWT_*,
// PORT, SITE_URL, CORS, cookies, Redis) stay in the environment.

export type SettingType = "text" | "secret" | "number" | "boolean" | "textarea" | "url";

/** What a default may depend on: the API's public origin, known from the request being served. */
export interface DefaultContext {
  apiOrigin?: string;
}

export interface SettingDefinition {
  key: string;
  group: string;
  label: string;
  type: SettingType;
  help?: string;
  /** Older key names whose saved values are still honoured. */
  aliases?: string[];
  /** Read from the environment when nothing is saved (defaults to true). */
  envFallback?: boolean;
  /**
   * Used when nothing is saved and no environment variable is set. A string is a fixed
   * default that getSetting() returns; a function is a derived default (plan values,
   * URLs built from the site's address) that its consumer resolves with resolveDefault().
   */
  default?: string | ((context: DefaultContext) => string | Promise<string>);
  /** Example shown in an empty input when there is no sensible default (account-specific values). */
  placeholder?: string;
}

// Same address as SUPPORT_EMAIL in the client's src/lib/site.ts. Not an @aicvbuilderbd.online one: the
// domain has no MX records (checked 2026-12-24), so contact-form emails to it would not arrive.
const SUPPORT_ADDRESS = "mdikram295@gmail.com";

const DEFAULT_EMAIL_FROM = "AI CV Builder BD <noreply@aicvbuilderbd.online>";

/** A plan's limit as set in Admin -> Plans, else the built-in value. */
const planLimit = (slug: "free" | "premium", field: "maxResumes" | "maxAiRequests") => async () => {
  try {
    const plan = await prisma.subscriptionPlan.findUnique({ where: { slug }, select: { maxResumes: true, maxAiRequests: true } });
    if (plan) return String(plan[field]);
  } catch (error) {
    console.warn(`Could not read the ${slug} plan: ${(error as Error).message}`);
  }
  return String(BUILT_IN_PLAN_LIMITS[slug][field]);
};

const billingPage = (result: string) => () => `${config.clientUrl}/dashboard/billing?payment=${result}`;

/** Every admin account's email, the default recipients of admin notifications. */
const adminEmails = async () => {
  try {
    const admins = await prisma.user.findMany({ where: { role: "admin" }, select: { email: true }, orderBy: { createdAt: "asc" } });
    return admins.map((admin) => admin.email).join(", ");
  } catch (error) {
    console.warn(`Could not read the admin accounts: ${(error as Error).message}`);
    return "";
  }
};

export const SETTING_GROUPS = [
  { id: "site", title: "Site", description: "Branding and contact details" },
  { id: "limits", title: "User limits", description: "Override the plan limits (Admin -> Plans). Leave empty to use the plan value; -1 means unlimited. Daily AI quotas reset at midnight Bangladesh time." },
  { id: "ai", title: "Gemini AI", description: "Keys from https://aistudio.google.com/apikey. Requests rotate between keys and skip rate-limited ones." },
  { id: "google", title: "Google Sign-In", description: "Web client ID from Google Cloud Console. Leave empty to hide the Google button." },
  {
    id: "searchConsole",
    title: "Google Search Console",
    description:
      "Shows the Google searches that bring visitors in Admin -> SEO & keywords. Create a service account in Google Cloud, add its email as a user of your Search Console property, and paste its JSON key here.",
  },
  { id: "email", title: "Email", description: "Used for verification, password-reset and admin notification emails. Sent through Gmail (or another SMTP server) or through Resend." },
  { id: "notifications", title: "Admin notifications", description: "Emails to admins when someone signs up, asks to buy Premium or creates a CV. Sent with the Email settings." },
  { id: "storage", title: "Cloudinary", description: "Profile photos, blog covers and uploaded CV files." },
  { id: "payments", title: "SSLCommerz", description: "Card and mobile banking checkout." },
  { id: "pdf", title: "PDF import", description: "Optional pdftxt.dev fallback for hard-to-read PDFs." },
  { id: "features", title: "Features", description: "Enable or disable features" },
] as const;

export const SETTING_DEFINITIONS: SettingDefinition[] = [
  { key: "SITE_NAME", group: "site", label: "Site name", type: "text", envFallback: false, default: config.app.name },
  { key: "SITE_TAGLINE", group: "site", label: "Site tagline", type: "text", envFallback: false, default: "Free AI CV maker for jobs in Bangladesh" },
  { key: "SUPPORT_EMAIL", group: "site", label: "Support email", type: "text", default: SUPPORT_ADDRESS },
  { key: "CONTACT_EMAIL", group: "site", label: "Contact email", type: "text", help: "Contact-form messages are emailed here", default: SUPPORT_ADDRESS },
  { key: "COMPANY_NAME", group: "site", label: "Company name", type: "text", envFallback: false, default: config.app.name },
  { key: "COMPANY_ADDRESS", group: "site", label: "Company address", type: "text", envFallback: false, default: "Dhaka, Bangladesh" },
  { key: "COMPANY_PHONE", group: "site", label: "Company phone", type: "text", envFallback: false, placeholder: "+880 1XXX-XXXXXX" },
  {
    key: "SUPPORT_WHATSAPP",
    group: "site",
    label: "WhatsApp support number",
    type: "text",
    help: "Public: shows a WhatsApp link in the footer and on the pricing, checkout and contact pages. Leave empty to hide it",
    envFallback: false,
    placeholder: "01XXXXXXXXX",
  },
  {
    key: "SUPPORT_HOURS",
    group: "site",
    label: "Support hours",
    type: "text",
    help: "Public: shown beside the WhatsApp button. Only promise hours when someone answers",
    envFallback: false,
    placeholder: "10 am - 8 pm, Saturday to Thursday",
  },
  { key: "DEFAULT_CURRENCY", group: "site", label: "Default currency", type: "text", envFallback: false, default: "BDT" },
  { key: "TAX_RATE", group: "site", label: "Tax rate (%)", type: "number", envFallback: false, default: "0" },

  { key: "MAX_RESUMES_FREE", group: "limits", label: "Max resumes (Free)", type: "number", envFallback: false, default: planLimit("free", "maxResumes") },
  { key: "MAX_AI_REQUESTS_FREE", group: "limits", label: "Max AI requests per month (Free)", type: "number", envFallback: false, default: planLimit("free", "maxAiRequests") },
  { key: "AI_DAILY_QUOTA_FREE", group: "limits", label: "AI requests per day (Free)", type: "number", default: "10" },
  { key: "MAX_RESUMES_PREMIUM", group: "limits", label: "Max resumes (Premium)", type: "number", envFallback: false, default: planLimit("premium", "maxResumes") },
  { key: "MAX_AI_REQUESTS_PREMIUM", group: "limits", label: "Max AI requests per month (Premium)", type: "number", envFallback: false, default: planLimit("premium", "maxAiRequests") },
  { key: "AI_DAILY_QUOTA_PREMIUM", group: "limits", label: "AI requests per day (Premium)", type: "number", default: "100" },
  {
    key: "REFERRAL_REWARD_EVERY",
    group: "limits",
    label: "Referral reward: friends needed",
    type: "number",
    help: "A friend counts once they create their first CV. 0 turns referral rewards off",
    envFallback: false,
    default: "3",
  },
  { key: "REFERRAL_REWARD_DAYS", group: "limits", label: "Referral reward: Premium days", type: "number", envFallback: false, default: "7" },

  { key: "GEMINI_API_KEYS", group: "ai", label: "Gemini API keys", type: "secret", help: "Comma-separated", aliases: ["GEMINI_API_KEY"], placeholder: "AIza..., AIza..." },
  { key: "GEMINI_MODEL", group: "ai", label: "Model", type: "text", help: "gemini-2.5-* models are retired", default: DEFAULT_GEMINI_MODEL },
  { key: "GEMINI_FALLBACK_MODEL", group: "ai", label: "Fallback model", type: "text", help: `Used when the main model is retired or unavailable; ${DEFAULT_GEMINI_MODEL} is always tried last`, default: DEFAULT_GEMINI_MODEL },
  { key: "GEMINI_TIMEOUT_MS", group: "ai", label: "Request timeout (ms)", type: "number", help: "1000 to 120000", default: "30000" },
  { key: "GEMINI_MAX_RETRIES", group: "ai", label: "Max retries", type: "number", help: "0 to 6", default: "3" },
  { key: "GEMINI_BASE_URL", group: "ai", label: "Gateway base URL", type: "url", help: "Change only to route requests through a gateway", default: "https://generativelanguage.googleapis.com" },

  { key: "GOOGLE_CLIENT_ID", group: "google", label: "Google client ID", type: "text", placeholder: "1234567890-abc.apps.googleusercontent.com" },

  {
    key: "SEARCH_CONSOLE_PROPERTY",
    group: "searchConsole",
    label: "Property",
    type: "text",
    help: "sc-domain:yourdomain for a domain property, or the exact URL with a trailing slash for a URL-prefix property",
    default: defaultSearchConsoleProperty(),
  },
  {
    key: "SEARCH_CONSOLE_CREDENTIALS",
    group: "searchConsole",
    label: "Service account JSON key",
    type: "secret",
    help: "The whole JSON key file of the service account (read-only access is enough)",
    placeholder: '{"type": "service_account", ...}',
  },

  { key: "EMAIL_PROVIDER", group: "email", label: "Send with", type: "text", placeholder: "smtp", help: "\"smtp\" or \"resend\". Empty: Resend when it has an API key, otherwise SMTP" },
  { key: "SMTP_HOST", group: "email", label: "SMTP host", type: "text", help: "smtp.gmail.com for Gmail. \"localhost\" (port 25, no username) is for cPanel hosting, which has its own mail server", default: "smtp.gmail.com" },
  { key: "SMTP_PORT", group: "email", label: "SMTP port", type: "number", help: "587 or 465: if one can't be reached the other is tried. 25 for localhost", default: "587" },
  { key: "SMTP_USER", group: "email", label: "SMTP username", type: "text", placeholder: "you@gmail.com", help: "For Gmail, the full Gmail address. Leave empty for localhost" },
  { key: "SMTP_PASS", group: "email", label: "SMTP password", type: "secret", help: "For Gmail, an App Password (Google Account -> Security -> 2-Step Verification), not the account's own password" },
  { key: "EMAIL_FROM", group: "email", label: "From address", type: "text", help: "Gmail always sends from the SMTP username's address. Until this is saved, that address is used", default: DEFAULT_EMAIL_FROM },
  { key: "RESEND_API_KEY", group: "email", label: "Resend API key", type: "secret", help: "Only needed to send with Resend" },
  { key: "RESEND_FROM", group: "email", label: "Resend from address", type: "text", placeholder: "noreply@aicvbuilderbd.online", help: "Must be on a domain verified in Resend. Empty uses the From address" },

  {
    key: "ADMIN_NOTIFICATION_EMAILS",
    group: "notifications",
    label: "Send notifications to",
    type: "text",
    help: "Comma-separated addresses. Empty sends them to every admin account",
    default: adminEmails,
    placeholder: "you@example.com, team@example.com",
  },
  { key: "NOTIFY_NEW_USER", group: "notifications", label: "New user signs up", type: "boolean", envFallback: false, default: "true" },
  {
    key: "NOTIFY_PURCHASE_REQUEST",
    group: "notifications",
    label: "Purchase request",
    type: "boolean",
    help: "A bKash, Nagad or Rocket payment to review, or a checkout started",
    envFallback: false,
    default: "true",
  },
  { key: "NOTIFY_NEW_REVIEW", group: "notifications", label: "Review written", type: "boolean", help: "A new or changed review to check in Admin -> Reviews", envFallback: false, default: "true" },
  { key: "NOTIFY_CV_CREATED", group: "notifications", label: "CV created", type: "boolean", help: "New, copied, imported, uploaded or translated", envFallback: false, default: "true" },

  { key: "CLOUDINARY_CLOUD_NAME", group: "storage", label: "Cloud name", type: "text", placeholder: "your-cloud-name" },
  { key: "CLOUDINARY_API_KEY", group: "storage", label: "API key", type: "text", placeholder: "123456789012345" },
  { key: "CLOUDINARY_API_SECRET", group: "storage", label: "API secret", type: "secret" },

  { key: "SSL_STORE_ID", group: "payments", label: "Store ID", type: "text", aliases: ["SSL_COMMERZ_STORE_ID"], placeholder: "From your SSLCommerz merchant panel" },
  { key: "SSL_STORE_PASS", group: "payments", label: "Store password", type: "secret", aliases: ["SSL_COMMERZ_STORE_PASSWD"] },
  { key: "SSL_IS_LIVE", group: "payments", label: "Live mode", type: "boolean", help: "Off uses the SSLCommerz sandbox", default: "false" },
  { key: "SSL_SUCCESS_URL", group: "payments", label: "Success URL", type: "url", default: billingPage("success") },
  { key: "SSL_FAIL_URL", group: "payments", label: "Fail URL", type: "url", default: billingPage("failed") },
  { key: "SSL_CANCEL_URL", group: "payments", label: "Cancel URL", type: "url", default: billingPage("cancelled") },
  {
    key: "SSL_IPN_URL",
    group: "payments",
    label: "IPN URL",
    type: "url",
    help: "SSLCommerz notifies this API address about each payment",
    default: ({ apiOrigin }) => (apiOrigin ? `${apiOrigin}/api/v1/payments/sslcommerz/ipn` : ""),
  },

  { key: "PDFTXT_API_KEY", group: "pdf", label: "pdftxt.dev API key", type: "secret" },

  { key: "MAINTENANCE_MODE", group: "features", label: "Maintenance mode", type: "boolean", envFallback: false, default: "false" },
  { key: "REGISTRATION_ENABLED", group: "features", label: "Registration enabled", type: "boolean", envFallback: false, default: "true" },
  {
    key: "TRIAL_REQUIRES_VERIFIED_EMAIL",
    group: "features",
    label: "Free trial needs a verified email",
    type: "boolean",
    help: "Stops people starting many trials with made-up addresses. Turn on only once verification emails are delivered (Email). The trial length is set in Admin -> Plans",
    envFallback: false,
    default: "false",
  },
  {
    key: "ACTIVITY_RETENTION_DAYS",
    group: "features",
    label: "Keep user activity for (days)",
    type: "number",
    help: "Older entries in Admin -> Activity are deleted daily. 0 keeps everything",
    envFallback: false,
    default: "180",
  },
];

const definitionsByKey = new Map(SETTING_DEFINITIONS.map((d) => [d.key, d]));

export const settingDefinition = (key: string) => definitionsByKey.get(key);

const CACHE_MS = 60_000;
let cache: { loadedAt: number; values: Map<string, string> } | null = null;
let loading: Promise<Map<string, string>> | null = null;

const load = async (): Promise<Map<string, string>> => {
  const rows = await prisma.adminSetting.findMany({ select: { key: true, value: true } });
  return new Map(rows.map((row) => [row.key, row.value]));
};

const values = async (): Promise<Map<string, string>> => {
  if (cache && Date.now() - cache.loadedAt < CACHE_MS) return cache.values;
  if (!loading) {
    loading = load()
      .then((map) => {
        cache = { loadedAt: Date.now(), values: map };
        return map;
      })
      .finally(() => {
        loading = null;
      });
  }
  return loading;
};

export const invalidateSettings = () => {
  cache = null;
};

const nonBlank = (value: string | undefined) => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
};

/** The value saved in Admin -> Settings (or under one of its old names), if any. */
const savedValue = async (key: string): Promise<string | undefined> => {
  try {
    const map = await values();
    for (const name of [key, ...(definitionsByKey.get(key)?.aliases ?? [])]) {
      const value = nonBlank(map.get(name));
      if (value) return value;
    }
  } catch (error) {
    console.warn(`Could not read admin settings: ${(error as Error).message}`);
  }
  return undefined;
};

const envValue = (key: string): string | undefined => {
  const definition = definitionsByKey.get(key);
  if (definition?.envFallback === false) return undefined;
  for (const name of [key, ...(definition?.aliases ?? [])]) {
    const value = nonBlank(process.env[name]);
    if (value) return value;
  }
  return undefined;
};

const fixedDefault = (key: string): string | undefined => {
  const value = definitionsByKey.get(key)?.default;
  return typeof value === "string" ? nonBlank(value) : undefined;
};

/** A setting's default, fixed or derived ("" when it has none). */
export const resolveDefault = async (key: string, context: DefaultContext = {}): Promise<string> => {
  const value = definitionsByKey.get(key)?.default;
  if (value === undefined) return "";
  return (typeof value === "string" ? value : await value(context)).trim();
};

/** Where a setting's current value comes from: the admin panel, the environment, its default, or nowhere. */
export const settingSource = async (
  key: string,
  context: DefaultContext = {}
): Promise<"database" | "env" | "default" | "none"> => {
  if (await savedValue(key)) return "database";
  if (envValue(key)) return "env";
  return (await resolveDefault(key, context)) ? "default" : "none";
};

/** The admin-set value, else the environment variable, else the fixed default, else undefined. */
export const getSetting = async (key: string): Promise<string | undefined> =>
  (await savedValue(key)) ?? envValue(key) ?? fixedDefault(key);

/** Like getSetting(), but also resolves a derived default. */
export const getSettingOrDefault = async (key: string, context: DefaultContext = {}): Promise<string> =>
  (await getSetting(key)) ?? (await resolveDefault(key, context));

/** An admin-set whole number (>= -1, where -1 means unlimited), else `fallback`. */
export const getIntSetting = async (key: string, fallback: number): Promise<number> => {
  const raw = await getSetting(key);
  if (raw === undefined || !/^-?\d+$/.test(raw)) return fallback;
  const value = Number(raw);
  return value >= -1 ? value : fallback;
};

export const getBoolSetting = async (key: string, fallback = false): Promise<boolean> => {
  const raw = (await getSetting(key))?.toLowerCase();
  if (raw === undefined) return fallback;
  return ["true", "1", "yes", "on"].includes(raw);
};

export const getListSetting = async (key: string): Promise<string[]> =>
  ((await getSetting(key)) ?? "")
    .split(/[,\n]/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);

/** Credentials and integration settings, resolved from Admin -> Settings with env fallback. */
export const integrations = {
  gemini: async () => ({
    apiKeys: await getListSetting("GEMINI_API_KEYS"),
    model: (await getSetting("GEMINI_MODEL")) || DEFAULT_GEMINI_MODEL,
    fallbackModel: (await getSetting("GEMINI_FALLBACK_MODEL")) || "",
    baseUrl: (await getSetting("GEMINI_BASE_URL")) || "",
    timeoutMs: Math.min(120_000, Math.max(1000, await getIntSetting("GEMINI_TIMEOUT_MS", 30_000))),
    maxRetries: Math.min(6, Math.max(0, await getIntSetting("GEMINI_MAX_RETRIES", 3))),
  }),
  google: async () => ({
    clientId: (await getSetting("GOOGLE_CLIENT_ID")) || "",
  }),
  email: async () => ({
    provider: (await getSetting("EMAIL_PROVIDER")) || "",
    resendApiKey: (await getSetting("RESEND_API_KEY")) || "",
    resendFrom: (await getSetting("RESEND_FROM")) || "",
    host: (await getSetting("SMTP_HOST")) || "",
    port: await getIntSetting("SMTP_PORT", 587),
    user: (await getSetting("SMTP_USER")) || "",
    pass: (await getSetting("SMTP_PASS")) || "",
    from: (await getSetting("EMAIL_FROM")) || DEFAULT_EMAIL_FROM,
    fromIsSet: (await settingSource("EMAIL_FROM")) !== "default",
  }),
  cloudinary: async () => ({
    cloudName: (await getSetting("CLOUDINARY_CLOUD_NAME")) || "",
    apiKey: (await getSetting("CLOUDINARY_API_KEY")) || "",
    apiSecret: (await getSetting("CLOUDINARY_API_SECRET")) || "",
  }),
  /** `context.apiOrigin` (this API's public address) completes the default IPN URL. */
  sslcommerz: async (context: DefaultContext = {}) => ({
    storeId: (await getSetting("SSL_STORE_ID")) || "",
    storePass: (await getSetting("SSL_STORE_PASS")) || "",
    isLive: await getBoolSetting("SSL_IS_LIVE"),
    successUrl: await getSettingOrDefault("SSL_SUCCESS_URL", context),
    failUrl: await getSettingOrDefault("SSL_FAIL_URL", context),
    cancelUrl: await getSettingOrDefault("SSL_CANCEL_URL", context),
    ipnUrl: await getSettingOrDefault("SSL_IPN_URL", context),
  }),
  pdftxt: async () => ({
    apiKey: (await getSetting("PDFTXT_API_KEY")) || "",
  }),
};
