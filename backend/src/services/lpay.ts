import { getStoreMeta } from "../config/storeContext";

const LPAY_TIMEOUT_MS = 15_000;

export function getLpayConfig(): {
  merchantId: string | null;
  apiKey: string | null;
  baseUrl: string;
  siteTag: string;
} {
  const merchantId = process.env.LPAY_MERCHANT_ID?.trim() || null;
  const apiKey = process.env.LPAY_API_KEY?.trim() || null;
  const baseUrl = (
    process.env.LPAY_BASE_URL?.trim() || "https://api.lpay.cam"
  ).replace(/\/+$/, "");
  const siteTag = getStoreMeta().siteTag;
  return { merchantId, apiKey, baseUrl, siteTag };
}

export function isLpayConfigured(): boolean {
  const { merchantId, apiKey } = getLpayConfig();
  return Boolean(merchantId && apiKey);
}

export function shouldUseLpay(): boolean {
  const explicit = process.env.PAYMENT_PROVIDER?.trim().toLowerCase();
  if (explicit === "demo") return false;
  if (explicit && explicit !== "lpay") return false;
  return isLpayConfigured();
}

/**
 * Prefixes every order sent to LPAY with the store's env tag (e.g. CRYVEX_BK-123456)
 * so multiple storefronts sharing one LPAY account are cleanly identifiable.
 */
export function buildLpayMerchantOrderNo(orderNumber: string): string {
  const { siteTag } = getLpayConfig();
  const cleanOrderNo = orderNumber.trim();
  if (cleanOrderNo.toUpperCase().startsWith(`${siteTag}_`)) {
    return cleanOrderNo;
  }
  return `${siteTag}_${cleanOrderNo}`;
}

export interface LpayCreateResult {
  platformOrderId: string;
  merchantOrderNo: string;
  paymentUrl: string;
  checkoutUrl: string;
  upiIntent: string | null;
  qrUrl: string | null;
  allocatedUpi: string | null;
  allocatedUpiName: string | null;
  amount: number;
}

export async function createLpayPayinOrder(input: {
  orderNumber: string;
  amount: number;
  callbackUrl: string;
}): Promise<LpayCreateResult> {
  const { merchantId, apiKey, baseUrl } = getLpayConfig();
  if (!merchantId || !apiKey) {
    throw new Error(
      "LPAY_MERCHANT_ID and LPAY_API_KEY must be configured on backend."
    );
  }

  const merchantOrderNo = buildLpayMerchantOrderNo(input.orderNumber);
  const roundedAmount = Math.round(input.amount);

  const res = await fetch(`${baseUrl}/api/v2/pay/in`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      merchant_id: merchantId,
      api_key: apiKey,
      order_no: merchantOrderNo,
      amount: String(roundedAmount),
      callback_url: input.callbackUrl,
    }),
    signal: AbortSignal.timeout(LPAY_TIMEOUT_MS),
  });

  const json = (await res.json().catch(() => ({}))) as {
    code?: number;
    status?: string | boolean;
    message?: string;
    msg?: string;
    order_id?: string;
    payment_url?: string;
    checkout_url?: string;
    upi_intent?: string;
    qr_url?: string;
    allocated_upi?: string;
    allocated_upi_name?: string;
    payable_amount?: number | string;
    amount?: number | string;
    data?: {
      order_no?: string;
      merchant_order_no?: string;
      pay_url?: string;
      payment_url?: string;
      checkout_url?: string;
      upi_intent?: string;
      qr_url?: string;
      allocated_upi?: string;
      payable_amount?: number | string;
      amount?: number | string;
    };
  };

  const data = json.data || {};
  const statusStr = String(json.status ?? "").toLowerCase();
  const isOk =
    res.ok &&
    (statusStr === "success" || statusStr === "true" || json.code === 200 || json.code === 1);

  const platformOrderId = String(json.order_id || data.order_no || "").trim();
  const paymentUrl = String(
    json.payment_url || data.payment_url || data.pay_url || ""
  ).trim();
  const checkoutUrl = String(
    json.checkout_url || data.checkout_url || paymentUrl || ""
  ).trim();
  const upiIntent =
    String(json.upi_intent || data.upi_intent || "").trim() || null;

  if (!isOk || (!checkoutUrl && !paymentUrl && !upiIntent) || !platformOrderId) {
    throw new Error(
      json.message ||
        json.msg ||
        `LPAY create payin failed (HTTP ${res.status})`
    );
  }

  return {
    platformOrderId,
    merchantOrderNo,
    paymentUrl: paymentUrl || checkoutUrl,
    checkoutUrl: checkoutUrl || paymentUrl,
    upiIntent,
    qrUrl: String(json.qr_url || data.qr_url || "").trim() || null,
    allocatedUpi:
      String(json.allocated_upi || data.allocated_upi || "").trim() || null,
    allocatedUpiName:
      String(json.allocated_upi_name || "").trim() || null,
    amount: Number(json.payable_amount ?? json.amount ?? roundedAmount),
  };
}

export interface LpayOrderStatusResult {
  found: boolean;
  isPaid: boolean;
  isFailed: boolean;
  isProcessing: boolean;
  status: string;
  amount: number;
  utr: string | null;
  settledAt: string | null;
}

const LPAY_POLL_CACHE_TTL_MS = 4_000;
const lpayPollCache = new Map<
  string,
  { data: LpayOrderStatusResult; expiresAt: number }
>();

function resolveLpayCheckoutOrigin(cashierUrl?: string | null): string {
  const configured = process.env.LPAY_CHECKOUT_ORIGIN?.trim();
  if (configured) return configured.replace(/\/+$/, "");
  if (cashierUrl) {
    try {
      return new URL(cashierUrl).origin;
    } catch {
      // ignore invalid URL
    }
  }
  return "https://checkout.lpay.cam";
}

export async function queryLpayOrderStatus(
  platformOrderId: string,
  options?: { cashierUrl?: string | null; bypassCache?: boolean }
): Promise<LpayOrderStatusResult> {
  const cleanId = String(platformOrderId || "").trim();
  if (!cleanId) {
    return {
      found: false,
      isPaid: false,
      isFailed: false,
      isProcessing: false,
      status: "missing",
      amount: 0,
      utr: null,
      settledAt: null,
    };
  }

  const now = Date.now();
  const cached = lpayPollCache.get(cleanId);
  if (!options?.bypassCache && cached && cached.expiresAt > now) {
    return cached.data;
  }

  const origin = resolveLpayCheckoutOrigin(options?.cashierUrl);
  const url = `${origin}/api/v1/order/${encodeURIComponent(cleanId)}?poll=true`;
  const res = await fetch(url, {
    method: "GET",
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(LPAY_TIMEOUT_MS),
  });

  if (!res.ok) {
    throw new Error(`LPAY poll failed (HTTP ${res.status}) for ${cleanId}`);
  }

  const json = (await res.json().catch(() => ({}))) as {
    status?: string;
    order_status?: string;
    amount?: number | string;
    payable_amount?: number | string;
    utr?: string | null;
    settled_at?: string | null;
    order?: {
      status?: string;
      order_status?: string;
      amount?: number | string;
      payable_amount?: number | string;
      utr?: string | null;
      settled_at?: string | null;
    };
  };

  const ord = json.order || json;
  const rawStatus = String(
    ord.order_status ?? ord.status ?? json.order_status ?? ""
  )
    .trim()
    .toLowerCase();
  const settledAt =
    typeof ord.settled_at === "string" && ord.settled_at.trim()
      ? ord.settled_at.trim()
      : null;
  const utrRaw = ord.utr ?? json.utr;
  const utr =
    typeof utrRaw === "string" && utrRaw.trim() ? utrRaw.trim() : null;
  const amount = Number(ord.payable_amount ?? ord.amount ?? 0);

  const isFailed = [
    "failed",
    "failure",
    "rejected",
    "cancelled",
    "canceled",
  ].includes(rawStatus);
  const isPaid =
    !isFailed &&
    (["paid", "success", "completed", "settled", "1"].includes(rawStatus) ||
      Boolean(settledAt));
  const isProcessing = !isPaid && !isFailed && rawStatus === "processing";

  const result: LpayOrderStatusResult = {
    found: Boolean(rawStatus || ord.amount || json.status === "success"),
    isPaid,
    isFailed,
    isProcessing,
    status: rawStatus || "pending",
    amount: Number.isFinite(amount) ? amount : 0,
    utr,
    settledAt,
  };

  lpayPollCache.set(cleanId, {
    data: result,
    expiresAt: Date.now() + LPAY_POLL_CACHE_TTL_MS,
  });
  return result;
}
