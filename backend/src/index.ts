import "dotenv/config";
import path from "node:path";
import cors from "cors";
import express from "express";
import cron from "node-cron";
import { isFirebaseConnected, isRtdbConnected } from "./config/firebase";
import { getStoreMeta } from "./config/storeContext";
import {
  globalApiRateLimit,
  gzipResponseMiddleware,
  isAllowedCorsOrigin,
  securityHeadersMiddleware,
} from "./middleware/security";
import authRouter from "./routes/auth";
import adminRouter from "./routes/admin";
import affiliatesRouter from "./routes/affiliates";
import analyticsRouter from "./routes/analytics";
import categoriesRouter from "./routes/categories";
import ordersRouter, { reconcilePendingGatewayOrders } from "./routes/orders";
import productsRouter from "./routes/products";
import usersRouter from "./routes/users";
import {
  expireEndedWeeklySales,
  listAllProducts,
  listCategories,
  listOrders,
  seedFirebaseIfEmpty,
} from "./services/dataStore";
import { computeProductSaleState } from "./services/saleAutomation";
import { processAutoOrderProgressions } from "./services/orderAutomation";
import { isLpayConfigured, shouldUseLpay } from "./services/lpay";

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);
const PORT = Number(process.env.PORT) || 5000;

app.use(securityHeadersMiddleware);
app.use(gzipResponseMiddleware);

app.use(
  cors({
    origin: (origin, callback) => {
      if (isAllowedCorsOrigin(origin)) {
        callback(null, true);
      } else {
        callback(null, false);
      }
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "x-admin-key"],
  })
);

const standardJsonParser = express.json({
  limit: "1mb",
  verify: (req, _res, buf) => {
    (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
  },
});
const largeMediaJsonParser = express.json({ limit: "8mb" });

app.use((req, res, next) => {
  if (req.path === "/api/products/upload-review-media") {
    largeMediaJsonParser(req, res, next);
  } else {
    standardJsonParser(req, res, next);
  }
});
app.use(express.urlencoded({ extended: true, limit: "1mb" }));

app.use(
  "/uploads",
  express.static(path.resolve(process.cwd(), "uploads"), {
    maxAge: "7d",
    setHeaders: (res) => {
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Security-Policy", "sandbox");
    },
  })
);
app.use("/admin", express.static(path.resolve(process.cwd(), "admin")));

async function buildHealthPayload(_req: express.Request, res: express.Response) {
  const meta = getStoreMeta();
  const products = await listAllProducts();
  const activeSaleCount = products.filter(
    (p) => computeProductSaleState(p).isSaleActive
  ).length;

  res.json({
    status: "ok",
    store: meta.id,
    siteTag: meta.siteTag,
    service: `${meta.brandName} Backend`,
    rtdbConnected: isRtdbConnected(),
    firestoreConnected: isFirebaseConnected(),
    paymentProvider: shouldUseLpay() ? "lpay" : "demo",
    lpayConfigured: isLpayConfigured(),
    activeWeeklySaleProducts: activeSaleCount,
    totalProducts: products.length,
    timestamp: new Date().toISOString(),
  });
}

app.get("/health", (_req: express.Request, res: express.Response) => {
  res.json({ status: "ok", timestamp: new Date().toISOString() });
});

app.get("/api/health", buildHealthPayload);

app.use("/api", globalApiRateLimit);
app.use("/api/auth", authRouter);
app.use("/api/admin", adminRouter);
app.use("/api/affiliates", affiliatesRouter);
app.use("/api/analytics", analyticsRouter);
app.use("/api/categories", categoriesRouter);
app.use("/api/products", productsRouter);
app.use("/api/orders", ordersRouter);
app.use("/api/users", usersRouter);

async function warmBackendState() {
  try {
    await seedFirebaseIfEmpty();
    await expireEndedWeeklySales();
    // Warm in-memory catalog & orders cache on startup for instant first-request speed
    const [, , startupOrders] = await Promise.all([
      listCategories(),
      listAllProducts(),
      listOrders(),
    ]).catch(() => [[], [], [] as Awaited<ReturnType<typeof listOrders>>]);
    await reconcilePendingGatewayOrders(startupOrders, {
      maxAgeMs: 72 * 60 * 60_000,
      limit: 30,
    }).catch(() => 0);
    await processAutoOrderProgressions({ force: true }).catch(() => {});
  } catch (err) {
    console.error("[Startup Warmup] Non-fatal warmup error:", err);
  }
}

async function bootstrap() {
  // Bind HTTP port immediately so cloud platforms (Render) detect the open port fast
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`B Kart backend running on http://0.0.0.0:${PORT}`);
  });

  // Automated Weekly Sale expiry check every 5 minutes
  cron.schedule("*/5 * * * *", async () => {
    try {
      await expireEndedWeeklySales();
    } catch (err) {
      console.error("[Cron] Failed to run weekly sale expiry:", err);
    }
  });

  // Automated LPAY Reconciliation (45m window) + Order Progression every 2 minutes
  cron.schedule("*/2 * * * *", async () => {
    try {
      const orders = await listOrders();
      await reconcilePendingGatewayOrders(orders, {
        maxAgeMs: 45 * 60_000,
        limit: 10,
      }).catch(() => 0);
      await processAutoOrderProgressions({ force: false });
    } catch (err) {
      console.error("[Cron] Failed to run auto order progression:", err);
    }
  });

  void warmBackendState();
}

bootstrap().catch((err) => {
  console.error("Failed to start B Kart backend:", err);
  process.exit(1);
});
