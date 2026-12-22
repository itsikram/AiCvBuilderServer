import express from "express";
import cors from "cors";
import helmet from "helmet";
import morgan from "morgan";
import compression from "compression";
import cookieParser from "cookie-parser";
import { config } from "./config/index.js";
import { connectDatabase } from "./config/database.js";
import { getRedis } from "./config/redis.js";
import { initCloudinary } from "./services/cloudinary.service.js";
import routes from "./routes/index.js";
import { errorHandler, notFound } from "./middleware/error.middleware.js";
import { generalLimiter } from "./middleware/rateLimit.middleware.js";
import { scheduleActivityPruning } from "./services/activity.service.js";
import { scheduleSubscriptionJobs } from "./services/subscription.service.js";

const app = express();

app.set("trust proxy", 1);
app.disable("x-powered-by");

// JSON API only; the frontend is deployed separately and sets its own CSP
app.use(
  helmet({
    contentSecurityPolicy: false,
    // PDFs and files are fetched from the frontend's origin
    crossOriginResourcePolicy: { policy: "cross-origin" },
  })
);
app.use(compression());
// Keep this host's JSON out of search results: Google can index API responses (for example a blog
// post's JSON) next to the real page on the frontend. A header, not a robots.txt Disallow, because
// Googlebot must still fetch this API when it renders client-rendered pages.
app.use((_req, res, next) => {
  res.setHeader("X-Robots-Tag", "noindex, nofollow");
  next();
});
app.use(
  cors({
    // Same-origin requests send no Origin header; cross-origin ones must be allow-listed
    origin: (origin, callback) => callback(null, !origin || config.allowedOrigins.includes(origin)),
    credentials: true,
  })
);
app.use(morgan(config.env === "development" ? "dev" : "combined"));
app.use(cookieParser());

app.use(
  "/api/v1",
  generalLimiter,
  express.json({ limit: "5mb" }),
  express.urlencoded({ extended: true, limit: "5mb" }),
  routes
);
app.get("/", (_req, res) => {
  res.json({ name: config.app.name, version: "1.0.0", docs: "/api/v1/health" });
});

app.use(notFound);
app.use(errorHandler);

// Retry instead of exiting: on cPanel (Passenger) a crash only shows a generic error page,
// while a running app reports the database error at /api/v1/health
const connectWithRetry = async (): Promise<void> => {
  try {
    await connectDatabase();
  } catch (error) {
    console.error("MySQL connection error (retrying in 30s):", error instanceof Error ? error.message : error);
    setTimeout(connectWithRetry, 30_000);
  }
};

const start = async () => {
  // Listen first so Passenger's startup timeout never depends on how fast MySQL answers
  app.listen(config.port, () => {
    console.log(`${config.app.name} API running on port ${config.port}`);
  });

  await connectWithRetry();
  // Deletes user activity past its retention period (Admin -> Settings), now and daily
  scheduleActivityPruning();
  // Ends expired Premium and trials, and emails "ends soon" reminders, now and hourly
  scheduleSubscriptionJobs();
  initCloudinary();
  const redis = getRedis();
  if (redis) {
    try {
      await redis.connect();
      console.log("Redis connected");
    } catch {
      console.warn("Redis connection failed, continuing with the in-memory cache");
    }
  }
};

if (process.env.NODE_ENV !== "test") {
  process.on("unhandledRejection", (reason) => console.error("Unhandled rejection:", reason));
  start().catch((error) => {
    console.error("Startup failed:", error);
    process.exit(1);
  });
}

export default app;
