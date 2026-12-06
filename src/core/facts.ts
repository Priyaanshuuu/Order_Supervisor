import { createHash } from "node:crypto";

/**
 * Facts packet (doc 05 §4.1) — built deterministically by code, never by the
 * LLM. The packet is the ONLY thing the LLM sees as authority for wording.
 *
 * `factsHash` keys the decision cache and binds approved drafts: any change to
 * a fact the text depends on changes the hash and invalidates a stale draft.
 */

export interface PacketTimelineEntry {
  ref: string;
  at: string;
  source: string;
  text: string;
}

export interface FactsPacketV1 {
  schema: "facts_packet.v1";
  case_id: string;
  order: {
    id: string;
    payment_status: string;
    lifecycle: string;
    exception: string;
  };
  eta: { state: "UNKNOWN" | "KNOWN"; value: string | null };
  freshness: {
    last_courier_event_at: string | null;
    age_minutes: number;
    level: "FRESH" | "AGING" | "STALE";
  };
  timeline: PacketTimelineEntry[];
  known: string[];
  unknown: string[];
  conflicts: string[];
  ownership: {
    owner_first_name: string | null;
    acknowledged: boolean;
    approver: string | null;
  };
  allowed_actions: string[];
  constraints: {
    must_not_state_delivery_date: boolean;
    must_say_date_unknown: boolean;
    max_words: number;
    language: string;
    greeting_name: string | null;
  };
  untrusted_text: string[];
}

export const ALLOWED_ACTIONS = [
  "DRAFT_CUSTOMER_UPDATE",
  "RECOMMEND_CHECK_COURIER",
  "WAIT",
] as const;
export type AllowedAction = (typeof ALLOWED_ACTIONS)[number];

export interface BuildFactsInput {
  caseId: string;
  order: {
    externalOrderId: string;
    paymentStatus: string;
    lifecycle: string;
    exception: string;
  };
  eta: { state: "UNKNOWN" | "KNOWN"; value: string | null };
  /** ms since the last courier event; null when none. */
  lastCourierAt: string | null;
  nowMs: number;
  timeline: PacketTimelineEntry[];
  ownership: {
    ownerFirst: string | null;
    acknowledged: boolean;
    approver: string | null;
  };
  /** True when a conflict was detected → forces abstain downstream. */
  conflicts?: string[];
}

function freshness(ageMinutes: number | null): FactsPacketV1["freshness"]["level"] {
  if (ageMinutes === null) return "AGING";
  if (ageMinutes <= 30) return "FRESH";
  if (ageMinutes <= 90) return "AGING";
  return "STALE";
}

export function buildFactsPacket(input: BuildFactsInput): FactsPacketV1 {
  const ageMinutes =
    input.lastCourierAt === null
      ? null
      : Math.floor((input.nowMs - Date.parse(input.lastCourierAt)) / 60_000);

  const known: string[] = [];
  const unknown: string[] = [];

  known.push(`payment ${input.order.paymentStatus.toLowerCase()}`);
  if (input.order.exception !== "NONE") {
    known.push(`courier reports status "${input.order.exception.toLowerCase()}"`);
  }
  if (input.eta.state === "KNOWN" && input.eta.value) {
    known.push(`revised delivery date ${input.eta.value}`);
  } else {
    unknown.push("revised delivery date");
    unknown.push("reason for delay");
  }

  const mustNotDate = input.eta.state === "UNKNOWN";

  return {
    schema: "facts_packet.v1",
    case_id: input.caseId,
    order: {
      id: input.order.externalOrderId,
      payment_status: input.order.paymentStatus,
      lifecycle: input.order.lifecycle,
      exception: input.order.exception,
    },
    eta: input.eta,
    freshness: {
      last_courier_event_at: input.lastCourierAt,
      age_minutes: ageMinutes ?? 0,
      level: freshness(ageMinutes),
    },
    timeline: input.timeline,
    known,
    unknown,
    conflicts: input.conflicts ?? [],
    ownership: {
      owner_first_name: input.ownership.ownerFirst,
      acknowledged: input.ownership.acknowledged,
      approver: input.ownership.approver,
    },
    allowed_actions: [...ALLOWED_ACTIONS],
    constraints: {
      must_not_state_delivery_date: mustNotDate,
      must_say_date_unknown: mustNotDate,
      max_words: 70,
      language: "en",
      greeting_name: null,
    },
    untrusted_text: [],
  };
}

/**
 * Hash of the FACTS THE TEXT DEPENDS ON (doc 04 §6): lifecycle, exception,
 * eta state/value, payment, tracking presence — NOT timestamps or duplicates.
 * Canonical JSON so the order of keys never matters.
 */
export function factsHash(packet: FactsPacketV1): string {
  const canonical = JSON.stringify({
    order_id: packet.order.id,
    payment_status: packet.order.payment_status,
    lifecycle: packet.order.lifecycle,
    exception: packet.order.exception,
    eta_state: packet.eta.state,
    eta: packet.eta.value,
  });
  return `fh_${sha256(canonical).slice(0, 12)}`;
}

export function contentHash(text: string): string {
  return `ch_${sha256(text).slice(0, 12)}`;
}

function sha256(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}