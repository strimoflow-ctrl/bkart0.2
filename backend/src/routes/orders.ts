import crypto from "node:crypto";
import { Request, Response, Router } from "express";
import { getStoreMeta } from "../config/storeContext";
import {
  decrementStockForOrder,
  expireEndedWeeklySales,
  findPaidOrderByUtr,
  getOrderByGatewayRef,
  getOrderById,
  getOrderByNumber,
  getProductByIdOrSlug,
  listOrders,
  saveOrder,
  saveUserAddress,
  saveUserCart,
  updateOrderTracking,
} from "../services/dataStore";
import {
  AuthenticatedRequest,
  requireAdminKey,
  requireFirebaseAuth,
} from "../middleware/auth";
import {
  orderActionRateLimit,
  paymentVerifyRateLimit,
} from "../middleware/security";
import {
  getAffiliateByCode,
  DEFAULT_AFFILIATE_RATE,
} from "../services/affiliates";
import { computeProductSaleState } from "../services/saleAutomation";
import { emitAdminEvent } from "../services/adminLiveHub";
import { buildRandomAutoSchedule, invalidateAutoDueHint } from "../services/orderAutomation";
import {
  createLpayPayinOrder,
  queryLpayOrderStatus,
  shouldUseLpay,
} from "../services/lpay";
import {
  CustomerAddress,
  DeliveryStatus,
  Order,
  OrderItemInput,
  OrderItemSnapshot,
  PaymentMode,
} from "../types";

const router = Router();

export async function finalizePaidOrder(
  order: Order,
  details: {
    paymentId: string;
    signature: string;
    upiUtr?: string | null;
    note: string;
    actor?: { uid: string; email: string | null; displayName: string | null };
  }
): Promise<Order> {
  if (order.status === "PAID") return order;

  const paidAt = new Date().toISOString();
  const brand = getStoreMeta().brandName;
  const updated: Order = {
    ...order,
    status: "PAID",
    upiUtr: details.upiUtr ?? order.upiUtr ?? null,
    razorpayPaymentId: details.paymentId,
    razorpaySignature: details.signature,
    paidAt,
    affiliateStatus: order.affiliateUid ? "EARNED" : order.affiliateStatus ?? "NONE",
    autoProgressEnabled: order.autoProgressEnabled ?? true,
    autoSchedule: order.autoSchedule ?? buildRandomAutoSchedule(paidAt),
    currentLocation: `${brand} Warehouse (Ready to Pack)`,
    trackingHistory: [
      {
        status: "PROCESSING",
        location: `${brand} Warehouse`,
        note: details.note,
        timestamp: paidAt,
      },
      ...(order.trackingHistory ?? []),
    ],
  };

  invalidateAutoDueHint();

  const tasks: Promise<unknown>[] = [
    saveOrder(updated),
    decrementStockForOrder(updated),
  ];
  if (updated.checkoutSource !== "buy_now" && (details.actor?.uid || updated.userId)) {
    tasks.push(
      saveUserCart({
        uid: details.actor?.uid || updated.userId!,
        email: details.actor?.email ?? updated.userEmail ?? null,
        displayName:
          details.actor?.displayName ?? updated.address?.fullName ?? null,
        items: [],
      })
    );
  }
  await Promise.all(tasks);

  emitAdminEvent({
    kind: "PAYMENT_PAID",
    title: "Payment Confirmed (PAID)",
    detail: `${updated.address?.fullName || "Customer"} (${updated.address?.city || "India"}) • ${updated.paymentMode === "COD_PARTIAL" ? "COD Advance" : "Full Online"}`,
    amount: updated.payableNow || updated.totalAmount,
    orderNumber: updated.orderNumber,
  });

  return updated;
}

export async function reconcilePendingGatewayOrders(
  orders: Order[],
  options?: { maxAgeMs?: number; limit?: number; markFailed?: boolean }
): Promise<number> {
  if (!shouldUseLpay()) return 0;

  const maxAgeMs = options?.maxAgeMs ?? 48 * 60 * 60_000;
  const limit = options?.limit ?? 25;
  const now = Date.now();

  const candidates = orders
    .filter((o) => {
      if (o.status !== "CREATED" || o.demoMode) return false;
      if (o.paymentProvider !== "lpay" || !o.razorpayOrderId) return false;
      const createdMs = new Date(o.createdAt).getTime();
      return Number.isFinite(createdMs) && now - createdMs <= maxAgeMs;
    })
    .sort(
      (a, b) =>
        (new Date(b.createdAt).getTime() || 0) -
        (new Date(a.createdAt).getTime() || 0)
    )
    .slice(0, limit);

  if (candidates.length === 0) return 0;

  let confirmedCount = 0;
  const storeMeta = getStoreMeta();
  const CONCURRENCY = 6;

  for (let i = 0; i < candidates.length; i += CONCURRENCY) {
    const batch = candidates.slice(i, i + CONCURRENCY);
    await Promise.all(
      batch.map(async (order) => {
        if (order.status === "PAID") return;
        try {
          const gw = await queryLpayOrderStatus(order.razorpayOrderId, {
            cashierUrl: order.cashierUrl,
          });
          if (gw.isPaid) {
            if (
              gw.amount > 0 &&
              Math.abs(gw.amount - order.payableNow) > 0.5
            ) {
              return;
            }
            if (gw.utr) {
              const dup = await findPaidOrderByUtr(gw.utr, order.id);
              if (dup) return;
            }
            await finalizePaidOrder(order, {
              paymentId: gw.utr
                ? `lpay_utr_${gw.utr}`
                : order.razorpayOrderId || `lpay_${order.orderNumber}`,
              signature: "lpay_reconciled",
              upiUtr: gw.utr,
              note: gw.utr
                ? `LPAY Auto-Verified (UTR: ${gw.utr}) • ${order.siteTag || storeMeta.siteTag}`
                : `LPAY Auto-Verified • ${order.siteTag || storeMeta.siteTag}`,
            });
            confirmedCount += 1;
          } else if (options?.markFailed && gw.isFailed) {
            const failedOrder: Order = {
              ...order,
              status: "FAILED",
              cancelReason: `LPAY status: ${gw.status}`,
            };
            await saveOrder(failedOrder);
          }
        } catch {
          // Ignore transient LPAY poll failures
        }
      })
    );
  }

  return confirmedCount;
}

async function handleCreateOrder(
  req: AuthenticatedRequest,
  res: Response
): Promise<void> {
  try {
    await expireEndedWeeklySales();

    const storeMeta = getStoreMeta();
    const itemsInput = (req.body?.items ?? []) as OrderItemInput[];
    const address = req.body?.address as CustomerAddress | undefined;
    const paymentMode: PaymentMode =
      req.body?.paymentMode === "COD_PARTIAL" ? "COD_PARTIAL" : "ONLINE_FULL";
    const checkoutSource: "cart" | "buy_now" =
      req.body?.checkoutSource === "buy_now" ? "buy_now" : "cart";
    const rawReferralCode = String(req.body?.referralCode ?? "").trim();

    if (!Array.isArray(itemsInput) || itemsInput.length === 0) {
      res.status(400).json({ error: "Cart is empty." });
      return;
    }

    if (
      !address ||
      !address.fullName?.trim() ||
      !address.phone?.trim() ||
      !address.addressLine1?.trim() ||
      !address.city?.trim() ||
      !address.state?.trim() ||
      !address.pincode?.trim()
    ) {
      res.status(400).json({ error: "Complete delivery address is required." });
      return;
    }

    const nowMs = Date.now();
    const snapshots: OrderItemSnapshot[] = [];
    let mrpTotal = 0;
    let subtotal = 0;

    for (const item of itemsInput) {
      const qty = Math.max(1, Math.round(Number(item.quantity) || 1));
      const product = await getProductByIdOrSlug(item.productId);
      if (!product) {
        res.status(404).json({ error: `Product not found: ${item.productId}` });
        return;
      }
      if (product.stock < qty) {
        res.status(400).json({
          error: `Only ${product.stock} unit(s) left for ${product.name}`,
        });
        return;
      }

      const state = computeProductSaleState(product, nowMs);
      const lineTotal = state.effectivePrice * qty;
      mrpTotal += state.mrp * qty;
      subtotal += lineTotal;

      snapshots.push({
        productId: state.id,
        name: state.name,
        image: state.images[0] ?? "",
        quantity: qty,
        ...(item.selectedSize ? { selectedSize: item.selectedSize } : {}),
        ...(item.selectedColor ? { selectedColor: item.selectedColor } : {}),
        unitPrice: state.effectivePrice,
        mrp: state.mrp,
        wasOnSale: state.isSaleActive,
        lineTotal,
      });
    }

    const shippingFee = 0;
    // B Kart gives 20% Online Discount vs flat Rs. 108 COD advance
    const onlineDiscount =
      paymentMode === "ONLINE_FULL" ? Math.round(subtotal * 0.2) : 0;
    const totalAmount = Math.max(1, subtotal - onlineDiscount + shippingFee);
    // Flat Rs. 108 COD booking advance on B Kart
    const COD_FLAT_ADVANCE = 108;
    const rawCodAdvance = Math.max(1, Math.min(totalAmount, COD_FLAT_ADVANCE));
    const payableNow =
      paymentMode === "ONLINE_FULL" ? totalAmount : rawCodAdvance;
    const codRemaining =
      paymentMode === "COD_PARTIAL"
        ? Math.max(0, totalAmount - payableNow)
        : 0;
    const totalSavings = Math.max(0, mrpTotal - subtotal) + onlineDiscount;

    // Silent Link-Only Affiliate Attribution (30% commission on paid orders, anti-self-referral check)
    let matchedAffiliate = rawReferralCode
      ? await getAffiliateByCode(rawReferralCode).catch(() => null)
      : null;
    if (matchedAffiliate) {
      const buyerEmail = req.user!.email?.toLowerCase();
      const affEmail = matchedAffiliate.email?.toLowerCase();
      if (
        matchedAffiliate.uid === req.user!.uid ||
        (buyerEmail && affEmail && buyerEmail === affEmail)
      ) {
        matchedAffiliate = null;
      }
    }
    const affiliateRate = matchedAffiliate
      ? matchedAffiliate.commissionRate || DEFAULT_AFFILIATE_RATE
      : 0;
    const affiliateCommissionAmount = matchedAffiliate
      ? Math.round(payableNow * affiliateRate)
      : 0;

    const orderId = `ord_${crypto.randomUUID().slice(0, 10)}`;
    const orderNumber = `${storeMeta.orderPrefix}-${Math.floor(100000 + Math.random() * 900000)}`;

    let paymentProvider: "lpay" | "demo" = "demo";
    let gatewayOrderId = `upi_${crypto.randomBytes(6).toString("hex")}`;
    let gatewayMerchantOrderNo: string | null = null;
    let cashierUrl: string | null = null;
    let extractedUpiUri: string | null = null;
    let extractedQrImage: string | null = null;
    let allocatedUpi: string | null = null;
    let demoMode = true;

    const useLpay = shouldUseLpay();

    if (useLpay) {
      if (payableNow < 100) {
        res.status(400).json({
          error:
            "Online UPI payment minimum ₹100 se start hota hai. Kripya ₹100 ya zyada ka order karein.",
        });
        return;
      }
      if (payableNow > 50000) {
        res.status(400).json({
          error: "Maximum online UPI payment limit ₹50,000 per order hai.",
        });
        return;
      }

      const backendHost = req.get("host");
      const backendBase = (
        process.env.BACKEND_PUBLIC_URL?.trim() ||
        (backendHost ? `${req.protocol}://${backendHost}` : "http://127.0.0.1:5000")
      ).replace(/\/+$/, "");

      const lpOrder = await createLpayPayinOrder({
        orderNumber,
        amount: payableNow,
        callbackUrl: `${backendBase}${storeMeta.apiPrefix}/orders/lpay-webhook`,
      });

      paymentProvider = "lpay";
      gatewayOrderId = lpOrder.platformOrderId;
      gatewayMerchantOrderNo = lpOrder.merchantOrderNo;
      cashierUrl = lpOrder.checkoutUrl;
      extractedUpiUri = lpOrder.upiIntent;
      extractedQrImage = lpOrder.qrUrl;
      allocatedUpi = lpOrder.allocatedUpi;
      demoMode = false;
    }

    const order: Order = {
      id: orderId,
      orderNumber,
      userId: req.user!.uid,
      userEmail: req.user!.email,
      items: snapshots,
      address,
      mrpTotal,
      subtotal,
      shippingFee,
      onlineDiscount,
      totalAmount,
      payableNow,
      codRemaining,
      totalSavings,
      paymentMode,
      checkoutSource,
      paymentProvider,
      siteTag: storeMeta.siteTag,
      gatewayMerchantOrderNo,
      razorpayOrderId: gatewayOrderId,
      razorpayPaymentId: null,
      razorpaySignature: null,
      cashierUrl,
      demoMode,
      status: "CREATED",
      deliveryStatus: "PROCESSING",
      currentLocation: "Order Initiated",
      ...(matchedAffiliate
        ? {
            referralCode: matchedAffiliate.code,
            affiliateUid: matchedAffiliate.uid,
            affiliateCommissionRate: affiliateRate,
            affiliateCommissionAmount,
            affiliateStatus: "PENDING_PAYMENT" as const,
          }
        : { affiliateStatus: "NONE" as const }),
      trackingHistory: [
        {
          status: "PROCESSING",
          location: `${storeMeta.brandName} Order Desk`,
          note: "Order created and awaiting payment",
          timestamp: new Date(nowMs).toISOString(),
        },
      ],
      createdAt: new Date(nowMs).toISOString(),
      paidAt: null,
      deliveredAt: null,
    };

    await saveOrder(order);
    emitAdminEvent({
      kind: "PAYMENT_INIT",
      title: `Checkout Started (${paymentMode === "COD_PARTIAL" ? "COD ₹108" : "Online"})`,
      detail: `${address.fullName} (${address.city})`,
      amount: payableNow,
      orderNumber,
    });
    // Persist address asynchronously so order creation returns immediately
    void saveUserAddress({
      uid: req.user!.uid,
      email: req.user!.email,
      displayName: req.user!.displayName,
      address,
    }).catch(() => {});

    const upiId = process.env.STORE_UPI_ID?.trim() || storeMeta.upiId;
    const payeeName = process.env.STORE_UPI_NAME?.trim() || storeMeta.upiName;
    const numericNote = orderNumber.replace(/\D/g, "") || orderNumber;
    const upiUri = `upi://pay?pa=${encodeURIComponent(
      upiId
    )}&pn=${encodeURIComponent(payeeName)}&am=${payableNow.toFixed(
      2
    )}&cu=INR&tn=${encodeURIComponent(numericNote)}`;

    const resolvedUpiUri = extractedUpiUri || (demoMode ? upiUri : null);

    res.status(201).json({
      orderId: order.id,
      orderNumber: order.orderNumber,
      siteTag: order.siteTag,
      gatewayMerchantOrderNo: order.gatewayMerchantOrderNo,
      razorpayOrderId: order.razorpayOrderId,
      razorpayKeyId: null,
      cashierUrl,
      qrImageDataUrl: extractedQrImage,
      paymentProvider,
      amountPaise: payableNow * 100,
      currency: "INR",
      demoMode,
      paymentMode,
      upiIntent: resolvedUpiUri
        ? {
            upiId: demoMode ? upiId : allocatedUpi || "",
            payeeName,
            amount: payableNow,
            note: numericNote,
            upiUri: resolvedUpiUri,
          }
        : null,
      summary: {
        mrpTotal,
        subtotal,
        shippingFee,
        onlineDiscount,
        totalAmount,
        payableNow,
        codRemaining,
        totalSavings,
      },
    });
  } catch (error) {
    console.error("[Orders POST /create-order]", error);
    const msg =
      error instanceof Error && error.message
        ? error.message
        : "Failed to create payment order";
    res.status(500).json({ error: msg });
  }
}

router.post("/create-order", orderActionRateLimit, requireFirebaseAuth, handleCreateOrder);
router.post("/create-razorpay-order", orderActionRateLimit, requireFirebaseAuth, handleCreateOrder);

router.post(
  "/verify-payment",
  paymentVerifyRateLimit,
  requireFirebaseAuth,
  async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { orderId, orderNumber, utr } = req.body ?? {};

    if (!orderId && !orderNumber) {
      res.status(400).json({ error: "orderId or orderNumber is required." });
      return;
    }

    const order = orderId
      ? await getOrderById(String(orderId))
      : await getOrderByNumber(String(orderNumber));
    if (!order) {
      res.status(404).json({ error: "Order not found." });
      return;
    }

    if (order.userId && order.userId !== req.user!.uid) {
      res.status(403).json({ error: "Not authorized for this order." });
      return;
    }

    if (order.status === "PAID") {
      res.json({ verified: true, order });
      return;
    }

    if (order.status === "FAILED") {
      res.json({ verified: false, failed: true, status: "FAILED", order });
      return;
    }

    if (order.paymentProvider === "lpay" && !order.demoMode) {
      try {
        const gw = await queryLpayOrderStatus(order.razorpayOrderId, {
          cashierUrl: order.cashierUrl,
          bypassCache: true,
        });
        if (gw.isPaid) {
          if (gw.amount > 0 && Math.abs(gw.amount - order.payableNow) > 0.5) {
            res.status(400).json({ error: "Payment amount mismatch." });
            return;
          }
          if (gw.utr) {
            const dup = await findPaidOrderByUtr(gw.utr, order.id);
            if (dup) {
              res.status(409).json({ error: "Duplicate transaction reference." });
              return;
            }
          }
          const updated = await finalizePaidOrder(order, {
            paymentId: gw.utr
              ? `lpay_utr_${gw.utr}`
              : order.razorpayOrderId || `lpay_${order.orderNumber}`,
            signature: "lpay_verified",
            upiUtr: gw.utr,
            note: gw.utr
              ? `LPAY UPI Confirmed (UTR: ${gw.utr}) — queued for packing`
              : "LPAY payment confirmed — queued for packing",
            actor: {
              uid: req.user!.uid,
              email: req.user!.email,
              displayName: req.user!.displayName,
            },
          });
          res.json({ verified: true, order: updated });
          return;
        }
        if (gw.isFailed && order.status === "CREATED") {
          const failedOrder: Order = {
            ...order,
            status: "FAILED",
            cancelReason: `LPAY status: ${gw.status}`,
          };
          await saveOrder(failedOrder);
          res.json({ verified: false, failed: true, status: "FAILED", order: failedOrder });
          return;
        }
      } catch {
        // Fallback cleanly to pending if gateway poll temporarily times out
      }

      res.json({
        verified: false,
        pending: true,
        status: order.status,
        order,
      });
      return;
    }

    if (!order.demoMode) {
      res.status(400).json({
        error: "Live gateway verification is required before confirming this order.",
      });
      return;
    }

    const cleanUtr =
      typeof utr === "string" ? utr.trim().replace(/[^a-zA-Z0-9]/g, "") : "";
    if (typeof utr === "string" && utr.trim()) {
      if (cleanUtr.length < 8 || cleanUtr.length > 24) {
        res.status(400).json({
          error: "Valid 12-digit UPI UTR / Transaction Reference ID enter karein.",
        });
        return;
      }
    }

    const updated = await finalizePaidOrder(order, {
      paymentId: cleanUtr
        ? `upi_utr_${cleanUtr}`
        : `pay_demo_${crypto.randomBytes(5).toString("hex")}`,
      signature: cleanUtr ? "upi_utr_test" : "demo_verified",
      upiUtr: cleanUtr || null,
      note: cleanUtr
        ? `UPI Payment received (UTR: ${cleanUtr}) — order queued for packing`
        : "Payment confirmed — order queued for packing",
      actor: {
        uid: req.user!.uid,
        email: req.user!.email,
        displayName: req.user!.displayName,
      },
    });

    res.json({ verified: true, order: updated });
  } catch (error) {
    console.error("[Orders POST /verify-payment]", error);
    res.status(500).json({ error: "Payment verification failed" });
  }
});

// Server-to-Server IPN Webhook for LPAY Payin Callbacks (must reply HTTP 200 "SUCCESS")
async function handleLpayWebhook(req: Request, res: Response): Promise<void> {
  try {
    const storeMeta = getStoreMeta();
    const rawBody =
      req.body && typeof req.body === "object" && Object.keys(req.body).length > 0
        ? (req.body as Record<string, unknown>)
        : ((req.query ?? {}) as Record<string, unknown>);
    const payload =
      rawBody.data && typeof rawBody.data === "object" && !Array.isArray(rawBody.data)
        ? (rawBody.data as Record<string, unknown>)
        : rawBody;

    const platformOrderNo = String(
      payload.platform_order_no ?? payload.order_id ?? ""
    ).trim();
    const merchantOrderNo = String(
      payload.merchant_order_no ?? payload.order_no ?? ""
    ).trim();

    console.log("[LPAY Webhook] Received:", {
      method: req.method,
      platformOrderNo,
      merchantOrderNo,
      code: payload.code,
      status: payload.status,
      amount: payload.amount,
      utr: payload.utr,
    });

    if (!platformOrderNo && !merchantOrderNo) {
      res.status(400).type("text/plain").send("MISSING_ORDER");
      return;
    }

    let order = platformOrderNo
      ? await getOrderByGatewayRef(platformOrderNo)
      : null;
    if (!order && merchantOrderNo) {
      order = await getOrderByGatewayRef(merchantOrderNo);
    }
    if (!order) {
      res.status(404).type("text/plain").send("ORDER_NOT_FOUND");
      return;
    }

    // Strict per-store isolation: ensure tagged merchant_order_no belongs to this store tag
    const expectedTag = (order.siteTag || storeMeta.siteTag).toUpperCase();
    if (
      merchantOrderNo &&
      merchantOrderNo.includes("_") &&
      !merchantOrderNo.toUpperCase().startsWith(`${expectedTag}_`) &&
      !merchantOrderNo.toUpperCase().startsWith("PAYIN_")
    ) {
      res.status(403).type("text/plain").send("STORE_TAG_MISMATCH");
      return;
    }

    const codeProvided = payload.code !== undefined && payload.code !== null && String(payload.code) !== "";
    const codeNum = Number(payload.code ?? 0);
    const statusLower = String(payload.status ?? "").trim().toLowerCase();
    const statusPaid =
      statusLower === "success" ||
      statusLower === "paid" ||
      statusLower === "completed" ||
      statusLower === "settled" ||
      statusLower === "1";
    const isFailed =
      statusLower === "failed" ||
      statusLower === "failure" ||
      statusLower === "rejected" ||
      statusLower === "cancelled" ||
      statusLower === "expired";
    const isPaid =
      !isFailed &&
      ((statusPaid && (!codeProvided || codeNum === 1 || codeNum === 200 || codeNum === 0)) ||
        (!statusLower && (codeNum === 1 || codeNum === 200)));

    if (isPaid) {
      if (order.status === "PAID") {
        res.status(200).type("text/plain").send("SUCCESS");
        return;
      }

      const incomingAmount = Number(payload.amount ?? 0);
      if (
        Number.isFinite(incomingAmount) &&
        incomingAmount > 0 &&
        Math.abs(incomingAmount - order.payableNow) > 0.5
      ) {
        console.warn("[LPAY Webhook] Amount mismatch:", {
          orderNumber: order.orderNumber,
          expected: order.payableNow,
          got: incomingAmount,
        });
        res.status(400).type("text/plain").send("AMOUNT_MISMATCH");
        return;
      }

      const finalUtr = payload.utr ? String(payload.utr).trim() : null;
      if (finalUtr) {
        const duplicate = await findPaidOrderByUtr(finalUtr, order.id);
        if (duplicate) {
          console.warn("[LPAY Webhook] Duplicate UTR blocked:", finalUtr);
          res.status(409).type("text/plain").send("DUPLICATE_UTR");
          return;
        }
      }

      await finalizePaidOrder(order, {
        paymentId: finalUtr
          ? `lpay_utr_${finalUtr}`
          : platformOrderNo || `lpay_${order.orderNumber}`,
        signature: "lpay_ipn_verified",
        upiUtr: finalUtr,
        note: finalUtr
          ? `LPAY UPI Verified (UTR: ${finalUtr}) • ${order.siteTag || storeMeta.siteTag}`
          : `LPAY Payment Verified • ${order.siteTag || storeMeta.siteTag}`,
      });

      emitAdminEvent({
        kind: "PAYMENT_WEBHOOK",
        title: "LPAY Webhook Verified",
        detail: `${order.siteTag || storeMeta.siteTag}${finalUtr ? ` • UTR: ${finalUtr}` : ""}`,
        amount: order.payableNow,
        orderNumber: order.orderNumber,
      });
    } else if (isFailed && order.status === "CREATED") {
      const nowIso = new Date().toISOString();
      const failedOrder: Order = {
        ...order,
        status: "FAILED",
        cancelReason: `LPAY status: ${statusLower || "failed"}`,
        trackingHistory: [
          {
            status: "PROCESSING",
            location: "LPAY Gateway",
            note: `Payment ${statusLower || "failed"} at LPAY`,
            timestamp: nowIso,
          },
          ...(order.trackingHistory ?? []),
        ],
      };
      await saveOrder(failedOrder);
      emitAdminEvent({
        kind: "PAYMENT_WEBHOOK",
        title: "LPAY Payment Failed",
        detail: `${order.orderNumber} (${statusLower || "failed"})`,
        amount: order.payableNow,
        orderNumber: order.orderNumber,
      });
    }

    res.status(200).type("text/plain").send("SUCCESS");
  } catch (error) {
    console.error("[Orders /lpay-webhook]", error);
    res.status(500).type("text/plain").send("ERROR");
  }
}

router.post("/lpay-webhook", handleLpayWebhook);
router.get("/lpay-webhook", handleLpayWebhook);

router.patch(
  "/:id/delivery-status",
  requireAdminKey,
  async (req: Request, res: Response) => {
    try {
      const status = String(req.body?.deliveryStatus ?? "").toUpperCase() as DeliveryStatus;
      const allowed: DeliveryStatus[] = [
        "PROCESSING",
        "PACKED",
        "DISPATCHED",
        "SHIPPED",
        "IN_TRANSIT",
        "OUT_FOR_DELIVERY",
        "DELIVERED",
        "CANCELLED",
      ];
      if (!allowed.includes(status)) {
        res.status(400).json({
          error: `deliveryStatus must be one of: ${allowed.join(", ")}.`,
        });
        return;
      }

      const updated = await updateOrderTracking(String(req.params.id), {
        deliveryStatus: status,
        currentLocation: req.body?.currentLocation,
        trackingNumber: req.body?.trackingNumber,
        courierName: req.body?.courierName,
        note: req.body?.note,
      });
      if (!updated) {
        res.status(404).json({ error: "Order not found." });
        return;
      }

      res.json({ order: updated });
    } catch (error) {
      console.error("[Orders PATCH /:id/delivery-status]", error);
      res.status(500).json({ error: "Failed to update delivery status" });
    }
  }
);

router.get("/", requireAdminKey, async (_req: Request, res: Response) => {
  try {
    const allOrders = await listOrders();
    const orders = allOrders.filter((o) => o.status === "PAID");
    res.json({ orders });
  } catch (error) {
    console.error("[Orders GET /]", error);
    res.status(500).json({ error: "Failed to fetch orders" });
  }
});

export default router;
