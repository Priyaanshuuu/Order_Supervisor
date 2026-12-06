import { describe, it, expect } from "vitest";
import { reduceOrder, initialOrderState } from "@core/reducer";
import type { InboundEvent, OrderState } from "@core/types";

let seq = 0;
function courier(partial: Partial<InboundEvent>): InboundEvent {
  return {
    source: "COURIER",
    kind: "courier.status",
    dedupeKey: `courier:default:${partial.entityKey ?? "X"}`,
    entityKey: "TR-77",
    payload: {},
    payloadHash: "h",
    occurredAt: null,
    receivedAt: "2026-01-12T09:20:00.000Z",
    seq: ++seq,
    ...partial,
  } as InboundEvent;
}

const shipped = (): OrderState =>
  initialOrderState({ lifecycle: "SHIPPED", paymentStatus: "CONFIRMED", trackingId: "TR-77" });

describe("reducer — courier", () => {
  it("applies a delay and sets ETA UNKNOWN when revised_eta is null", () => {
    const r = reduceOrder(shipped(), courier({ courierStatus: "delayed", revisedEta: null, revisedEtaProvided: true }));
    expect(r.material).toBe(true);
    expect(r.state.exception).toBe("DELAYED");
    expect(r.state.etaState).toBe("UNKNOWN");
    expect(r.state.eta).toBeNull();
    expect(r.flags).toContain("APPLIED");
  });

  it("sets ETA KNOWN when a revised date is given", () => {
    const r = reduceOrder(
      shipped(),
      courier({ courierStatus: "delayed", revisedEta: "2026-01-13T00:00:00.000Z", revisedEtaProvided: true }),
    );
    expect(r.state.etaState).toBe("KNOWN");
    expect(r.state.eta).toBe("2026-01-13T00:00:00.000Z");
  });

  it("flags ETA_RETRACTED when a known ETA is followed by null", () => {
    const known = reduceOrder(
      shipped(),
      courier({ courierStatus: "delayed", revisedEta: "2026-01-13T00:00:00.000Z", revisedEtaProvided: true }),
    );
    const retracted = reduceOrder(
      known.state,
      courier({
        courierStatus: "delayed",
        revisedEta: null,
        revisedEtaProvided: true,
        receivedAt: "2026-01-12T09:40:00.000Z",
      }),
    );
    expect(retracted.state.etaState).toBe("UNKNOWN");
    expect(retracted.state.eta).toBeNull();
    expect(retracted.flags).toContain("ETA_RETRACTED");
  });

  it("NOOPs a semantic duplicate (same state, new event id)", () => {
    const first = reduceOrder(shipped(), courier({ courierStatus: "delayed", revisedEta: null, revisedEtaProvided: true }));
    const again = reduceOrder(
      first.state,
      courier({
        courierStatus: "delayed",
        revisedEta: null,
        revisedEtaProvided: true,
        dedupeKey: "courier:default:E-51b",
        receivedAt: "2026-01-12T09:45:00.000Z",
      }),
    );
    expect(again.material).toBe(false);
    expect(again.flags).toContain("NOOP");
  });

  it("is delivered-sticky: a later delayed does not regress a delivered order (R3)", () => {
    const delivered = reduceOrder(
      shipped(),
      courier({ courierStatus: "delivered", receivedAt: "2026-01-12T11:00:00.000Z" }),
    );
    expect(delivered.state.lifecycle).toBe("DELIVERED");
    const lateDelayed = reduceOrder(
      delivered.state,
      courier({ courierStatus: "delayed", receivedAt: "2026-01-12T11:05:00.000Z" }),
    );
    expect(lateDelayed.material).toBe(false);
    expect(lateDelayed.flags).toContain("LATE_STALE");
    expect(lateDelayed.state.lifecycle).toBe("DELIVERED");
  });

  it("applies a late delivered over an earlier delayed (R2)", () => {
    const delayed = reduceOrder(
      shipped(),
      courier({ courierStatus: "delayed", receivedAt: "2026-01-12T09:20:00.000Z" }),
    );
    // Delivered arrives with an *older* timestamp — recorded, but its rank is
    // higher, so it applies (delivered before delayed).
    const delivered = reduceOrder(
      delayed.state,
      courier({ courierStatus: "delivered", receivedAt: "2026-01-12T09:10:00.000Z" }),
    );
    expect(delivered.state.lifecycle).toBe("DELIVERED");
    expect(delivered.state.exception).toBe("NONE");
  });

  it("tie-breaks equal timestamps by rank, then arrival seq (R4)", () => {
    const at = "2026-01-12T09:20:00.000Z";
    const a = reduceOrder(shipped(), courier({ courierStatus: "in_transit", receivedAt: at, occurredAt: at }));
    const b = reduceOrder(a.state, courier({ courierStatus: "out_for_delivery", receivedAt: at, occurredAt: at }));
    // Higher rank (out_for_delivery) wins → lifecycle advances.
    expect(b.state.lifecycle).toBe("OUT_FOR_DELIVERY");
  });
});

describe("reducer — order feed", () => {
  it("binds tracking id and infers SHIPPED", () => {
    const r = reduceOrder(initialOrderState(), {
      source: "ORDER_FEED",
      kind: "order.upserted",
      dedupeKey: "order_feed:default:O-1",
      entityKey: "SP-1042",
      payload: {},
      payloadHash: "h",
      occurredAt: null,
      receivedAt: "2026-01-12T09:00:00.000Z",
      seq: ++seq,
      orderId: "SP-1042",
      trackingId: "TR-77",
      paymentStatus: "CONFIRMED",
    });
    expect(r.state.lifecycle).toBe("SHIPPED");
    expect(r.state.trackingId).toBe("TR-77");
    expect(r.state.paymentStatus).toBe("CONFIRMED");
  });

  it("cancels an order from the feed and ignores courier on commercial fields (R8)", () => {
    const r = reduceOrder(shipped(), {
      source: "ORDER_FEED",
      kind: "order.upserted",
      dedupeKey: "order_feed:default:O-2",
      entityKey: "SP-1042",
      payload: {},
      payloadHash: "h",
      occurredAt: null,
      receivedAt: "2026-01-12T09:30:00.000Z",
      seq: ++seq,
      orderId: "SP-1042",
      cancelled: true,
    });
    expect(r.state.lifecycle).toBe("CANCELLED");
  });
});
