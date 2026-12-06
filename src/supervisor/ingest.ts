import type { Prisma, PrismaClient } from "@prisma/client";
import { inTransaction, isUniqueViolation, type Db } from "@infra/db";
import { writeAudit } from "@infra/audit";
import { verifySignature } from "@infra/auth";
import type { IdGen } from "@infra/ids";
import { reduceOrder, initialOrderState } from "@core/reducer";
import type { OrderState } from "@core/types";
import { decideOnEvent, type PolicyCase, type PolicyJob, type PolicyMessage, type PolicyOrder } from "@core/policy";
import type { RosterActor, OpenCaseRef } from "@core/assignment";
import type { InboundEvent } from "@core/types";
import { applyCommands } from "./execute";

/**
 * Ingest pipeline — TX-A (doc 03 §3, doc 04 §3).
 *
 * Flow: verify signature + schema → insert receipt (always) → insert event
 * (unique dedupe_key; duplicate ⇒ receipt only, stop) → match tracking→order
 * (else quarantine) → reduce → policy → execute commands, all in ONE transaction.
 *
 * Returns a receipt outcome the route/webhook can serialise.
 */

export interface IngestDeps {
  client: PrismaClient;
  webhookSecret: string;
  idGen: IdGen;
  config: { followUpMinutes: number; escalateAfterMisses: number };
  /** Timestamp tolerance in seconds; 0 disables (replay). */
  signatureToleranceSeconds?: number;
}

export type IngestOutcome =
  | "ACCEPTED_NEW"
  | "ACCEPTED_APPLIED"
  | "DUPLICATE_IDENTICAL"
  | "DUPLICATE_CONFLICTING"
  | "NOOP"
  | "QUARANTINED"
  | "REJECTED_SIGNATURE"
  | "REJECTED_SCHEMA";

export interface IngestResult {
  receiptId: string;
  outcome: IngestOutcome;
  eventId: string | null;
  httpStatus: number;
  material: boolean;
  flags: string[];
}

export interface IngestInput {
  source: "COURIER" | "ORDER_FEED";
  rawBody: string;
  signatureHeader: string | null;
  event: InboundEvent; // already mapped + schema-validated by the caller
}

export async function handleInbound(deps: IngestDeps, input: IngestInput): Promise<IngestResult> {
  const { client, webhookSecret, idGen, config } = deps;
  const now = new Date(input.event.receivedAt);

  // ---- Signature (before any side effect) ----
  const sig = verifySignature(input.signatureHeader, webhookSecret, input.rawBody, {
    toleranceSeconds: deps.signatureToleranceSeconds ?? 0,
    nowMs: now.getTime(),
  });

  if (!sig.ok) {
    // Record the rejected receipt (no event, no effects), then return 401.
    return inTransaction(client, async (tx) => {
      const receiptId = idGen.next("rc_");
      await tx.ingestReceipt.create({
        data: receipt(now, input, {
          id: receiptId,
          signatureOk: false,
          outcome: "REJECTED_SIGNATURE",
          httpStatus: 401,
        }),
      });
      await writeAudit(tx, {
        at: input.event.receivedAt,
        merchantId: merchantIdFor(input),
        kind: "INPUT",
        actorType: "SYSTEM",
        actorId: "ingress",
        summary: `delivery rejected: ${sig.reason}`,
        details: { reason: sig.reason },
      });
      return {
        receiptId,
        outcome: "REJECTED_SIGNATURE" as const,
        eventId: null,
        httpStatus: 401,
        material: false,
        flags: [],
      };
    });
  }

  return inTransaction(client, async (tx) => {
    const merchantId = merchantIdFor(input);

    // ---- Match (order feed creates/binds; courier resolves tracking→order) ----
    const match = await matchEvent(tx, merchantId, input.event, idGen);

    // ---- L1 dedupe: insert delivery receipt (always) and event (unique key) ----
    const receiptId = idGen.next("rc_");
    let seenBefore = false;

    try {
      await tx.event.create({
        data: {
          id: idGen.next("ev_"),
          merchantId,
          seq: input.event.seq,
          source: input.event.source,
          kind: input.event.kind,
          dedupeKey: input.event.dedupeKey,
          entityKey: input.event.entityKey,
          payloadJson: JSON.stringify(input.event.payload),
          payloadHash: input.event.payloadHash,
          occurredAt: input.event.occurredAt ? new Date(input.event.occurredAt) : null,
          receivedAt: now,
          status: "RECEIVED",
          orderId: match.orderId,
        },
      });
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      seenBefore = true;
    }

    if (seenBefore) {
      const existing = await tx.event.findUnique({
        where: { merchantId_dedupeKey: { merchantId, dedupeKey: input.event.dedupeKey } },
      });
      const identical = existing?.payloadHash === input.event.payloadHash;
      const outcome: IngestOutcome = identical ? "DUPLICATE_IDENTICAL" : "DUPLICATE_CONFLICTING";
      await tx.ingestReceipt.create({
        data: receipt(now, input, {
          id: receiptId,
          signatureOk: true,
          outcome,
          httpStatus: 200,
          eventId: existing?.id ?? null,
        }),
      });
      await writeAudit(tx, {
        at: input.event.receivedAt,
        merchantId,
        kind: "INPUT",
        actorType: "SYSTEM",
        actorId: "ingress",
        subjectOrder: match.externalOrderId ?? null,
        summary: `duplicate ${input.event.dedupeKey} ignored (${identical ? "identical" : "conflicting"})`,
        details: { dedupeKey: input.event.dedupeKey, outcome },
        causedByEventId: existing?.id ?? null,
      });
      return {
        receiptId,
        outcome,
        eventId: existing?.id ?? null,
        httpStatus: 200,
        material: false,
        flags: [],
      };
    }

    const eventRow = await tx.event.findUnique({
      where: { merchantId_dedupeKey: { merchantId, dedupeKey: input.event.dedupeKey } },
    });

    // ---- R7: unmatched courier event ⇒ quarantine ----
    if (input.event.source === "COURIER" && !match.orderId) {
      await tx.event.update({ where: { id: eventRow!.id }, data: { status: "QUARANTINED" } });
      await tx.ingestReceipt.create({
        data: receipt(now, input, {
          id: receiptId,
          signatureOk: true,
          outcome: "QUARANTINED",
          httpStatus: 200,
          eventId: eventRow!.id,
        }),
      });
      await writeAudit(tx, {
        at: input.event.receivedAt,
        merchantId,
        kind: "INPUT",
        actorType: "SYSTEM",
        actorId: "ingress",
        summary: `event quarantined (no order for tracking ${input.event.entityKey})`,
        details: { entityKey: input.event.entityKey },
        causedByEventId: eventRow!.id,
      });
      return {
        receiptId,
        outcome: "QUARANTINED",
        eventId: eventRow!.id,
        httpStatus: 200,
        material: false,
        flags: [],
      };
    }

    // ---- Reduce ----
    const before = match.order ? toOrderState(match.order as OrderRow) : initialOrderState();
    const reduced = reduceOrder(before, input.event);

    if (match.order) {
      // R6: a NOOP (no material change) must not bump the version or run policy.
      if (reduced.material) {
        await tx.order.update({
          where: { id: match.order.id },
          data: {
            lifecycle: reduced.state.lifecycle,
            exception: reduced.state.exception,
            etaState: reduced.state.etaState,
            eta: reduced.state.eta ? new Date(reduced.state.eta) : null,
            paymentStatus: reduced.state.paymentStatus,
            trackingId: reduced.state.trackingId,
            lastCourierEventId: reduced.state.lastCourierEventId,
            lastCourierAt: reduced.state.lastCourierAt ? new Date(reduced.state.lastCourierAt) : null,
            lastCourierRank: reduced.state.lastCourierKey?.[1] ?? null,
            lastCourierSeq: reduced.state.lastCourierKey?.[2] ?? null,
            closedAt: reduced.state.closedAt ? new Date(reduced.state.closedAt) : null,
            version: { increment: 1 },
          },
        });
      }
    } else if (match.createOrder) {
      // Order feed first sighting — create the projection.
      await tx.order.create({
        data: {
          id: match.newOrderId!,
          merchantId,
          externalOrderId: match.externalOrderId!,
          trackingId: reduced.state.trackingId,
          paymentStatus: reduced.state.paymentStatus,
          lifecycle: reduced.state.lifecycle,
          exception: reduced.state.exception,
          etaState: reduced.state.etaState,
          eta: reduced.state.eta ? new Date(reduced.state.eta) : null,
          provenanceJson: "{}",
          version: 1,
        },
      });
      match.orderId = match.newOrderId!;
    }

    const orderStatus = reduced.material
      ? "APPLIED"
      : reduced.flags.includes("LATE_STALE")
        ? "LATE_STALE"
        : "NOOP";
    await tx.event.update({
      where: { id: eventRow!.id },
      data: { status: orderStatus, orderId: match.orderId },
    });
    await tx.ingestReceipt.create({
      data: receipt(now, input, {
        id: receiptId,
        signatureOk: true,
        outcome: reduced.material ? "ACCEPTED_APPLIED" : "NOOP",
        httpStatus: 200,
        eventId: eventRow!.id,
      }),
    });

    if (reduced.material) {
      await writeAudit(tx, {
        at: input.event.receivedAt,
        merchantId,
        kind: "STATE_CHANGE",
        actorType: "SYSTEM",
        actorId: "reducer:v1",
        subjectOrder: match.externalOrderId ?? null,
        summary: `order ${before.lifecycle}→${reduced.state.lifecycle} · exception ${before.exception}→${reduced.state.exception}`,
        details: { flags: reduced.flags },
        causedByEventId: eventRow!.id,
      });
    } else {
      await writeAudit(tx, {
        at: input.event.receivedAt,
        merchantId,
        kind: "INPUT",
        actorType: "SYSTEM",
        actorId: "reducer:v1",
        subjectOrder: match.externalOrderId ?? null,
        summary: `event no-op (${reduced.flags.join(",")})`,
        details: { flags: reduced.flags },
        causedByEventId: eventRow!.id,
      });
    }

    // ---- Policy + execute (same transaction) ----
    if (match.orderId) {
      const policyCtx = await buildEventContext(tx, {
        merchantId,
        orderId: match.orderId,
        now: input.event.receivedAt,
        eventId: eventRow!.id,
        config,
      });
      const commands = decideOnEvent(policyCtx);
      if (commands.length > 0) {
        await writeAudit(tx, {
          at: input.event.receivedAt,
          merchantId,
          kind: "DECISION",
          actorType: "SYSTEM",
          actorId: "policy:v1",
          subjectOrder: match.externalOrderId ?? null,
          summary: `policy decided ${commands.length} command(s)`,
          details: { kinds: commands.map((c) => c.kind) },
          causedByEventId: eventRow!.id,
        });
        await applyCommands(tx, {
          merchantId,
          orderId: match.orderId,
          externalOrderId: match.externalOrderId ?? "",
          eventId: eventRow!.id,
          now: input.event.receivedAt,
          idGen,
        }, commands);
      }
    }

    return {
      receiptId,
      outcome: reduced.material ? "ACCEPTED_APPLIED" : "NOOP",
      eventId: eventRow!.id,
      httpStatus: 200,
      material: reduced.material,
      flags: reduced.flags,
    };
  });
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

type OrderRow = Prisma.OrderGetPayload<Record<string, never>>;

interface MatchResult {
  orderId: string | null;
  externalOrderId: string | null;
  order: OrderRow | null;
  createOrder: boolean;
  newOrderId?: string;
}

async function matchEvent(
  tx: Db,
  merchantId: string,
  event: InboundEvent,
  idGen: IdGen,
): Promise<MatchResult> {
  if (event.source === "ORDER_FEED") {
    const externalOrderId = event.orderId!;
    const existing = await tx.order.findUnique({
      where: { merchantId_externalOrderId: { merchantId, externalOrderId } },
    });
    if (existing) {
      return { orderId: existing.id, externalOrderId, order: existing, createOrder: false };
    }
    return { orderId: null, externalOrderId, order: null, createOrder: true, newOrderId: idGen.next("ord_") };
  }

  // Courier: resolve tracking_id → order.
  const order = await tx.order.findUnique({
    where: { merchantId_trackingId: { merchantId, trackingId: event.entityKey } },
  });
  if (order) {
    return { orderId: order.id, externalOrderId: order.externalOrderId, order, createOrder: false };
  }
  return { orderId: null, externalOrderId: null, order: null, createOrder: false };
}

// ---------------------------------------------------------------------------
// Policy context assembly
// ---------------------------------------------------------------------------

async function buildEventContext(
  tx: Db,
  args: { merchantId: string; orderId: string; now: string; eventId: string; config: IngestDeps["config"] },
) {
  const order = await tx.order.findUniqueOrThrow({ where: { id: args.orderId } });
  const cases = await tx.supportCase.findMany({ where: { orderId: args.orderId } });
  const allCases: OpenCaseRef[] = cases.map((c) => ({
    ownerId: c.ownerId,
    ownership: c.ownership as PolicyCase["ownership"],
    status: c.status,
    episode: c.episode,
  }));
  const active = cases.find((c) => c.status === "OPEN") ?? null;

  const messages: PolicyMessage[] = active
    ? (
        await tx.customerMessage.findMany({ where: { caseId: active.id } })
      ).map((m) => ({
        id: m.id,
        caseId: m.caseId,
        status: m.status,
        ageMinutes: 0,
      }))
    : [];

  const jobs: PolicyJob[] = active
    ? (await tx.scheduledJob.findMany({ where: { caseId: active.id } })).map((j) => ({
        id: j.id,
        caseId: j.caseId,
        kind: j.kind,
        status: j.status,
        runAt: j.runAt.toISOString(),
      }))
    : [];

  const actors: RosterActor[] = (await tx.actor.findMany({ where: { merchantId: args.merchantId } })).map(
    (a) => ({ id: a.id, name: a.name, role: a.role, onDuty: a.onDuty }),
  );

  const policyOrder: PolicyOrder = {
    id: order.id,
    externalOrderId: order.externalOrderId,
    lifecycle: order.lifecycle as PolicyOrder["lifecycle"],
    exception: order.exception as PolicyOrder["exception"],
    etaState: order.etaState as PolicyOrder["etaState"],
    eta: order.eta ? order.eta.toISOString() : null,
    paymentStatus: order.paymentStatus as PolicyOrder["paymentStatus"],
    version: order.version,
    closedAt: order.closedAt ? order.closedAt.toISOString() : null,
  };

  const policyCase: PolicyCase | null = active
    ? {
        id: active.id,
        status: active.status,
        ownership: active.ownership as PolicyCase["ownership"],
        ownerId: active.ownerId,
        ackedAt: active.ackedAt ? active.ackedAt.toISOString() : null,
        missedAcks: active.missedAcks,
        escalationLevel: active.escalationLevel,
        nextDueAt: active.nextDueAt ? active.nextDueAt.toISOString() : null,
        version: active.version,
        orderId: active.orderId,
      }
    : null;

  return {
    order: policyOrder,
    activeCase: policyCase,
    messages,
    jobs,
    actors,
    allCases,
    now: args.now,
    eventId: args.eventId,
    config: args.config,
  };
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function merchantIdFor(input: IngestInput): string {
  // Single-tenant pilot; the merchant column is kept for future multi-tenancy.
  void input;
  return "m_demo";
}

function toOrderState(order: OrderRow): OrderState {
  return {
    lifecycle: order.lifecycle as OrderState["lifecycle"],
    exception: order.exception as OrderState["exception"],
    etaState: order.etaState as OrderState["etaState"],
    eta: order.eta ? order.eta.toISOString() : null,
    paymentStatus: order.paymentStatus as OrderState["paymentStatus"],
    trackingId: order.trackingId,
    lastCourierKey:
      order.lastCourierAt && order.lastCourierRank !== null && order.lastCourierSeq !== null
        ? [order.lastCourierAt.getTime(), order.lastCourierRank, order.lastCourierSeq]
        : null,
    lastCourierEventId: order.lastCourierEventId,
    lastCourierAt: order.lastCourierAt ? order.lastCourierAt.toISOString() : null,
    closedAt: order.closedAt ? order.closedAt.toISOString() : null,
  };
}

interface ReceiptOverrides {
  id: string;
  signatureOk: boolean;
  outcome: IngestOutcome;
  httpStatus: number;
  eventId?: string | null;
}

function receipt(now: Date, input: IngestInput, o: ReceiptOverrides) {
  return {
    id: o.id,
    merchantId: merchantIdFor(input),
    source: input.source,
    claimedEventId: (input.event.payload as { event_id?: string }).event_id ?? null,
    payloadHash: input.event.payloadHash,
    receivedAt: now,
    signatureOk: o.signatureOk,
    outcome: o.outcome,
    eventId: o.eventId ?? null,
    httpStatus: o.httpStatus,
  };
}
