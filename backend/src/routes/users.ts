import { Response, Router } from "express";
import {
  AuthenticatedRequest,
  requireFirebaseAuth,
} from "../middleware/auth";
import { userWriteRateLimit } from "../middleware/security";
import {
  applyOrderRefundByUser,
  cancelOrderByUser,
  expireEndedWeeklySales,
  getUserCart,
  getUserProfile,
  listAllProducts,
  listOrders,
  saveUserAddress,
  saveUserCart,
} from "../services/dataStore";
import { computeProductSaleState } from "../services/saleAutomation";
import { processAutoOrderProgressions } from "../services/orderAutomation";
import { reconcilePendingGatewayOrders } from "./orders";
import { CustomerAddress, OrderItemInput } from "../types";

const router = Router();
router.use(userWriteRateLimit);

async function hydrateCartItems(rawItems: OrderItemInput[]) {
  await expireEndedWeeklySales();
  const allProducts = await listAllProducts();
  const nowMs = Date.now();
  const byId = new Map(
    allProducts.map((p) => [p.id, computeProductSaleState(p, nowMs)])
  );

  return rawItems
    .map((entry) => {
      const baseProduct = byId.get(entry.productId);
      if (!baseProduct) return null;
      const matchedVariant = entry.selectedColor
        ? baseProduct.colorVariants?.find(
            (v) => v.color.toLowerCase() === entry.selectedColor!.toLowerCase()
          )
        : undefined;
      const product =
        matchedVariant && matchedVariant.images?.length > 0
          ? { ...baseProduct, images: matchedVariant.images }
          : baseProduct;
      const maxStock = product.stock > 0 ? product.stock : 1;
      const qty = Math.min(maxStock, Math.max(1, entry.quantity));
      return {
        product,
        quantity: qty,
        ...(entry.selectedSize ? { selectedSize: entry.selectedSize } : {}),
        ...(entry.selectedColor ? { selectedColor: entry.selectedColor } : {}),
      };
    })
    .filter(Boolean);
}

router.get(
  "/me/cart",
  requireFirebaseAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const rawCart = await getUserCart(req.user!.uid);
      const items = await hydrateCartItems(rawCart);
      res.json({ items });
    } catch (error) {
      console.error("[Users GET /me/cart]", error);
      res.status(500).json({ error: "Failed to load cart." });
    }
  }
);

router.put(
  "/me/cart",
  requireFirebaseAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const incoming = Array.isArray(req.body?.items) ? req.body.items : [];
      const saved = await saveUserCart({
        uid: req.user!.uid,
        email: req.user!.email,
        displayName: req.user!.displayName,
        items: incoming,
      });
      const items = await hydrateCartItems(saved);
      res.json({ items });
    } catch (error) {
      console.error("[Users PUT /me/cart]", error);
      res.status(500).json({ error: "Failed to save cart." });
    }
  }
);

router.post(
  "/me/cart/add",
  requireFirebaseAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const productId = String(req.body?.productId ?? "").trim();
      const quantity = Math.max(1, Math.round(Number(req.body?.quantity) || 1));
      const selectedSize = req.body?.selectedSize
        ? String(req.body.selectedSize).trim()
        : undefined;
      const selectedColor = req.body?.selectedColor
        ? String(req.body.selectedColor).trim()
        : undefined;

      if (!productId) {
        res.status(400).json({ error: "productId is required." });
        return;
      }

      const current = await getUserCart(req.user!.uid);
      const existingIdx = current.findIndex(
        (c) =>
          c.productId === productId &&
          (c.selectedSize || "") === (selectedSize || "") &&
          (c.selectedColor || "") === (selectedColor || "")
      );
      if (existingIdx >= 0) {
        current[existingIdx] = {
          ...current[existingIdx],
          quantity: current[existingIdx].quantity + quantity,
        };
      } else {
        current.push({
          productId,
          quantity,
          ...(selectedSize ? { selectedSize } : {}),
          ...(selectedColor ? { selectedColor } : {}),
        });
      }

      const saved = await saveUserCart({
        uid: req.user!.uid,
        email: req.user!.email,
        displayName: req.user!.displayName,
        items: current,
      });
      const items = await hydrateCartItems(saved);
      res.json({ items });
    } catch (error) {
      console.error("[Users POST /me/cart/add]", error);
      res.status(500).json({ error: "Failed to add item to cart." });
    }
  }
);

router.get(
  "/me/address",
  requireFirebaseAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const uid = req.user!.uid;
      const profile = await getUserProfile(uid);
      res.json({
        savedAddress: profile?.savedAddress ?? null,
        displayName: profile?.displayName ?? req.user!.displayName,
        email: profile?.email ?? req.user!.email,
      });
    } catch (error) {
      console.error("[Users GET /me/address]", error);
      res.status(500).json({ error: "Failed to load saved address." });
    }
  }
);

router.put(
  "/me/address",
  requireFirebaseAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const raw = (req.body?.address ?? {}) as Partial<CustomerAddress>;
      const address: CustomerAddress = {
        fullName: String(raw.fullName ?? "").trim().slice(0, 60),
        phone: String(raw.phone ?? "").replace(/\D/g, "").slice(0, 10),
        email: String(raw.email ?? "").trim().slice(0, 80),
        addressLine1: String(raw.addressLine1 ?? "").trim().slice(0, 120),
        addressLine2: String(raw.addressLine2 ?? "").trim().slice(0, 80),
        city: String(raw.city ?? "").trim().slice(0, 50),
        state: String(raw.state ?? "").trim().slice(0, 50),
        pincode: String(raw.pincode ?? "").replace(/\D/g, "").slice(0, 6),
      };

      const profile = await saveUserAddress({
        uid: req.user!.uid,
        email: req.user!.email,
        displayName: req.user!.displayName,
        address,
      });

      res.json({ savedAddress: profile.savedAddress });
    } catch (error) {
      console.error("[Users PUT /me/address]", error);
      res.status(500).json({ error: "Failed to save address." });
    }
  }
);

router.get(
  "/me/orders",
  requireFirebaseAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      await processAutoOrderProgressions().catch(() => {});
      const initialAll = await listOrders();
      const myEmail = req.user!.email?.toLowerCase();
      const mineRaw = initialAll.filter(
        (o) =>
          o.userId === req.user!.uid ||
          (myEmail &&
            (o.userEmail?.toLowerCase() === myEmail ||
              o.address?.email?.toLowerCase() === myEmail))
      );
      const reconciled = await reconcilePendingGatewayOrders(mineRaw, {
        maxAgeMs: 48 * 60 * 60_000,
        limit: 10,
      }).catch(() => 0);
      if (reconciled > 0) {
        await processAutoOrderProgressions({ force: true }).catch(() => {});
      }
      const latestAll = reconciled > 0 ? await listOrders() : initialAll;
      const myOrders = latestAll.filter(
        (o) =>
          o.status === "PAID" &&
          (o.userId === req.user!.uid ||
            (myEmail &&
              (o.userEmail?.toLowerCase() === myEmail ||
                o.address?.email?.toLowerCase() === myEmail)))
      );
      res.json({ orders: myOrders });
    } catch (error) {
      console.error("[Users GET /me/orders]", error);
      res.status(500).json({ error: "Failed to fetch orders." });
    }
  }
);

router.post(
  "/me/orders/:id/cancel",
  requireFirebaseAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const reason = String(req.body?.reason ?? "").trim();
      const requestRefund = req.body?.requestRefund !== false;
      const result = await cancelOrderByUser(
        String(req.params.id),
        { uid: req.user!.uid, email: req.user!.email },
        { reason, requestRefund }
      );
      if (result.error) {
        res.status(result.status || 400).json({ error: result.error });
        return;
      }
      res.json({ order: result.order });
    } catch (error) {
      console.error("[Users POST /me/orders/:id/cancel]", error);
      res.status(500).json({ error: "Failed to cancel order." });
    }
  }
);

router.post(
  "/me/orders/:id/refund",
  requireFirebaseAuth,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const reason = String(req.body?.reason ?? "").trim();
      const result = await applyOrderRefundByUser(
        String(req.params.id),
        { uid: req.user!.uid, email: req.user!.email },
        { reason }
      );
      if (result.error) {
        res.status(result.status || 400).json({ error: result.error });
        return;
      }
      res.json({ order: result.order });
    } catch (error) {
      console.error("[Users POST /me/orders/:id/refund]", error);
      res.status(500).json({ error: "Failed to apply for refund." });
    }
  }
);

export default router;
