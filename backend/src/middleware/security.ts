import zlib from "node:zlib";
import { NextFunction, Request, Response } from "express";
import { timingSafeKeyMatch } from "../services/sessionAuth";

/**
 * Resolve trusted client IP via Express `trust proxy: 1`.
 * Avoids reading raw leftmost X-Forwarded-For headers directly (which attackers can spoof).
 */
export function getClientIp(req: Request): string {
  const raw = req.ip || req.socket?.remoteAddress || "unknown";
  return raw.replace(/^::ffff:/, "").trim() || "unknown";
}

interface RateBucket {
  count: number;
  resetAt: number;
}

const MAX_BUCKETS_PER_LIMITER = 10_000;
const allRateBuckets = new Map<string, Map<string, RateBucket>>();

setInterval(() => {
  const now = Date.now();
  for (const buckets of allRateBuckets.values()) {
    for (const [k, b] of buckets.entries()) {
      if (b.resetAt <= now) buckets.delete(k);
    }
  }
}, 5 * 60_000).unref();

export function createRateLimiter(options: {
  name: string;
  windowMs: number;
  max: number;
  message?: string;
  skip?: (req: Request) => boolean;
}) {
  const buckets = new Map<string, RateBucket>();
  allRateBuckets.set(options.name, buckets);

  return (req: Request, res: Response, next: NextFunction): void => {
    if (options.skip?.(req)) {
      next();
      return;
    }

    const key = getClientIp(req);
    const now = Date.now();
    let b = buckets.get(key);

    if (!b || b.resetAt <= now) {
      if (!b && buckets.size >= MAX_BUCKETS_PER_LIMITER) {
        // Evict expired first, otherwise clear oldest entry to cap RAM under randomized IP floods
        for (const [bk, bv] of buckets.entries()) {
          if (bv.resetAt <= now) buckets.delete(bk);
        }
        if (buckets.size >= MAX_BUCKETS_PER_LIMITER) {
          const oldestKey = buckets.keys().next().value;
          if (oldestKey !== undefined) buckets.delete(oldestKey);
        }
      }
      b = { count: 1, resetAt: now + options.windowMs };
      buckets.set(key, b);
      next();
      return;
    }

    b.count += 1;
    if (b.count > options.max) {
      const retryAfterSec = Math.max(1, Math.ceil((b.resetAt - now) / 1000));
      res.setHeader("Retry-After", String(retryAfterSec));
      res.status(429).json({
        error:
          options.message ||
          "Bahut zyada requests aa rahi hain. Thodi der baad dubara try karein.",
      });
      return;
    }

    next();
  };
}

// Track ONLY failed admin key attempts so legitimate admin polling is never blocked
const adminFailBuckets = new Map<string, RateBucket>();
allRateBuckets.set("admin_auth_fail", adminFailBuckets);
const ADMIN_FAIL_WINDOW_MS = 15 * 60_000;
const ADMIN_FAIL_MAX = 10;

export function isAdminAuthBlocked(req: Request): { blocked: boolean; retryAfterSec: number } {
  const key = getClientIp(req);
  const b = adminFailBuckets.get(key);
  const now = Date.now();
  if (!b || b.resetAt <= now) return { blocked: false, retryAfterSec: 0 };
  if (b.count >= ADMIN_FAIL_MAX) {
    return { blocked: true, retryAfterSec: Math.max(1, Math.ceil((b.resetAt - now) / 1000)) };
  }
  return { blocked: false, retryAfterSec: 0 };
}

export function recordAdminAuthFailure(req: Request): void {
  const key = getClientIp(req);
  const now = Date.now();
  const prev = adminFailBuckets.get(key);
  if (!prev || prev.resetAt <= now) {
    if (!prev && adminFailBuckets.size >= MAX_BUCKETS_PER_LIMITER) {
      const oldest = adminFailBuckets.keys().next().value;
      if (oldest !== undefined) adminFailBuckets.delete(oldest);
    }
    adminFailBuckets.set(key, { count: 1, resetAt: now + ADMIN_FAIL_WINDOW_MS });
  } else {
    prev.count += 1;
  }
}

export function clearAdminAuthFailure(req: Request): void {
  adminFailBuckets.delete(getClientIp(req));
}

function isAdminAuthorizedBypass(req: Request): boolean {
  const configuredKey = process.env.ADMIN_KEY?.trim();
  const providedKey = req.header("x-admin-key") || "";
  if (!configuredKey || !providedKey) return false;
  return timingSafeKeyMatch(providedKey, configuredKey);
}

export const globalApiRateLimit = createRateLimiter({
  name: "global_api",
  windowMs: 60_000,
  max: 240,
  skip: (req) =>
    req.path === "/health" ||
    req.path === "/orders/lpay-webhook" ||
    isAdminAuthorizedBypass(req),
  message: "Too many requests from your network. Please wait a minute.",
});

export const catalogReadRateLimit = createRateLimiter({
  name: "catalog_read",
  windowMs: 60_000,
  max: 80,
  skip: (req) => isAdminAuthorizedBypass(req),
  message: "Too many catalog requests. Please pause for a few seconds.",
});

export const authRateLimit = createRateLimiter({
  name: "auth_actions",
  windowMs: 15 * 60_000,
  max: 20,
  message: "Too many authentication attempts. Please try again in 15 minutes.",
});

export const orderActionRateLimit = createRateLimiter({
  name: "order_actions",
  windowMs: 5 * 60_000,
  max: 25,
  message: "Too many checkout/payment attempts. Please wait a moment.",
});

export const paymentVerifyRateLimit = createRateLimiter({
  name: "payment_verify",
  windowMs: 5 * 60_000,
  max: 140,
  message: "Too many payment status checks. Please wait a few seconds.",
});

export const mediaUploadRateLimit = createRateLimiter({
  name: "media_upload",
  windowMs: 15 * 60_000,
  max: 6,
  message: "Upload limit reached. Please wait a few minutes before uploading again.",
});

export const reviewCheckRateLimit = createRateLimiter({
  name: "review_actions",
  windowMs: 5 * 60_000,
  max: 20,
  message: "Too many review requests. Please wait a few minutes.",
});

export const affiliateWriteRateLimit = createRateLimiter({
  name: "affiliate_write",
  windowMs: 10 * 60_000,
  max: 15,
  message: "Too many partner account requests. Please try again shortly.",
});

export const userWriteRateLimit = createRateLimiter({
  name: "user_write",
  windowMs: 60_000,
  max: 60,
});

export const analyticsRateLimit = createRateLimiter({
  name: "analytics",
  windowMs: 60_000,
  max: 45,
});

export const affiliateClickRateLimit = createRateLimiter({
  name: "affiliate_click",
  windowMs: 60_000,
  max: 25,
});

const DEFAULT_ALLOWED_ORIGINS = new Set<string>([
  "https://bkart.shop",
  "https://www.bkart.shop",
  "https://bkart.onvoroa.com",
  "http://localhost:3000",
  "http://127.0.0.1:3000",
  "http://localhost:5000",
  "http://127.0.0.1:5000",
]);

export function getAllowedOrigins(): Set<string> {
  const allowed = new Set<string>(DEFAULT_ALLOWED_ORIGINS);
  const envCandidates = [
    process.env.FRONTEND_URL,
    process.env.BACKEND_PUBLIC_URL,
    ...(process.env.ALLOWED_ORIGINS || "").split(","),
  ];
  for (const raw of envCandidates) {
    const val = String(raw || "").trim();
    if (!val) continue;
    try {
      allowed.add(new URL(val).origin);
    } catch {
      // ignore invalid URL
    }
  }
  return allowed;
}

export function isAllowedCorsOrigin(origin?: string): boolean {
  if (!origin) return true; // server-to-server, SSR, webhooks, same-origin
  try {
    const parsed = new URL(origin);
    if (getAllowedOrigins().has(parsed.origin)) {
      return true;
    }
    // Allow B Kart Netlify deploy previews safely without opening to unrelated sites
    if (
      parsed.protocol === "https:" &&
      /^(?:[a-z0-9-]+--)?bkart[a-z0-9-]*\.netlify\.app$/i.test(parsed.hostname)
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function securityHeadersMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader(
    "Permissions-Policy",
    "camera=(), microphone=(), geolocation=()"
  );
  res.setHeader("X-DNS-Prefetch-Control", "off");

  if (req.secure || req.headers["x-forwarded-proto"] === "https") {
    res.setHeader(
      "Strict-Transport-Security",
      "max-age=31536000; includeSubDomains"
    );
  }
  next();
}

/**
 * Lightweight zero-dependency Gzip compression for JSON/HTML/text responses >= 1KB.
 * Cuts Render egress bandwidth by ~75-85% on catalog & admin overview payloads.
 */
export function gzipResponseMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const acceptEncoding = String(req.headers["accept-encoding"] || "");
  if (!/\bgzip\b/i.test(acceptEncoding)) {
    next();
    return;
  }

  // Never buffer SSE streams
  if (req.path.includes("live-stream")) {
    next();
    return;
  }

  const origJson = res.json.bind(res);
  res.json = ((body: unknown) => {
    try {
      if (res.headersSent) return origJson(body);
      const jsonStr = JSON.stringify(body);
      const buf = Buffer.from(jsonStr, "utf8");
      if (buf.length < 1024) {
        return origJson(body);
      }
      const zipped = zlib.gzipSync(buf, { level: 6 });
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Content-Encoding", "gzip");
      res.setHeader("Vary", "Accept-Encoding");
      res.removeHeader("Content-Length");
      return res.send(zipped);
    } catch {
      return origJson(body);
    }
  }) as Response["json"];

  next();
}
