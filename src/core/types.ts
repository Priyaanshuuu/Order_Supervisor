import { z } from "zod";

// ---------------------------------------------------------------------------
// Enums (stored as validated strings — doc 09 §5)
// ---------------------------------------------------------------------------

export const SOURCES = ["ORDER_FEED", "COURIER"] as const;
export type Source = (typeof SOURCES)[number];

export const LIFECYCLES = [
  "CREATED",
  "SHIPPED",
  "IN_TRANSIT",
  "OUT_FOR_DELIVERY",
  "DELIVERED",
  "RETURNED",
  "CANCELLED",
] as const;
export type Lifecycle = (typeof LIFECYCLES)[number];

/** Monotonic rank; RETURNED/DELIVERED/CANCELLED are terminal (doc 04 §4). */
export const LIFECYCLE_RANK: Record<Lifecycle, number> = {
  CREATED: 0,
  SHIPPED: 1,
  IN_TRANSIT: 2,
  OUT_FOR_DELIVERY: 3,
  RETURNED: 8,
  DELIVERED: 9,
  CANCELLED: 9,
};

export const EXCEPTIONS = ["NONE", "DELAYED", "FAILED_DELIVERY"] as const;
export type Exception = (typeof EXCEPTIONS)[number];

export const ETA_STATES = ["UNKNOWN", "KNOWN"] as const;
export type EtaState = (typeof ETA_STATES)[number];

export const PAYMENT_STATUSES = ["CONFIRMED", "PENDING", "CANCELLED"] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const CASE_STATUSES = ["OPEN", "CLOSED"] as const;
export type CaseStatus = (typeof CASE_STATUSES)[number];

export const OWNERSHIPS = ["UNASSIGNED", "ASSIGNED", "ACKNOWLEDGED"] as const;
export type Ownership = (typeof OWNERSHIPS)[number];

/** Reducer outcome flags (doc 04 §4). */
export const REDUCE_FLAGS = [
  "APPLIED",
  "NOOP",
  "LATE_STALE",
  "ETA_RETRACTED",
  "QUARANTINED",
  "DELIVERED",
] as const;
export type ReduceFlag = (typeof REDUCE_FLAGS)[number];

// ---------------------------------------------------------------------------
// Order projection (pure shape — no Prisma types cross the core boundary)
// ---------------------------------------------------------------------------

export interface OrderState {
  lifecycle: Lifecycle;
  exception: Exception;
  etaState: EtaState;
  /** ISO 8601 string or null; only meaningful when etaState === "KNOWN". */
  eta: string | null;
  paymentStatus: PaymentStatus;
  trackingId: string | null;
  /** Sort key of the last applied courier event (doc 04 R1): [atMs, rank, seq]. */
  lastCourierKey: [number, number, number] | null;
  lastCourierEventId: string | null;
  lastCourierAt: string | null;
  closedAt: string | null;
}

// ---------------------------------------------------------------------------
// Normalized inbound event (pure shape produced by the mapper)
// ---------------------------------------------------------------------------

export interface InboundEvent {
  source: Source;
  kind: string;
  /** Unique per source/provider; the L1 dedupe key (doc 04 §3). */
  dedupeKey: string;
  /** tracking_id or order_id — what this event is "about". */
  entityKey: string;
  payload: Record<string, unknown>;
  payloadHash: string;
  occurredAt: string | null;
  receivedAt: string;
  /** Arrival sequence within the transaction (deterministic tie-break). */
  seq: number;
  /** Normalized courier status, when kind is a shipment update. */
  courierStatus?: CourierStatus;
  /** Revised ETA as ISO string, or null when the courier supplied none. */
  revisedEta?: string | null;
  /** True when the payload explicitly carried a revised_eta field (even null). */
  revisedEtaProvided?: boolean;
  /** Order-feed fields. */
  orderId?: string;
  trackingId?: string | null;
  paymentStatus?: PaymentStatus;
  cancelled?: boolean;
}

/** Normalized courier statuses (doc 04 §4 status vocabulary). */
export const COURIER_STATUSES = [
  "picked_up",
  "in_transit",
  "out_for_delivery",
  "delivered",
  "failed_delivery",
  "delayed",
  "return_to_origin",
] as const;
export type CourierStatus = (typeof COURIER_STATUSES)[number];

// ---------------------------------------------------------------------------
// Reducer result
// ---------------------------------------------------------------------------

export interface ReduceResult {
  state: OrderState;
  /** True when a material field changed (⇒ version bump ⇒ policy runs). */
  material: boolean;
  flags: ReduceFlag[];
}

// ---------------------------------------------------------------------------
// Commands (produced by policy, applied by the executor — doc 03 §2)
// ---------------------------------------------------------------------------

export const COMMAND_KINDS = [
  "OpenCase",
  "AssignOwner",
  "ScheduleJob",
  "CancelJobs",
  "RequestAgentRun",
  "InvalidateDrafts",
  "CloseCase",
  "Notify",
  "AddNote",
] as const;
export type CommandKind = (typeof COMMAND_KINDS)[number];

export interface OpenCaseCommand {
  kind: "OpenCase";
  orderId: string;
  episode: number;
  activeKey: string;
  openedByEventId: string | null;
  /** Optional roster-policy default; executor may assign, or open unassigned. */
  assignToOwnerId?: string | null;
}
/** Target selector: either a concrete case id, or the case opened earlier in this batch. */
export type CaseRef = { caseId: string } | { openedCase: true };

export interface AssignOwnerCommand {
  kind: "AssignOwner";
  caseRef: CaseRef;
  ownerId: string;
}
export interface ScheduleJobCommand {
  kind: "ScheduleJob";
  caseRef: CaseRef;
  jobKind: "AGENT_RUN" | "FOLLOW_UP" | "ESCALATE_CHECK";
  runAt: string;
  dedupeKey: string;
}
export interface CancelJobsCommand {
  kind: "CancelJobs";
  caseRef: CaseRef;
  reason: string;
}
export interface RequestAgentRunCommand {
  kind: "RequestAgentRun";
  caseRef: CaseRef;
  triggerKey: string;
}
export interface InvalidateDraftsCommand {
  kind: "InvalidateDrafts";
  caseRef: CaseRef;
  reason: string;
}
export interface CloseCaseCommand {
  kind: "CloseCase";
  caseRef: CaseRef;
  reason: string;
}
export interface NotifyCommand {
  kind: "Notify";
  caseRef: CaseRef;
  to: string;
  template: string;
  dedupeKey: string;
}
export interface AddNoteCommand {
  kind: "AddNote";
  caseRef: CaseRef;
  noteKind: "REPORT" | "REMINDER" | "HUMAN" | "SYSTEM";
  body: string;
}

export type Command =
  | OpenCaseCommand
  | AssignOwnerCommand
  | ScheduleJobCommand
  | CancelJobsCommand
  | RequestAgentRunCommand
  | InvalidateDraftsCommand
  | CloseCaseCommand
  | NotifyCommand
  | AddNoteCommand;

// ---------------------------------------------------------------------------
// Zod schemas for inbound payload validation (doc 03 §4)
// ---------------------------------------------------------------------------

export const courierPayloadSchema = z.object({
  event_id: z.string().min(1),
  tracking_id: z.string().min(1),
  status: z.enum(COURIER_STATUSES),
  revised_eta: z.string().nullable().optional(),
  occurred_at: z.string().nullable().optional(),
});

export const orderPayloadSchema = z.object({
  event_id: z.string().min(1),
  order_id: z.string().min(1),
  tracking_id: z.string().nullable().optional(),
  payment: z.string(),
  cancelled: z.boolean().optional(),
  occurred_at: z.string().nullable().optional(),
});

export type CourierPayload = z.infer<typeof courierPayloadSchema>;
export type OrderPayload = z.infer<typeof orderPayloadSchema>;
