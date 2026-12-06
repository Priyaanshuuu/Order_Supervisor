import {
  LIFECYCLE_RANK,
  type InboundEvent,
  type OrderState,
  type ReduceFlag,
  type ReduceResult,
  type CourierStatus,
} from "./types";

/**
 * Pure order reducer, implementing rules R1–R8 from doc 04 §4.
 *
 * No I/O, no Date.now(), no mutation of the input. Given the current order
 * projection and one normalized inbound event, returns the next projection,
 * whether the change was *material* (⇒ version bump ⇒ policy runs), and flags.
 */

/** Courier status → lifecycle transition, or null when it does not progress. */
function lifecycleForCourierStatus(status: CourierStatus): OrderState["lifecycle"] | null {
  switch (status) {
    case "picked_up":
    case "in_transit":
      return "IN_TRANSIT";
    case "out_for_delivery":
      return "OUT_FOR_DELIVERY";
    case "delivered":
      return "DELIVERED";
    case "return_to_origin":
      return "RETURNED";
    // "delayed" and "failed_delivery" are exception overlays, not lifecycle moves.
    case "delayed":
    case "failed_delivery":
      return null;
    default:
      return null;
  }
}

function exceptionForCourierStatus(status: CourierStatus): OrderState["exception"] {
  if (status === "delayed") return "DELAYED";
  if (status === "failed_delivery") return "FAILED_DELIVERY";
  return "NONE";
}

const TERMINAL: ReadonlySet<OrderState["lifecycle"]> = new Set([
  "DELIVERED",
  "RETURNED",
  "CANCELLED",
]);

function isTerminal(lifecycle: OrderState["lifecycle"]): boolean {
  return TERMINAL.has(lifecycle);
}

/**
 * Build the deterministic sort key (doc 04 R1): (atMs, rank, seq).
 * `rank` is the target lifecycle rank of the status; overlay-only statuses
 * (delayed, failed_delivery) get rank -1 so that, at equal timestamps, any real
 * lifecycle progress outranks a pure exception overlay (R4).
 */
function courierRank(status: CourierStatus): number {
  const target = lifecycleForCourierStatus(status);
  return target ? LIFECYCLE_RANK[target] : -1;
}

function sortKey(event: InboundEvent): [number, number, number] {
  const atIso = event.occurredAt ?? event.receivedAt;
  const atMs = Date.parse(atIso);
  const rank = event.courierStatus ? courierRank(event.courierStatus) : -1;
  return [atMs, rank, event.seq];
}

function compareKey(a: [number, number, number], b: [number, number, number]): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/** A NOOP result: nothing material changed. */
function noop(state: OrderState, flags: ReduceFlag[] = ["NOOP"]): ReduceResult {
  return { state: { ...state }, material: false, flags };
}

// ---------------------------------------------------------------------------
// Order-feed events (R8: commercial fields come only from the order feed)
// ---------------------------------------------------------------------------

function reduceOrderFeed(state: OrderState, event: InboundEvent): ReduceResult {
  const next: OrderState = { ...state };
  const flags: ReduceFlag[] = [];

  // Bind tracking id if supplied and not already known.
  if (event.trackingId) {
    next.trackingId = event.trackingId;
    // A tracking id implies at least SHIPPED (doc 08 §1 assumption).
    if (LIFECYCLE_RANK[next.lifecycle] < LIFECYCLE_RANK.SHIPPED && !isTerminal(next.lifecycle)) {
      next.lifecycle = "SHIPPED";
    }
  }

  if (event.paymentStatus) {
    next.paymentStatus = event.paymentStatus;
  }

  if (event.cancelled && !isTerminal(next.lifecycle)) {
    next.lifecycle = "CANCELLED";
    next.closedAt = event.occurredAt ?? event.receivedAt;
  }

  const material =
    next.lifecycle !== state.lifecycle ||
    next.paymentStatus !== state.paymentStatus ||
    next.trackingId !== state.trackingId ||
    next.closedAt !== state.closedAt;

  if (!material) return noop(state);
  return { state: next, material: true, flags: ["APPLIED", ...flags] };
}

// ---------------------------------------------------------------------------
// Courier events (R1–R7)
// ---------------------------------------------------------------------------

function reduceCourier(state: OrderState, event: InboundEvent): ReduceResult {
  const status = event.courierStatus;
  if (!status) return noop(state);

  const key = sortKey(event);

  // R3: DELIVERED is sticky. A later event never regresses a terminal state,
  // except an explicit human/courier correction (out of scope here) — those open
  // a new case episode elsewhere, not a rewrite of history.
  if (isTerminal(state.lifecycle)) {
    return { ...noop(state, ["LATE_STALE"]) };
  }

  // R1/R2: late events. If this event's sort key is lower than the last applied
  // courier key, it is late — recorded and audited, but it does not regress
  // state. A strictly higher *lifecycle rank* still applies (R2, delivered
  // before an older delayed).
  if (state.lastCourierKey && compareKey(key, state.lastCourierKey) < 0) {
    const targetLifecycle = lifecycleForCourierStatus(status);
    const higherRank =
      targetLifecycle !== null && LIFECYCLE_RANK[targetLifecycle] > LIFECYCLE_RANK[state.lifecycle];
    if (!higherRank) {
      return noop(state, ["LATE_STALE"]);
    }
  }

  const next: OrderState = { ...state };
  const flags: ReduceFlag[] = [];

  const targetLifecycle = lifecycleForCourierStatus(status);
  if (targetLifecycle && LIFECYCLE_RANK[targetLifecycle] > LIFECYCLE_RANK[next.lifecycle]) {
    next.lifecycle = targetLifecycle;
  }

  // Exception overlay: set by delayed/failed_delivery; cleared by normal progress
  // or a terminal event.
  const overlay = exceptionForCourierStatus(status);
  if (isTerminal(next.lifecycle) || status === "delivered") {
    next.exception = "NONE";
  } else {
    next.exception = overlay;
  }

  // R5: revised ETA. null/absent ⇒ UNKNOWN; a value ⇒ KNOWN. A newer null after
  // a known ETA is a retraction (flag), never a silent reuse of the old value.
  if (event.revisedEtaProvided || event.revisedEta !== undefined) {
    if (event.revisedEta) {
      next.etaState = "KNOWN";
      next.eta = event.revisedEta;
    } else {
      if (state.etaState === "KNOWN" && state.eta) {
        flags.push("ETA_RETRACTED");
      }
      next.etaState = "UNKNOWN";
      next.eta = null;
    }
  } else if (state.etaState === "UNKNOWN") {
    next.etaState = "UNKNOWN";
    next.eta = null;
  }

  next.lastCourierKey = key;
  next.lastCourierEventId = event.dedupeKey;
  next.lastCourierAt = event.occurredAt ?? event.receivedAt;
  if (isTerminal(next.lifecycle)) {
    next.closedAt = event.occurredAt ?? event.receivedAt;
    if (next.lifecycle === "DELIVERED") flags.push("DELIVERED");
  }

  // R6: material change test — only (lifecycle, exception, eta_state, eta) count.
  const material =
    next.lifecycle !== state.lifecycle ||
    next.exception !== state.exception ||
    next.etaState !== state.etaState ||
    next.eta !== state.eta;

  if (!material) {
    // Data (last key/at) still advanced, but nothing material changed: NOOP.
    return { state: next, material: false, flags: ["NOOP"] };
  }

  return { state: next, material: true, flags: ["APPLIED", ...flags] };
}

/** Initial projection for a newly seen order (before any courier event). */
export function initialOrderState(partial: Partial<OrderState> = {}): OrderState {
  return {
    lifecycle: "CREATED",
    exception: "NONE",
    etaState: "UNKNOWN",
    eta: null,
    paymentStatus: "PENDING",
    trackingId: null,
    lastCourierKey: null,
    lastCourierEventId: null,
    lastCourierAt: null,
    closedAt: null,
    ...partial,
  };
}

/**
 * Reduce one event into the order projection.
 * Caller must have matched the event to an order (R7, quarantine) beforehand.
 */
export function reduceOrder(state: OrderState, event: InboundEvent): ReduceResult {
  if (event.source === "ORDER_FEED") {
    return reduceOrderFeed(state, event);
  }
  return reduceCourier(state, event);
}
