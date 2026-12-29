import { Router, Request, Response } from "express";
import { getStoreMeta } from "../config/storeContext";
import { requireAdminKey } from "../middleware/auth";
import {
  adminDeleteReview,
  adminDeleteUser,
  adminUpdateReview,
  adminUpdateUser,
  findPaidOrderByUtr,
  getAutoDeliverySettings,
  getOrderById,
  invalidateCatalogCache,
  invalidateOrdersCache,
  invalidateReviewsCache,
  invalidateUsersCache,
  listAllProducts,
  listAllReviews,
  listAllUsers,
  listCategories,
  listOrders,
  saveOrder,
  setAutoDeliverySettings,
  updateOrderRefundStatus,
  updateOrderTracking,
  updateProduct,
} from "../services/dataStore";
import { computeProductSaleState } from "../services/saleAutomation";
import {
  advanceOrderOneAutoStep,
  buildRandomAutoSchedule,
  getNextPendingAutoMilestone,
  invalidateAutoDueHint,
  processAutoOrderProgressions,
} from "../services/orderAutomation";
import { DeliveryStatus, RefundStatus } from "../types";
import {
  getTelegramStatus,
  postProductToTelegramChannel,
} from "../services/telegram";
import { getVisitorSummary } from "../services/visitorAnalytics";
import {
  AdminLiveEvent,
  emitAdminEvent,
  getConnectedAdminCount,
  getRecentAdminEvents,
  registerAdminSseClient,
} from "../services/adminLiveHub";
import {
  adminDeleteAffiliate,
  adminUpdateAffiliate,
  computeAffiliateStats,
  listAllAffiliates,
  resolveAffiliatePayoutRequest,
} from "../services/affiliates";
import {
  expandFlipkartBulkInput,
  processBulkFlipkartLinks,
  processBulkFlipkartUrlList,
  publishStagedBulkProducts,
} from "../services/flipkartBulkImporter";
import { finalizePaidOrder, reconcilePendingGatewayOrders } from "./orders";

const router = Router();

const VALID_DELIVERY_STATUSES: DeliveryStatus[] = [
  "PROCESSING",
  "PACKED",
  "DISPATCHED",
  "SHIPPED",
  "IN_TRANSIT",
  "OUT_FOR_DELIVERY",
  "DELIVERED",
  "CANCELLED",
];

const VALID_REFUND_STATUSES: RefundStatus[] = [
  "NONE",
  "REQUESTED",
  "PROCESSING",
  "REFUNDED",
  "REJECTED",
];

router.use(requireAdminKey);

router.get("/verify", (_req: Request, res: Response) => {
  res.json({ ok: true });
});

router.get("/live-stream", (req: Request, res: Response) => {
  void registerAdminSseClient(req, res);
});

router.get("/visitors", async (_req: Request, res: Response) => {
  try {
    const visitors = await getVisitorSummary();
    res.json({ visitors });
  } catch (error) {
    console.error("[Admin GET /visitors]", error);
    res.status(500).json({ error: "Failed to load visitor stats." });
  }
});

router.get("/overview", async (req: Request, res: Response) => {
  try {
    if (String(req.query.fresh ?? "") === "1") {
      invalidateCatalogCache();
      invalidateOrdersCache();
      invalidateReviewsCache();
      invalidateUsersCache();
    }
    await processAutoOrderProgressions().catch(() => {});
    const [categories, rawProducts, initialOrders, users, reviews, autoDelivery, visitors, rawAffiliates] =
      await Promise.all([
        listCategories(),
        listAllProducts(),
        listOrders(),
        listAllUsers(),
        listAllReviews(),
        getAutoDeliverySettings(),
        getVisitorSummary(),
        listAllAffiliates().catch(() => []),
      ]);

    const reconciled = await reconcilePendingGatewayOrders(initialOrders, {
      maxAgeMs: 72 * 60 * 60_000,
      limit: 30,
    }).catch(() => 0);
    if (reconciled > 0) {
      await processAutoOrderProgressions({ force: true }).catch(() => {});
    }
    const rawOrders = reconciled > 0 ? await listOrders() : initialOrders;

    const storeMeta = getStoreMeta();

    // Only 100% payment-verified (PAID) orders ever show in Admin
    const paidOrdersOnly = rawOrders.filter((o) => o.status === "PAID");
    const orders = paidOrdersOnly.map((o) => ({
      ...o,
      nextAuto: getNextPendingAutoMilestone(o),
    }));

    const nowMs = Date.now();
    const products = rawProducts.map((p) => computeProductSaleState(p, nowMs));
    const totalRevenue = orders
      .filter((o) => o.deliveryStatus !== "CANCELLED")
      .reduce((sum, o) => sum + (o.totalAmount || 0), 0);
    const lifetimePaidEarnings = orders
      .filter((o) => o.deliveryStatus !== "CANCELLED")
      .reduce((sum, o) => sum + (o.payableNow || o.totalAmount || 0), 0);

    const affiliates = rawAffiliates.map((aff) => ({
      ...aff,
      stats: computeAffiliateStats(aff, rawOrders),
    }));

    const toIstDateKey = (msOrIso: number | string) => {
      const ms = typeof msOrIso === "number" ? msOrIso : new Date(msOrIso).getTime();
      if (!Number.isFinite(ms)) return "";
      return new Date(ms + 330 * 60_000).toISOString().slice(0, 10);
    };
    const toIstHourLabel = (msOrIso: number | string) => {
      const ms = typeof msOrIso === "number" ? msOrIso : new Date(msOrIso).getTime();
      if (!Number.isFinite(ms)) return "";
      return `${new Date(ms + 330 * 60_000).toISOString().slice(11, 13)}:00`;
    };

    const todayKey = toIstDateKey(nowMs);
    const yesterdayKey = toIstDateKey(nowMs - 24 * 60 * 60_000);
    const activePaidOrders = orders.filter((o) => o.deliveryStatus !== "CANCELLED");

    const todayPaidOrders = activePaidOrders.filter(
      (o) => toIstDateKey(o.paidAt || o.createdAt) === todayKey
    );
    const yesterdayPaidOrders = activePaidOrders.filter(
      (o) => toIstDateKey(o.paidAt || o.createdAt) === yesterdayKey
    );
    const todayAllAttempts = rawOrders.filter(
      (o) => toIstDateKey(o.createdAt) === todayKey
    );
    const pendingPayments = rawOrders.filter((o) => o.status === "CREATED");
    const failedPayments = rawOrders.filter((o) => o.status === "FAILED");

    const todayPayinAmount = todayPaidOrders.reduce(
      (s, o) => s + (o.payableNow || o.totalAmount || 0),
      0
    );
    const yesterdayPayinAmount = yesterdayPaidOrders.reduce(
      (s, o) => s + (o.payableNow || o.totalAmount || 0),
      0
    );
    const todaySuccessRate =
      todayAllAttempts.length > 0
        ? Math.round((todayPaidOrders.length / todayAllAttempts.length) * 100)
        : 0;
    const overallSuccessRate =
      rawOrders.length > 0
        ? Math.round((paidOrdersOnly.length / rawOrders.length) * 100)
        : 0;

    const earnedAffiliateCommission = affiliates.reduce(
      (s, a) => s + (a.stats?.earnedCommission ?? 0),
      0
    );

    const activeUsersToday = users.filter(
      (u) => toIstDateKey(u.updatedAt) === todayKey
    ).length;
    const cutoff24hMs = nowMs - 24 * 60 * 60_000;
    const activeUsers24h = users.filter((u) => {
      const ms = new Date(u.updatedAt || "").getTime();
      return Number.isFinite(ms) && ms >= cutoff24hMs;
    }).length;
    const usersWithCart = users.filter(
      (u) => Array.isArray(u.cart) && u.cart.length > 0
    ).length;
    const usersWithAddress = users.filter((u) =>
      Boolean(u.savedAddress?.phone || u.savedAddress?.addressLine1)
    ).length;

    let pendingPayoutCount = 0;
    let pendingPayoutAmount = 0;
    for (const aff of affiliates) {
      for (const pr of aff.payoutRequests || []) {
        if (pr.status === "PENDING") {
          pendingPayoutCount += 1;
          pendingPayoutAmount += Number(pr.amount || 0);
        }
      }
    }
    const avgOrderValue =
      paidOrdersOnly.length > 0
        ? Math.round(totalRevenue / paidOrdersOnly.length)
        : 0;
    const avgPaidAmount =
      paidOrdersOnly.length > 0
        ? Math.round(lifetimePaidEarnings / paidOrdersOnly.length)
        : 0;

    const dailySeries: Array<{
      date: string;
      label: string;
      revenue: number;
      paidOrders: number;
      attempts: number;
      failedOrders: number;
      pendingOrders: number;
      visitors: number;
    }> = [];
    for (let i = 89; i >= 0; i--) {
      const dayMs = nowMs - i * 24 * 60 * 60_000;
      const dKey = toIstDateKey(dayMs);
      const dt = new Date(dayMs + 330 * 60_000);
      const label = dt.toLocaleDateString("en-IN", {
        day: "2-digit",
        month: "short",
        timeZone: "UTC",
      });
      const dayPaid = activePaidOrders.filter(
        (o) => toIstDateKey(o.paidAt || o.createdAt) === dKey
      );
      const dayAtt = rawOrders.filter((o) => toIstDateKey(o.createdAt) === dKey);
      dailySeries.push({
        date: dKey,
        label,
        revenue: dayPaid.reduce(
          (s, o) => s + (o.payableNow || o.totalAmount || 0),
          0
        ),
        paidOrders: dayPaid.length,
        attempts: dayAtt.length,
        failedOrders: dayAtt.filter((o) => o.status === "FAILED").length,
        pendingOrders: dayAtt.filter((o) => o.status === "CREATED").length,
        visitors: visitors.dailyCounts?.[dKey] ?? 0,
      });
    }

    const hourlyPayinMap = new Map<string, { revenue: number; orders: number }>();
    for (const h of visitors.hourly24h || []) {
      hourlyPayinMap.set(h.hourLabel, { revenue: 0, orders: 0 });
    }
    const cutoff12h = nowMs - 12 * 60 * 60_000;
    for (const o of activePaidOrders) {
      const ms = new Date(o.paidAt || o.createdAt).getTime();
      if (ms >= cutoff12h) {
        const hl = toIstHourLabel(ms);
        const cur = hourlyPayinMap.get(hl);
        if (cur) {
          cur.revenue += o.payableNow || o.totalAmount || 0;
          cur.orders += 1;
        }
      }
    }
    const hourlySeries = (visitors.hourly24h || []).map((h) => ({
      hourLabel: h.hourLabel,
      visitors: h.visitors,
      revenue: hourlyPayinMap.get(h.hourLabel)?.revenue ?? 0,
      orders: hourlyPayinMap.get(h.hourLabel)?.orders ?? 0,
    }));

    const deliveryBreakdown: Record<string, number> = {};
    for (const o of orders) {
      deliveryBreakdown[o.deliveryStatus] =
        (deliveryBreakdown[o.deliveryStatus] ?? 0) + 1;
    }

    const productCatMap = new Map<string, string>();
    for (const p of products) {
      productCatMap.set(p.id, p.category || "other");
    }
    const catRevMap = new Map<
      string,
      { slug: string; revenue: number; orders: number; products: number }
    >();
    for (const c of categories) {
      catRevMap.set(c.slug, { slug: c.slug, revenue: 0, orders: 0, products: 0 });
    }
    for (const p of products) {
      const ck = p.category || "other";
      const cur = catRevMap.get(ck) || {
        slug: ck,
        revenue: 0,
        orders: 0,
        products: 0,
      };
      cur.products += 1;
      catRevMap.set(ck, cur);
    }
    for (const o of activePaidOrders) {
      for (const it of o.items || []) {
        const ck = productCatMap.get(it.productId) || "other";
        const cur = catRevMap.get(ck) || {
          slug: ck,
          revenue: 0,
          orders: 0,
          products: 0,
        };
        cur.revenue += it.lineTotal || 0;
        cur.orders += it.quantity || 1;
        catRevMap.set(ck, cur);
      }
    }
    const categoryAnalytics = Array.from(catRevMap.values())
      .map((entry) => ({
        ...entry,
        name: categories.find((c) => c.slug === entry.slug)?.name || entry.slug,
      }))
      .sort((a, b) => b.revenue - a.revenue || b.products - a.products);

    const productSlugMap = new Map<string, string>();
    const productImgMap = new Map<string, string>();
    const productNameMap = new Map<string, string>();
    for (const p of products) {
      productSlugMap.set(p.id, p.slug || "");
      productImgMap.set(p.id, p.images?.[0] || "");
      productNameMap.set(p.id, p.name || "");
    }
    const topProductMap = new Map<
      string,
      {
        productId: string;
        name: string;
        image: string;
        slug: string;
        units: number;
        revenue: number;
        orders: number;
      }
    >();
    for (const o of activePaidOrders) {
      for (const it of o.items || []) {
        const cur = topProductMap.get(it.productId) || {
          productId: it.productId,
          name: it.name || productNameMap.get(it.productId) || it.productId,
          image: it.image || productImgMap.get(it.productId) || "",
          slug: productSlugMap.get(it.productId) || "",
          units: 0,
          revenue: 0,
          orders: 0,
        };
        cur.units += it.quantity || 1;
        cur.revenue += it.lineTotal || 0;
        cur.orders += 1;
        topProductMap.set(it.productId, cur);
      }
    }
    const topProducts = Array.from(topProductMap.values())
      .sort((a, b) => b.revenue - a.revenue || b.units - a.units)
      .slice(0, 6);

    const recentPayments = rawOrders.slice(0, 120).map((o) => ({
      id: o.id,
      orderNumber: o.orderNumber,
      siteTag: o.siteTag || storeMeta.siteTag,
      gatewayOrderId: o.razorpayOrderId || null,
      gatewayMerchantOrderNo: o.gatewayMerchantOrderNo || null,
      customerName: o.address?.fullName || "Customer",
      phone: o.address?.phone || "",
      city: o.address?.city || "",
      amount: o.payableNow || o.totalAmount || 0,
      paymentMode: o.paymentMode || "ONLINE_FULL",
      provider: o.paymentProvider || "lpay",
      status: o.status,
      deliveryStatus: o.deliveryStatus,
      upiUtr: o.upiUtr || null,
      referralCode: o.referralCode || null,
      demoMode: Boolean(o.demoMode),
      createdAt: o.createdAt,
      paidAt: o.paidAt,
    }));

    const ramEvents = getRecentAdminEvents();
    const seenKeys = new Set(
      ramEvents
        .filter((e) => e.orderNumber)
        .map((e) => `${e.orderNumber}:${e.status || e.kind}`)
    );
    const seededPaymentEvents: AdminLiveEvent[] = rawOrders.slice(0, 35).map((o) => {
      const isPaid = o.status === "PAID";
      const isFailed = o.status === "FAILED";
      const status: "SUCCESS" | "PROCESSING" | "FAILED" = isPaid
        ? "SUCCESS"
        : isFailed
        ? "FAILED"
        : "PROCESSING";
      const kind = isPaid ? "PAYMENT_PAID" : isFailed ? "PAYMENT_FAILED" : "PAYMENT_INIT";
      const modeText = o.paymentMode === "COD_PARTIAL" ? "COD ₹108" : "Online";
      const title = isPaid
        ? `Payment Success (${modeText})`
        : isFailed
        ? `Payment Failed (${modeText})`
        : `Payment Processing (${modeText})`;
      const ts = (isPaid && o.paidAt ? o.paidAt : o.createdAt) || new Date().toISOString();
      return {
        id: `ord_ev_${o.id}`,
        kind,
        status,
        title,
        detail: `${o.address?.fullName || "Customer"} (${o.address?.city || "India"})${o.upiUtr ? ` • UTR: ${o.upiUtr}` : ""}`,
        amount: o.payableNow || o.totalAmount || 0,
        orderNumber: o.orderNumber,
        timestamp: ts,
      };
    });
    const mergedLiveEvents: AdminLiveEvent[] = [
      ...ramEvents,
      ...seededPaymentEvents.filter(
        (e) =>
          !seenKeys.has(`${e.orderNumber}:${e.status || e.kind}`) &&
          !seenKeys.has(`${e.orderNumber}:${e.kind}`)
      ),
    ]
      .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
      .slice(0, 50);

    res.json({
      stats: {
        siteTag: storeMeta.siteTag,
        brandName: storeMeta.brandName,
        totalOrders: orders.length,
        paidOrders: paidOrdersOnly.length,
        totalAttempts: rawOrders.length,
        deliveredOrders: orders.filter((o) => o.deliveryStatus === "DELIVERED")
          .length,
        cancelledOrders: orders.filter((o) => o.deliveryStatus === "CANCELLED")
          .length,
        pendingRefunds: orders.filter(
          (o) => o.refundStatus === "REQUESTED" || o.refundStatus === "PROCESSING"
        ).length,
        totalRevenue,
        lifetimePaidEarnings,
        netRevenue: Math.max(0, lifetimePaidEarnings - earnedAffiliateCommission),
        netLifetimeEarnings: Math.max(0, lifetimePaidEarnings - earnedAffiliateCommission),
        avgPaidAmount,
        earnedAffiliateCommission,
        todayPayinAmount,
        todayPayinCount: todayPaidOrders.length,
        todayAttemptsCount: todayAllAttempts.length,
        todaySuccessRate,
        overallSuccessRate,
        yesterdayPayinAmount,
        yesterdayPayinCount: yesterdayPaidOrders.length,
        pendingPaymentsCount: pendingPayments.length,
        pendingPaymentsAmount: pendingPayments.reduce(
          (s, o) => s + (o.payableNow || 0),
          0
        ),
        failedPaymentsCount: failedPayments.length,
        failedPaymentsAmount: failedPayments.reduce(
          (s, o) => s + (o.payableNow || 0),
          0
        ),
        totalProducts: products.length,
        activeSaleProducts: products.filter((p) => p.isSaleActive).length,
        totalCategories: categories.length,
        totalUsers: users.length,
        activeUsersToday,
        activeUsers24h,
        usersWithCart,
        usersWithAddress,
        avgOrderValue,
        pendingPayoutCount,
        pendingPayoutAmount,
        totalReviews: reviews.length,
        totalAffiliates: affiliates.length,
      },
      analytics: {
        dailySeries,
        hourlySeries,
        deliveryBreakdown,
        categoryAnalytics,
        topProducts,
        recentPayments,
        liveEvents: mergedLiveEvents,
        serverCache: {
          mode: "RAM-First (6h Cache) + Server SSE",
          connectedAdmins: getConnectedAdminCount(),
          firebaseReadsSaved: true,
        },
      },
      autoDelivery,
      telegram: getTelegramStatus(),
      visitors,
      categories,
      products,
      orders,
      users,
      reviews,
      affiliates,
    });
  } catch (error) {
    console.error("[Admin GET /overview]", error);
    res.status(500).json({ error: "Failed to load admin overview." });
  }
});

router.post("/products/bulk-sale", async (req: Request, res: Response) => {
  try {
    const rawIds = Array.isArray(req.body?.productIds)
      ? req.body.productIds
      : [];
    const productIds = rawIds
      .map((id: unknown) => String(id).trim())
      .filter(Boolean);
    if (productIds.length === 0) {
      res.status(400).json({ error: "Select at least one product." });
      return;
    }

    const putInWeeklySale = Boolean(req.body?.putInWeeklySale);
    const saleDiscountPercent = Math.min(
      90,
      Math.max(1, Math.round(Number(req.body?.saleDiscountPercent ?? 40) || 40))
    );
    const saleDurationDays = Math.min(
      30,
      Math.max(1, Math.round(Number(req.body?.saleDurationDays ?? 7) || 7))
    );

    let updatedCount = 0;
    for (let i = 0; i < productIds.length; i += 10) {
      const batch = productIds.slice(i, i + 10);
      const updatedBatch = await Promise.all(
        batch.map((id: string) =>
          updateProduct(
            id,
            putInWeeklySale
              ? {
                  putInWeeklySale: true,
                  saleDiscountPercent,
                  saleDurationDays,
                  isNew: true,
                }
              : {
                  putInWeeklySale: false,
                  isNew: false,
                }
          )
        )
      );
      updatedCount += updatedBatch.filter(Boolean).length;
    }

    res.json({
      updatedCount,
      putInWeeklySale,
      saleDiscountPercent: putInWeeklySale ? saleDiscountPercent : 0,
    });
  } catch (error) {
    console.error("[Admin POST /products/bulk-sale]", error);
    res.status(500).json({ error: "Bulk sale update failed." });
  }
});

router.post("/products/bulk-order", async (req: Request, res: Response) => {
  try {
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    if (items.length === 0) {
      res.status(400).json({ error: "No order updates provided." });
      return;
    }

    let updatedCount = 0;
    for (let i = 0; i < items.length; i += 10) {
      const batch = items.slice(i, i + 10);
      const resBatch = await Promise.all(
        batch.map(
          (entry: { id?: unknown; sortOrder?: unknown; saleOrder?: unknown }) => {
            const id = String(entry?.id ?? "").trim();
            if (!id) return Promise.resolve(null);
            const patch: {
              sortOrder?: number | null;
              saleOrder?: number | null;
            } = {};
            if (entry.sortOrder !== undefined) {
              const n = Number(entry.sortOrder);
              patch.sortOrder =
                Number.isFinite(n) && n > 0 ? Math.round(n) : null;
            }
            if (entry.saleOrder !== undefined) {
              const n = Number(entry.saleOrder);
              patch.saleOrder =
                Number.isFinite(n) && n > 0 ? Math.round(n) : null;
            }
            return updateProduct(id, patch);
          }
        )
      );
      updatedCount += resBatch.filter(Boolean).length;
    }

    res.json({ updatedCount });
  } catch (error) {
    console.error("[Admin POST /products/bulk-order]", error);
    res.status(500).json({ error: "Failed to save product display numbers." });
  }
});

router.post("/bulk-import/expand", async (req: Request, res: Response) => {
  try {
    const rawInput = String(req.body?.rawLinks ?? req.body?.rawInput ?? "").trim();
    if (!rawInput) {
      res.status(400).json({ error: "Kam se kam ek Flipkart product ya search link paste karein." });
      return;
    }
    const maxPerSearch = Math.min(50, Math.max(1, Math.round(Number(req.body?.maxPerSearch ?? 40))));
    const result = await expandFlipkartBulkInput(rawInput, maxPerSearch);
    res.json(result);
  } catch (error) {
    console.error("[Admin POST /bulk-import/expand]", error);
    res.status(500).json({
      error: error instanceof Error ? error.message : "Failed to expand Flipkart links.",
    });
  }
});

router.post("/bulk-import/process-batch", async (req: Request, res: Response) => {
  try {
    const urls = Array.isArray(req.body?.urls)
      ? req.body.urls.map(String).filter(Boolean).slice(0, 4)
      : [];
    if (urls.length === 0) {
      res.status(400).json({ error: "No product URLs in batch." });
      return;
    }
    const reviewsLimit = Math.min(25, Math.max(0, Math.round(Number(req.body?.reviewsLimit ?? 12))));
    const fetchVariants = req.body?.fetchVariants !== false;
    const preferredCategory = req.body?.preferredCategory
      ? String(req.body.preferredCategory)
      : "auto";

    const result = await processBulkFlipkartUrlList(urls, {
      reviewsLimit,
      fetchVariants,
      preferredCategory,
    });
    res.json(result);
  } catch (error) {
    console.error("[Admin POST /bulk-import/process-batch]", error);
    res.status(500).json({
      error: error instanceof Error ? error.message : "Failed to process batch.",
    });
  }
});

router.post("/bulk-import/process", async (req: Request, res: Response) => {
  try {
    const rawInput = String(req.body?.rawLinks ?? req.body?.rawInput ?? "").trim();
    if (!rawInput) {
      res.status(400).json({ error: "Kam se kam ek Flipkart product ya search link paste karein." });
      return;
    }
    const reviewsLimit = Math.min(25, Math.max(0, Math.round(Number(req.body?.reviewsLimit ?? 12))));
    const maxPerSearch = Math.min(40, Math.max(1, Math.round(Number(req.body?.maxPerSearch ?? 20))));
    const fetchVariants = req.body?.fetchVariants !== false;
    const preferredCategory = req.body?.preferredCategory
      ? String(req.body.preferredCategory)
      : "auto";

    const result = await processBulkFlipkartLinks({
      rawInput,
      reviewsLimit,
      maxPerSearch,
      fetchVariants,
      preferredCategory,
    });
    res.json(result);
  } catch (error) {
    console.error("[Admin POST /bulk-import/process]", error);
    res.status(500).json({
      error: error instanceof Error ? error.message : "Failed to process Flipkart links.",
    });
  }
});

router.post("/bulk-import/publish", async (req: Request, res: Response) => {
  try {
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    if (items.length === 0) {
      res.status(400).json({ error: "Publish karne ke liye kam se kam ek product select karein." });
      return;
    }
    const uploadToR2 = req.body?.uploadToR2 !== false;
    const result = await publishStagedBulkProducts(items, { uploadToR2 });
    emitAdminEvent({
      kind: "CATALOG",
      title: `Bulk Imported ${result.publishedCount} Product(s)`,
      detail: `${result.reviewsCreated} reviews • ${result.r2UploadedCount} R2 files`,
    });
    res.json(result);
  } catch (error) {
    console.error("[Admin POST /bulk-import/publish]", error);
    res.status(500).json({
      error: error instanceof Error ? error.message : "Failed to publish bulk products.",
    });
  }
});

router.post("/products/:id/telegram-post", async (req: Request, res: Response) => {
  try {
    const productId = String(req.params.id);
    const channelId = req.body?.channelId
      ? String(req.body.channelId)
      : undefined;
    const result = await postProductToTelegramChannel(productId, channelId);
    res.json(result);
  } catch (error) {
    console.error("[Admin POST /products/:id/telegram-post]", error);
    res.status(400).json({
      error:
        error instanceof Error
          ? error.message
          : "Telegram channel post failed.",
    });
  }
});

router.post(
  "/products/bulk-telegram-post",
  async (req: Request, res: Response) => {
    try {
      const rawIds = Array.isArray(req.body?.productIds)
        ? req.body.productIds
        : [];
      const productIds = rawIds
        .map((id: unknown) => String(id).trim())
        .filter(Boolean);
      if (productIds.length === 0) {
        res.status(400).json({ error: "Select at least one product." });
        return;
      }

      const channelId = req.body?.channelId
        ? String(req.body.channelId)
        : undefined;
      let postedCount = 0;
      let failedCount = 0;
      let lastError = "";

      for (let i = 0; i < productIds.length; i++) {
        try {
          await postProductToTelegramChannel(productIds[i], channelId);
          postedCount++;
        } catch (err) {
          failedCount++;
          lastError = err instanceof Error ? err.message : "Failed";
        }
        if (i < productIds.length - 1) {
          await new Promise((r) => setTimeout(r, 650));
        }
      }

      if (postedCount === 0 && failedCount > 0) {
        res.status(400).json({ error: lastError || "Telegram post failed." });
        return;
      }

      res.json({ postedCount, failedCount });
    } catch (error) {
      console.error("[Admin POST /products/bulk-telegram-post]", error);
      res.status(500).json({ error: "Bulk Telegram post failed." });
    }
  }
);

router.patch("/auto-delivery", async (req: Request, res: Response) => {
  try {
    const enabled = Boolean(req.body?.enabled);
    const autoDelivery = await setAutoDeliverySettings(enabled);
    invalidateAutoDueHint();
    res.json({ autoDelivery });
  } catch (error) {
    console.error("[Admin PATCH /auto-delivery]", error);
    res.status(500).json({ error: "Failed to update auto-delivery setting." });
  }
});

router.post("/auto-delivery/run-now", async (_req: Request, res: Response) => {
  try {
    const result = await processAutoOrderProgressions({ force: true });
    res.json(result);
  } catch (error) {
    console.error("[Admin POST /auto-delivery/run-now]", error);
    res.status(500).json({ error: "Failed to run auto-delivery check." });
  }
});

router.patch("/orders/:id/auto", async (req: Request, res: Response) => {
  try {
    const orderId = String(req.params.id);
    if (req.body?.advanceNow) {
      const advanced = await advanceOrderOneAutoStep(orderId);
      if (!advanced) {
        res.status(404).json({ error: "Order not found." });
        return;
      }
      res.json({ order: advanced });
      return;
    }

    const existing = await getOrderById(orderId);
    if (!existing) {
      res.status(404).json({ error: "Order not found." });
      return;
    }

    const nextEnabled =
      req.body?.enabled !== undefined
        ? Boolean(req.body.enabled)
        : existing.autoProgressEnabled !== false;

    const nextSchedule = req.body?.resetSchedule
      ? buildRandomAutoSchedule(existing.paidAt || existing.createdAt)
      : existing.autoSchedule ??
        buildRandomAutoSchedule(existing.paidAt || existing.createdAt);

    const saved = await saveOrder({
      ...existing,
      autoProgressEnabled: nextEnabled,
      autoSchedule: nextSchedule,
    });
    invalidateAutoDueHint();
    res.json({ order: saved });
  } catch (error) {
    console.error("[Admin PATCH /orders/:id/auto]", error);
    res
      .status(500)
      .json({ error: "Failed to update order auto-delivery settings." });
  }
});

router.patch("/orders/:id/tracking", async (req: Request, res: Response) => {
  try {
    const deliveryStatus = String(
      req.body?.deliveryStatus ?? "PROCESSING"
    ).toUpperCase() as DeliveryStatus;

    if (!VALID_DELIVERY_STATUSES.includes(deliveryStatus)) {
      res.status(400).json({
        error: `deliveryStatus must be one of: ${VALID_DELIVERY_STATUSES.join(", ")}`,
      });
      return;
    }

    const updated = await updateOrderTracking(String(req.params.id), {
      deliveryStatus,
      currentLocation: req.body?.currentLocation,
      trackingNumber: req.body?.trackingNumber,
      courierName: req.body?.courierName,
      note: req.body?.note,
    });

    if (!updated) {
      res.status(404).json({ error: "Order not found." });
      return;
    }

    emitAdminEvent({
      kind: "ORDER_TRACKING",
      title: `Order ${deliveryStatus}`,
      detail: `${updated.orderNumber} • ${updated.currentLocation || "Updated"}`,
      orderNumber: updated.orderNumber,
    });
    res.json({ order: updated });
  } catch (error) {
    console.error("[Admin PATCH /orders/:id/tracking]", error);
    res.status(500).json({ error: "Failed to update order tracking." });
  }
});

router.post("/orders/:id/reverify", async (req: Request, res: Response) => {
  try {
    const order = await getOrderById(String(req.params.id));
    if (!order) {
      res.status(404).json({ error: "Order not found." });
      return;
    }
    const count = await reconcilePendingGatewayOrders([order], {
      maxAgeMs: 365 * 24 * 60 * 60_000,
      limit: 1,
      markFailed: true,
    });
    const latest = (await getOrderById(order.id)) ?? order;
    res.json({
      verified: latest.status === "PAID" || count > 0,
      order: latest,
    });
  } catch (error) {
    console.error("[Admin POST /orders/:id/reverify]", error);
    res.status(500).json({ error: "Payment status check failed." });
  }
});

router.post("/orders/:id/approve-payment", async (req: Request, res: Response) => {
  try {
    const order = await getOrderById(String(req.params.id));
    if (!order) {
      res.status(404).json({ error: "Order not found." });
      return;
    }
    if (order.status === "PAID") {
      res.json({ verified: true, order });
      return;
    }

    const cleanUtr = String(req.body?.utr ?? "").trim().replace(/[^a-zA-Z0-9]/g, "");
    if (cleanUtr) {
      const dup = await findPaidOrderByUtr(cleanUtr, order.id);
      if (dup) {
        res.status(409).json({
          error: `UTR ${cleanUtr} pehle se Order ${dup.orderNumber} mein use ho chuka hai.`,
        });
        return;
      }
    }

    const note =
      String(req.body?.note ?? "").trim() ||
      (cleanUtr
        ? `Admin Verified & Approved (UTR: ${cleanUtr})`
        : "Admin Manually Approved Payment");

    const updated = await finalizePaidOrder(order, {
      paymentId: cleanUtr ? `adm_utr_${cleanUtr}` : `adm_${order.orderNumber}`,
      signature: "admin_approved",
      upiUtr: cleanUtr || order.upiUtr || null,
      note,
    });

    res.json({ verified: true, order: updated });
  } catch (error) {
    console.error("[Admin POST /orders/:id/approve-payment]", error);
    res.status(500).json({ error: "Failed to approve payment." });
  }
});

router.post("/orders/:id/reject-payment", async (req: Request, res: Response) => {
  try {
    const order = await getOrderById(String(req.params.id));
    if (!order) {
      res.status(404).json({ error: "Order not found." });
      return;
    }
    if (order.status === "PAID") {
      res.status(400).json({
        error: "Already PAID order ko reject nahi kar sakte — Refund tab use karein.",
      });
      return;
    }

    const reason = String(req.body?.reason ?? "").trim() || "Rejected by Admin";
    const nowIso = new Date().toISOString();
    const updated = {
      ...order,
      status: "FAILED" as const,
      cancelReason: reason,
      trackingHistory: [
        {
          status: order.deliveryStatus,
          location: `${getStoreMeta().brandName} Admin Desk`,
          note: `Payment rejected by Admin: ${reason}`,
          timestamp: nowIso,
        },
        ...(order.trackingHistory ?? []),
      ],
    };

    await saveOrder(updated);
    emitAdminEvent({
      kind: "PAYMENT_WEBHOOK",
      title: "Payment Rejected by Admin",
      detail: `${order.orderNumber} • ${reason}`,
      amount: order.payableNow,
      orderNumber: order.orderNumber,
    });
    res.json({ rejected: true, order: updated });
  } catch (error) {
    console.error("[Admin POST /orders/:id/reject-payment]", error);
    res.status(500).json({ error: "Failed to reject payment." });
  }
});

router.patch("/orders/:id/refund", async (req: Request, res: Response) => {
  try {
    const refundStatus = String(
      req.body?.refundStatus ?? "PROCESSING"
    ).toUpperCase() as RefundStatus;

    if (!VALID_REFUND_STATUSES.includes(refundStatus)) {
      res.status(400).json({
        error: `refundStatus must be one of: ${VALID_REFUND_STATUSES.join(", ")}`,
      });
      return;
    }

    const updated = await updateOrderRefundStatus(String(req.params.id), {
      refundStatus,
      refundAmount:
        req.body?.refundAmount !== undefined
          ? Number(req.body.refundAmount)
          : undefined,
      note: req.body?.note,
    });

    if (!updated) {
      res.status(404).json({ error: "Order not found." });
      return;
    }

    res.json({ order: updated });
  } catch (error) {
    console.error("[Admin PATCH /orders/:id/refund]", error);
    res.status(500).json({ error: "Failed to update refund status." });
  }
});

router.get("/users", async (_req: Request, res: Response) => {
  try {
    const users = await listAllUsers();
    res.json({ users });
  } catch (error) {
    console.error("[Admin GET /users]", error);
    res.status(500).json({ error: "Failed to fetch users." });
  }
});

router.patch("/users/:uid", async (req: Request, res: Response) => {
  try {
    const updated = await adminUpdateUser(String(req.params.uid), {
      displayName: req.body?.displayName,
      savedAddress: req.body?.savedAddress,
      clearCart: Boolean(req.body?.clearCart),
    });
    res.json({ user: updated });
  } catch (error) {
    console.error("[Admin PATCH /users/:uid]", error);
    res.status(500).json({ error: "Failed to update user." });
  }
});

router.delete("/users/:uid", async (req: Request, res: Response) => {
  try {
    const deleted = await adminDeleteUser(String(req.params.uid));
    res.json({ deleted });
  } catch (error) {
    console.error("[Admin DELETE /users/:uid]", error);
    res.status(500).json({ error: "Failed to delete user profile." });
  }
});

router.get("/reviews", async (req: Request, res: Response) => {
  try {
    const productId = req.query.productId
      ? String(req.query.productId)
      : undefined;
    const reviews = await listAllReviews(productId);
    res.json({ reviews });
  } catch (error) {
    console.error("[Admin GET /reviews]", error);
    res.status(500).json({ error: "Failed to fetch reviews." });
  }
});

router.patch("/reviews/:id", async (req: Request, res: Response) => {
  try {
    const updated = await adminUpdateReview(String(req.params.id), {
      author: req.body?.author,
      rating: req.body?.rating !== undefined ? Number(req.body.rating) : undefined,
      comment: req.body?.comment,
      verifiedPurchase:
        req.body?.verifiedPurchase !== undefined
          ? Boolean(req.body.verifiedPurchase)
          : undefined,
    });
    if (!updated) {
      res.status(404).json({ error: "Review not found." });
      return;
    }
    res.json({ review: updated });
  } catch (error) {
    console.error("[Admin PATCH /reviews/:id]", error);
    res.status(500).json({ error: "Failed to update review." });
  }
});

router.delete("/reviews/:id", async (req: Request, res: Response) => {
  try {
    const deleted = await adminDeleteReview(String(req.params.id));
    if (!deleted) {
      res.status(404).json({ error: "Review not found." });
      return;
    }
    res.json({ deleted: true });
  } catch (error) {
    console.error("[Admin DELETE /reviews/:id]", error);
    res.status(500).json({ error: "Failed to delete review." });
  }
});

router.post(
  "/affiliates/:uid/payouts/:requestId",
  async (req: Request, res: Response) => {
    try {
      const decision = String(req.body?.status ?? "").toUpperCase();
      if (decision !== "PAID" && decision !== "REJECTED") {
        res.status(400).json({ error: "status must be PAID or REJECTED." });
        return;
      }
      const updated = await resolveAffiliatePayoutRequest(
        String(req.params.uid),
        String(req.params.requestId),
        decision,
        {
          utr: req.body?.utr ? String(req.body.utr) : undefined,
          note: req.body?.note ? String(req.body.note) : undefined,
        }
      );
      if (!updated) {
        res.status(404).json({ error: "Affiliate or payout request not found." });
        return;
      }
      res.json({ affiliate: updated });
    } catch (error) {
      console.error("[Admin POST /affiliates payout]", error);
      res.status(500).json({ error: "Failed to process affiliate payout." });
    }
  }
);

router.patch("/affiliates/:uid", async (req: Request, res: Response) => {
  try {
    const result = await adminUpdateAffiliate(String(req.params.uid), {
      displayName: req.body?.displayName,
      channelName: req.body?.channelName,
      telegramHandle: req.body?.telegramHandle,
      code: req.body?.code,
      payoutUpiId: req.body?.payoutUpiId,
      commissionRatePercent:
        req.body?.commissionRatePercent !== undefined
          ? Number(req.body.commissionRatePercent)
          : undefined,
      isSuspended:
        req.body?.isSuspended !== undefined
          ? Boolean(req.body.isSuspended)
          : undefined,
    });
    if (result.error || !result.affiliate) {
      res.status(result.status || 400).json({ error: result.error || "Update failed." });
      return;
    }
    res.json({ affiliate: result.affiliate });
  } catch (error) {
    console.error("[Admin PATCH /affiliates/:uid]", error);
    res.status(500).json({ error: "Failed to update affiliate partner." });
  }
});

router.delete("/affiliates/:uid", async (req: Request, res: Response) => {
  try {
    const ok = await adminDeleteAffiliate(String(req.params.uid));
    if (!ok) {
      res.status(404).json({ error: "Affiliate partner not found." });
      return;
    }
    res.json({ deleted: true });
  } catch (error) {
    console.error("[Admin DELETE /affiliates/:uid]", error);
    res.status(500).json({ error: "Failed to delete affiliate partner." });
  }
});

export default router;
