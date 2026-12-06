import { createHash } from "node:crypto";
import {
  courierPayloadSchema,
  orderPayloadSchema,
  type InboundEvent,
  type PaymentStatus,
} from "@core/types";

/**
 * Normalize raw webhook payloads into InboundEvent (doc 04 §3).
 * The dedupe key is `"{source}:{provider}:{event_id}"`; if a feed carries no id
 * the caller falls back to a hash (handled here by hashing the body).
 */

export function sha256(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

export interface MapContext {
  receivedAt: string; // ISO — the injected clock
  seq: number; // arrival sequence within the transaction
  provider?: string; // default: "default"
}

export function mapCourierEvent(raw: unknown, ctx: MapContext): InboundEvent {
  const payload = courierPayloadSchema.parse(raw);
  const provider = ctx.provider ?? "default";
  return {
    source: "COURIER",
    kind: "courier.status",
    dedupeKey: `courier:${provider}:${payload.event_id}`,
    entityKey: payload.tracking_id,
    payload: payload as unknown as Record<string, unknown>,
    payloadHash: sha256(JSON.stringify(raw)),
    occurredAt: payload.occurred_at ?? null,
    receivedAt: ctx.receivedAt,
    seq: ctx.seq,
    courierStatus: payload.status,
    revisedEta: payload.revised_eta ?? null,
    // The brief's payload always carries the field (possibly null) → "provided".
    revisedEtaProvided: "revised_eta" in (payload as Record<string, unknown>),
  };
}

export function mapOrderEvent(raw: unknown, ctx: MapContext): InboundEvent {
  const payload = orderPayloadSchema.parse(raw);
  const provider = ctx.provider ?? "default";
  const payment = normalizePayment(payload.payment);
  return {
    source: "ORDER_FEED",
    kind: "order.upserted",
    dedupeKey: `order_feed:${provider}:${payload.event_id}`,
    entityKey: payload.order_id,
    payload: payload as unknown as Record<string, unknown>,
    payloadHash: sha256(JSON.stringify(raw)),
    occurredAt: payload.occurred_at ?? null,
    receivedAt: ctx.receivedAt,
    seq: ctx.seq,
    orderId: payload.order_id,
    trackingId: payload.tracking_id ?? null,
    paymentStatus: payment,
    cancelled: payload.cancelled ?? false,
  };
}

function normalizePayment(payment: string): PaymentStatus {
  const p = payment.toLowerCase();
  if (p === "confirmed") return "CONFIRMED";
  if (p === "cancelled" || p === "canceled") return "CANCELLED";
  return "PENDING";
}
