import { pickOwner, openCaseCounts, type RosterActor, type OpenCaseRef } from "./assignment";
import type {
  Command,
  EtaState,
  Exception,
  Lifecycle,
  Ownership,
  PaymentStatus,
} from "./types";

/**
 * Pure policy engine: (context) → Command[] (doc 03 §2).
 *
 * Two entry points, both free of I/O:
 *   - decideOnEvent:    after an order projection changed (or a later event
 *                       arrives on a closed order) — doc 08 §2 "09:20" and "11:00".
 *   - decideOnTick:     a scheduled job fired — doc 08 §2 "10:20".
 *
 * The engine returns commands; the executor (Step 6/7) applies them in one
 * transaction and assigns concrete ids. Commands that target "the case opened in
 * this batch" use caseRef = { openedCase: true }.
 */

export interface PolicyOrder {
  id: string; // internal order id
  externalOrderId: string;
  lifecycle: Lifecycle;
  exception: Exception;
  etaState: EtaState;
  eta: string | null;
  paymentStatus: PaymentStatus;
  version: number;
  closedAt: string | null;
}

export interface PolicyCase {
  id: string;
  status: string; // OPEN | CLOSED
  ownership: Ownership;
  ownerId: string | null;
  ownerName?: string | null;
  ackedAt: string | null;
  missedAcks: number;
  escalationLevel: number;
  nextDueAt: string | null;
  version: number;
  orderId: string;
}

export interface PolicyMessage {
  id: string;
  caseId: string;
  status: string; // PENDING_APPROVAL | APPROVED | QUEUED | ...
  ageMinutes: number;
}

export interface PolicyJob {
  id: string;
  caseId: string;
  kind: string; // FOLLOW_UP | AGENT_RUN | ESCALATE_CHECK
  status: string;
  runAt: string;
}

export interface PolicyConfig {
  followUpMinutes: number;
  escalateAfterMisses: number;
}

export interface PolicyEventContext {
  order: PolicyOrder;
  /** The active (OPEN) case for this order, if any. */
  activeCase: PolicyCase | null;
  messages: PolicyMessage[];
  jobs: PolicyJob[];
  actors: RosterActor[];
  allCases: OpenCaseRef[];
  now: string;
  eventId: string | null;
  config: PolicyConfig;
}

export interface PolicyTickContext {
  job: PolicyJob;
  order: PolicyOrder;
  case: PolicyCase;
  messages: PolicyMessage[];
  jobs: PolicyJob[];
  actors: RosterActor[];
  now: string;
  config: PolicyConfig;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const OPEN = "OPEN";
const OPEN_EXCEPTIONS: ReadonlySet<Exception> = new Set(["DELAYED", "FAILED_DELIVERY"]);
const TERMINAL_LIFECYCLES: ReadonlySet<Lifecycle> = new Set(["DELIVERED", "RETURNED", "CANCELLED"]);

function activeKey(order: PolicyOrder): string {
  return `${order.externalOrderId}`;
}

function isOpen(c: PolicyCase | null): c is PolicyCase {
  return c !== null && c.status === OPEN;
}

function isExceptionOpen(order: PolicyOrder): boolean {
  return OPEN_EXCEPTIONS.has(order.exception);
}

function pendingDraft(messages: PolicyMessage[]): PolicyMessage | null {
  return messages.find((m) => m.status === "PENDING_APPROVAL") ?? null;
}

function plusMinutes(iso: string, minutes: number): string {
  return new Date(Date.parse(iso) + minutes * 60_000).toISOString();
}

function nextEpisode(allCases: OpenCaseRef[]): number {
  // Episodes are per order (doc 04 §5): one more than the highest episode seen.
  const maxEpisode = allCases.reduce((max, c) => Math.max(max, c.episode), 0);
  return maxEpisode + 1;
}

// ---------------------------------------------------------------------------
// Event-driven decisions (doc 08 §2: 09:20 open, 09:21 none, 11:00 close)
// ---------------------------------------------------------------------------

export function decideOnEvent(ctx: PolicyEventContext): Command[] {
  const { order, activeCase, messages, jobs, actors, allCases, now, eventId, config } = ctx;

  const terminal = TERMINAL_LIFECYCLES.has(order.lifecycle) || order.closedAt !== null;

  // ---- Close path (R-CLOSE-01, doc 08 §2 "11:00") ----
  if (terminal && isOpen(activeCase)) {
    const commands: Command[] = [];
    const reason = order.lifecycle === "CANCELLED" ? "CANCELLED_ORDER" : "DELIVERED_BY_COURIER";
    commands.push({ kind: "CloseCase", caseRef: { caseId: activeCase.id }, reason });
    if (jobs.some((j) => j.status === "PENDING" || j.status === "RUNNING")) {
      commands.push({ kind: "CancelJobs", caseRef: { caseId: activeCase.id }, reason });
    }
    if (pendingDraft(messages)) {
      commands.push({
        kind: "InvalidateDrafts",
        caseRef: { caseId: activeCase.id },
        reason: order.lifecycle === "CANCELLED" ? "ORDER_CANCELLED" : "ORDER_DELIVERED",
      });
    }
    // "Close only loops we opened": a customer message is only proposed on
    // closure when we actually messaged the customer before.
    const customerWasMessaged = messages.some((m) => m.status === "SENT" || m.status === "SENDING");
    commands.push({
      kind: "Notify",
      caseRef: { caseId: activeCase.id },
      to: "OWNER",
      template: "CASE_CLOSED",
      dedupeKey: `notify:${activeCase.id}:closed`,
    });
    if (customerWasMessaged) {
      commands.push({ kind: "RequestAgentRun", caseRef: { caseId: activeCase.id }, triggerKey: `close:${order.id}:v${order.version}` });
    }
    commands.push({
      kind: "AddNote",
      caseRef: { caseId: activeCase.id },
      noteKind: "REPORT",
      body: `FINAL report (${reason})`,
    });
    return commands;
  }

  // ---- Open path (R-OPEN-01, doc 08 §2 "09:20") ----
  const shouldOpen =
    !terminal && order.paymentStatus === "CONFIRMED" && isExceptionOpen(order) && !isOpen(activeCase);

  if (shouldOpen) {
    const commands: Command[] = [];
    const ak = activeKey(order);
    const owner = pickOwner(actors, openCaseCounts(allCases));

    commands.push({
      kind: "OpenCase",
      orderId: order.id,
      episode: nextEpisode(allCases),
      activeKey: ak,
      openedByEventId: eventId,
      assignToOwnerId: owner?.id ?? null,
    });

    if (owner) {
      commands.push({ kind: "AssignOwner", caseRef: { openedCase: true }, ownerId: owner.id });
    }

    const followUpAt = plusMinutes(now, config.followUpMinutes);
    commands.push({
      kind: "ScheduleJob",
      caseRef: { openedCase: true },
      jobKind: "FOLLOW_UP",
      runAt: followUpAt,
      dedupeKey: `followup:${ak}:1`,
    });
    commands.push({
      kind: "RequestAgentRun",
      caseRef: { openedCase: true },
      triggerKey: `open:${order.id}:v${order.version}`,
    });
    if (owner) {
      commands.push({
        kind: "Notify",
        caseRef: { openedCase: true },
        to: owner.id,
        template: "NEW_CASE",
        dedupeKey: `notify:${ak}:new`,
      });
    }
    return commands;
  }

  // ---- Duplicate / NOOP / not-eligible / later events: no commands (doc 08 §2 "09:21") ----
  return [];
}

// ---------------------------------------------------------------------------
// Tick-driven decisions (doc 08 §2 "10:20", rule R-FOLLOWUP-01)
// ---------------------------------------------------------------------------

export function decideOnTick(ctx: PolicyTickContext): Command[] {
  const { job, order, case: kase, messages, now, config } = ctx;

  // Defence in depth: a handler re-reads state and does nothing if the case
  // closed or the event that justified the job is gone.
  if (kase.status !== OPEN) return [];
  if (TERMINAL_LIFECYCLES.has(order.lifecycle)) return [];

  const isFollowUp = job.kind === "FOLLOW_UP";
  if (!isFollowUp) return [];

  const commands: Command[] = [];

  const unacknowledged = kase.ackedAt === null;
  const draft = pendingDraft(messages);
  const missedSoFar = kase.missedAcks + 1;

  // Reminder to the named owner (late-bound: addressed to the current owner).
  commands.push({
    kind: "Notify",
    caseRef: { caseId: kase.id },
    to: kase.ownerId ?? "LEAD",
    template: "REMINDER_DIGEST",
    dedupeKey: `notify:${kase.id}:reminder:${missedSoFar}`,
  });

  // Nudge the approver when a draft is still pending.
  if (draft) {
    commands.push({
      kind: "Notify",
      caseRef: { caseId: kase.id },
      to: "APPROVER",
      template: "APPROVAL_NUDGE",
      dedupeKey: `notify:${kase.id}:approval:${missedSoFar}`,
    });
  }

  commands.push({
    kind: "AddNote",
    caseRef: { caseId: kase.id },
    noteKind: "REMINDER",
    body: `Reminder #${missedSoFar} (digest)`,
  });

  // Escalate to the lead after the configured number of misses.
  const shouldEscalate = unacknowledged && missedSoFar > config.escalateAfterMisses;
  if (shouldEscalate) {
    commands.push({
      kind: "AddNote",
      caseRef: { caseId: kase.id },
      noteKind: "SYSTEM",
      body: `Escalated to lead after ${missedSoFar} missed acknowledgements`,
    });
  }

  // Schedule the next follow-up only while the case is still open.
  const nextRunAt = plusMinutes(now, config.followUpMinutes);
  commands.push({
    kind: "ScheduleJob",
    caseRef: { caseId: kase.id },
    jobKind: "FOLLOW_UP",
    runAt: nextRunAt,
    dedupeKey: `followup:${kase.id}:${missedSoFar + 1}`,
  });

  return commands;
}
