import type { PrismaClient } from "@prisma/client";
import { inTransaction } from "@infra/db";
import { writeAudit } from "@infra/audit";
import type { IdGen } from "@infra/ids";
import { buildFactsPacket, factsHash, contentHash, type PacketTimelineEntry } from "@core/facts";
import { runGates, type SupervisorDecision } from "@core/gates";
import { templateDecision } from "@core/templates";
import type { LlmGateway } from "@infra/llm/gateway";
import { applyCommands } from "./execute";

/**
 * Agent run (doc 03 §3 step 7, doc 05 §2).
 *
 * Built OUTSIDE the transaction (packet is a pure read), the LLM is called
 * OUTSIDE the transaction (ADR-4), and the result is committed only if the case
 * is still open and the order version is still the basis (TX-B version check).
 * Gates run before commit; failure ⇒ one repair retry ⇒ template fallback.
 */

export interface AgentRunDeps {
  client: PrismaClient;
  gateway: LlmGateway;
  idGen: IdGen;
  config: { followUpMinutes: number; escalateAfterMisses: number };
}

export interface AgentRunOutcome {
  caseId: string;
  gateResult: "PASS" | "REPAIRED" | "FELL_BACK" | "STALE" | "NOOP";
  messageId: string | null;
  source: string;
}

export async function runAgentForCase(
  deps: AgentRunDeps,
  args: { caseId: string; triggerKey: string; nowIso: string },
): Promise<AgentRunOutcome> {
  const { client, gateway, idGen } = deps;

  // --- Read + build facts packet (outside any transaction) ---
  const kase = await client.supportCase.findUnique({ where: { id: args.caseId } });
  if (!kase || kase.status !== "OPEN") {
    return { caseId: args.caseId, gateResult: "NOOP", messageId: null, source: "-" };
  }
  const order = await client.order.findUniqueOrThrow({ where: { id: kase.orderId } });
  const owner = kase.ownerId ? await client.actor.findUnique({ where: { id: kase.ownerId } }) : null;
  const approver = await client.actor.findFirst({
    where: { merchantId: kase.merchantId, role: "APPROVER" },
  });

  const basisVersion = order.version;
  const timeline = await buildTimeline(client, kase.id);
  const packet = buildFactsPacket({
    caseId: kase.id,
    order: {
      externalOrderId: order.externalOrderId,
      paymentStatus: order.paymentStatus,
      lifecycle: order.lifecycle,
      exception: order.exception,
    },
    eta: {
      state: order.etaState as "UNKNOWN" | "KNOWN",
      value: order.eta ? order.eta.toISOString() : null,
    },
    lastCourierAt: order.lastCourierAt ? order.lastCourierAt.toISOString() : null,
    nowMs: Date.parse(args.nowIso),
    timeline,
    ownership: {
      ownerFirst: owner?.name ?? null,
      acknowledged: kase.ackedAt !== null,
      approver: approver?.name ?? null,
    },
    conflicts: [],
  });
  const fh = factsHash(packet);

  // --- Call LLM (outside any transaction), gate the output ---
  // Only a PASS is accepted. A REPAIR earns ONE retry; a REJECT/FORCED or a
  // second failure falls back to the deterministic template (doc 05 §2, §11).
  // An LLM error (unavailable) falls back immediately — no retry.
  let decision: SupervisorDecision | null = null;
  let source = "TEMPLATE";
  let model = "template";
  let repaired = false;
  let attempt = 0;

  for (;;) {
    let res;
    try {
      res = await gateway.run(packet);
    } catch {
      break; // LLM unavailable → template
    }
    const g = runGates(res.decision, packet);
    if (g.outcome === "PASS") {
      decision = res.decision;
      source = res.source;
      model = res.model;
      break;
    }
    if (g.outcome === "REPAIR" && attempt === 0) {
      attempt++;
      repaired = true;
      continue; // one repair retry
    }
    break; // REJECT / FORCED / REPAIR twice → template
  }

  if (!decision) {
    decision = templateDecision(packet) as SupervisorDecision;
    source = "TEMPLATE";
    model = "template";
  }

  // --- TX-B: commit only if basis still current and case still open ---
  return inTransaction(client, async (tx) => {
    const freshCase = await tx.supportCase.findUnique({ where: { id: kase.id } });
    const freshOrder = await tx.order.findUnique({ where: { id: order.id } });
    if (!freshCase || freshCase.status !== "OPEN" || !freshOrder || freshOrder.version !== basisVersion) {
      await writeAudit(tx, {
        at: args.nowIso,
        merchantId: kase.merchantId,
        kind: "DECISION",
        actorType: "SYSTEM",
        actorId: "agent:v1",
        subjectOrder: order.externalOrderId,
        subjectCase: kase.id,
        summary: "agent run STALE (basis changed during call)",
        details: { basisVersion, currentVersion: freshOrder?.version },
      });
      return { caseId: kase.id, gateResult: "STALE" as const, messageId: null, source };
    }

    const runId = idGen.next("R-");
    const gateResult =
      source === "TEMPLATE" ? "FELL_BACK" : repaired ? "REPAIRED" : "PASS";

    await tx.agentRun.create({
      data: {
        id: runId,
        caseId: kase.id,
        triggerKey: args.triggerKey,
        basisOrderVersion: basisVersion,
        factsHash: fh,
        model,
        promptVersion: "v1",
        tokensIn: 0,
        tokensOut: 0,
        latencyMs: 0,
        outputJson: JSON.stringify(decision),
        gateResult,
        status: "DONE",
      },
    });

    let messageId: string | null = null;
    const msg = decision.customer_message;
    if (msg && msg.text) {
      messageId = idGen.next("m");
      const ch = contentHash(msg.text);
      await tx.customerMessage.create({
        data: {
          id: messageId,
          caseId: kase.id,
          seq: (await tx.customerMessage.count({ where: { caseId: kase.id } })) + 1,
          status: "PENDING_APPROVAL",
          body: msg.text,
          generatedBy: source === "TEMPLATE" ? "TEMPLATE" : "LLM",
          agentRunId: runId,
          basisOrderVersion: basisVersion,
          factsHash: fh,
          contentHash: ch,
          pendingKey: `case:${kase.id}`,
        },
      });
    }

    // Report note (internal — no approval needed, doc 02 §8).
    await tx.caseNote.create({
      data: {
        id: idGen.next("n"),
        caseId: kase.id,
        kind: "REPORT",
        author: "agent",
        body: `REPORT v1 · basis ordv${basisVersion} · facts ${fh}\n${decision.assessment.summary}\nWHY: ${decision.assessment.why}\nNEXT: ${decision.next_step_for_owner}`,
        createdAt: new Date(args.nowIso),
      },
    });

    await writeAudit(tx, {
      at: args.nowIso,
      merchantId: kase.merchantId,
      kind: "DECISION",
      actorType: "SYSTEM",
      actorId: "agent:v1",
      subjectOrder: order.externalOrderId,
      subjectCase: kase.id,
      summary: `agent run ${gateResult} (source=${source}); draft ${messageId ?? "none"}`,
      details: { factsHash: fh, gate: gateResult, source },
    });

    // Approval-queue nudge for the approver (outbox).
    if (messageId) {
      await applyCommands(
        tx,
        {
          merchantId: kase.merchantId,
          orderId: order.id,
          externalOrderId: order.externalOrderId,
          eventId: null,
          now: args.nowIso,
          idGen,
          correlationId: `agent_${runId}`,
        },
        [
          {
            kind: "Notify",
            caseRef: { caseId: kase.id },
            to: approver?.id ?? "APPROVER",
            template: "APPROVAL_WAITING",
            dedupeKey: `notify:${kase.id}:approval_waiting`,
          },
        ],
      );
    }

    return { caseId: kase.id, gateResult, messageId, source };
  });
}

async function buildTimeline(client: PrismaClient, caseId: string): Promise<PacketTimelineEntry[]> {
  const kase = await client.supportCase.findUniqueOrThrow({ where: { id: caseId } });
  const events = await client.event.findMany({
    where: { orderId: kase.orderId },
    orderBy: { seq: "asc" },
    take: 50,
  });
  return events.map((e) => {
    const p = JSON.parse(e.payloadJson) as Record<string, unknown>;
    const text =
      e.source === "COURIER"
        ? `Courier reported status "${String(p.status)}"${
            "revised_eta" in p ? ` (revised_eta=${p.revised_eta === null ? "null" : String(p.revised_eta)})` : ""
          }`
        : `Order ${String(p.order_id)} created with tracking ${String(p.tracking_id)}; payment ${String(p.payment)}`;
    return {
      ref: e.id,
      at: (e.occurredAt ?? e.receivedAt).toISOString(),
      source: e.source.toLowerCase(),
      text,
    };
  });
}