import crypto from "node:crypto";
import { Request, Response } from "express";

export type AdminEventKind =
  | "VISITOR"
  | "USER_LOGIN"
  | "PAYMENT_INIT"
  | "PAYMENT_PAID"
  | "PAYMENT_FAILED"
  | "PAYMENT_WEBHOOK"
  | "ORDER_TRACKING"
  | "ORDER_AUTO"
  | "AFFILIATE"
  | "CATALOG";

export interface AdminLiveEvent {
  id: string;
  kind: AdminEventKind;
  status?: "SUCCESS" | "PROCESSING" | "FAILED";
  title: string;
  detail: string;
  amount?: number;
  orderNumber?: string;
  timestamp: string;
}

export interface AdminLiveSnapshot {
  serverTime: string;
  connectedAdmins: number;
  liveVisitors: {
    liveNow: number;
    todayUnique: number;
    yesterdayUnique: number;
    last24hUnique: number;
    totalUniqueVisitors: number;
    activePages: Array<{ path: string; count: number }>;
  };
  events: AdminLiveEvent[];
}

const MAX_RECENT_EVENTS = 45;
const sseClients = new Set<Response>();
const recentEvents: AdminLiveEvent[] = [];

type LiveSnapshotProvider = () => Promise<AdminLiveSnapshot["liveVisitors"]> | AdminLiveSnapshot["liveVisitors"];
let visitorProvider: LiveSnapshotProvider | null = null;
let tickInterval: NodeJS.Timeout | null = null;

export function setVisitorLiveProvider(fn: LiveSnapshotProvider): void {
  visitorProvider = fn;
}

function formatSseFrame(eventName: string, data: unknown): string {
  return `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
}

export function getRecentAdminEvents(): AdminLiveEvent[] {
  return [...recentEvents];
}

export function getConnectedAdminCount(): number {
  return sseClients.size;
}

function broadcastFrame(frame: string): void {
  if (sseClients.size === 0) return;
  for (const res of Array.from(sseClients)) {
    try {
      res.write(frame);
    } catch {
      sseClients.delete(res);
    }
  }
}

export function emitAdminEvent(input: {
  kind: AdminEventKind;
  title: string;
  detail: string;
  amount?: number;
  orderNumber?: string;
}): void {
  const entry: AdminLiveEvent = {
    id: `evt_${crypto.randomBytes(4).toString("hex")}`,
    kind: input.kind,
    title: input.title,
    detail: input.detail,
    ...(typeof input.amount === "number" ? { amount: input.amount } : {}),
    ...(input.orderNumber ? { orderNumber: input.orderNumber } : {}),
    timestamp: new Date().toISOString(),
  };
  recentEvents.unshift(entry);
  if (recentEvents.length > MAX_RECENT_EVENTS) {
    recentEvents.length = MAX_RECENT_EVENTS;
  }

  // Zero work when no admin tab is open
  if (sseClients.size === 0) return;
  broadcastFrame(formatSseFrame("activity", entry));
  void pushLiveTick();
}

export async function pushLiveTick(): Promise<void> {
  if (sseClients.size === 0 || !visitorProvider) return;
  try {
    const liveVisitors = await visitorProvider();
    const payload: AdminLiveSnapshot = {
      serverTime: new Date().toISOString(),
      connectedAdmins: sseClients.size,
      liveVisitors,
      events: recentEvents.slice(0, 25),
    };
    broadcastFrame(formatSseFrame("tick", payload));
  } catch {
    // Non-fatal
  }
}

function ensureTickLoop(): void {
  if (tickInterval) return;
  tickInterval = setInterval(() => {
    if (sseClients.size === 0) {
      if (tickInterval) {
        clearInterval(tickInterval);
        tickInterval = null;
      }
      return;
    }
    void pushLiveTick();
  }, 5000);
}

export async function registerAdminSseClient(
  req: Request,
  res: Response
): Promise<void> {
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  if (typeof res.flushHeaders === "function") {
    res.flushHeaders();
  }

  sseClients.add(res);
  ensureTickLoop();

  if (visitorProvider) {
    try {
      const liveVisitors = await visitorProvider();
      res.write(
        formatSseFrame("tick", {
          serverTime: new Date().toISOString(),
          connectedAdmins: sseClients.size,
          liveVisitors,
          events: recentEvents.slice(0, 25),
        } satisfies AdminLiveSnapshot)
      );
    } catch {
      // Ignore initial push failure
    }
  }

  const keepAlive = setInterval(() => {
    try {
      res.write(": ping\n\n");
    } catch {
      clearInterval(keepAlive);
      sseClients.delete(res);
    }
  }, 20000);

  req.on("close", () => {
    clearInterval(keepAlive);
    sseClients.delete(res);
    if (sseClients.size === 0 && tickInterval) {
      clearInterval(tickInterval);
      tickInterval = null;
    }
  });
}
