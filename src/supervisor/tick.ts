import type { PrismaClient } from "@prisma/client";
import { inTransaction, type Db } from "@infra/db";
import { writeAudit } from "@infra/audit";
import { claimNextDue, completeJob, requeueExpiredJobs } from "@infra/scheduler";
import type { IdGen } from "@infra/ids";
import {
  decideOnTick,
  type PolicyCase,
  type PolicyMessage,
  type PolicyOrder,
  type PolicyTickContext,
} from "@core/policy";
import type { RosterActor } from "@core/assignment";
import { applyCommands } from "./execute";

/**
 * Tick orchestration (doc 03 §9, doc 08 §2 "10:20").
 *
 * `onTick(now)` claims the next due job(s) it handles (FOLLOW_UP, ESCALATE_CHECK),
 * re-reads state, runs policy, and applies commands. AGENT_RUN jobs are handled
 * separately (Step 8). Claiming is fenced by attempt; completion is a no-op if a
 * stale worker lost its lease.
 *
 * In the replay, AGENT_RUN jobs are drained deterministically by calling the
 * agent runner directly; the tick here focuses on the clock-driven follow-ups.
 */

export interface TickDeps {
  client: PrismaClient;
  idGen: IdGen;
  config: { followUpMinutes: number; escalateAfterMisses: number };
  /** Job kinds this tick consumes. Default: FOLLOW_UP + ESCALATE_CHECK. */
  kinds?: string[];
  maxJobs?: number;
}

export interface TickResult {
  claimed: number;
  applied: number;
  skipped: number;
}

export async function onTick(deps: TickDeps, nowIso: string): Promise<TickResult> {
  const { client, idGen, config } = deps;
  const kinds = deps.kinds ?? ["FOLLOW_UP", "ESCALATE_CHECK"];
  const now = new Date(nowIso);

  // Recovery: re-queue jobs whose lease expired (safe before claiming).
  await requeueExpiredJobs(client, now);

  let claimed = 0;
  let applied = 0;
  let skipped = 0;
  const max = deps.maxJobs ?? 100;

  for (let i = 0; i < max; i++) {
    const job = await claimNextDue(client, now, { kinds });
    if (!job) break;
    claimed++;

    const outcome = await runFollowUp(client, { idGen, config }, job, nowIso);
    if (outcome) applied++;
    else skipped++;
  }

  return { claimed, applied, skipped };
}

type Claimed = Awaited<ReturnType<typeof claimNextDue>>;

async function runFollowUp(
  client: PrismaClient,
  tooling: { idGen: IdGen; config: TickDeps["config"] },
  job: NonNullable<Claimed>,
  nowIso: string,
): Promise<boolean> {
  return inTransaction(client, async (tx) => {
    const kase = await tx.supportCase.findUnique({ where: { id: job.caseId } });
    const order = kase ? await tx.order.findUnique({ where: { id: kase.orderId } }) : null;

    // Defence in depth: nothing to do if the case/order is gone or closed.
    // NB: use `tx` (not `client`) inside the transaction — SQLite has one writer,
    // so touching the outer client here would self-deadlock (P1008).
    if (!kase || !order || kase.status !== "OPEN") {
      await completeJob(tx, job.id, job.attempt, "DONE");
      await writeAudit(tx, {
        at: nowIso,
        merchantId: job.merchantId,
        kind: "INPUT",
        actorType: "SYSTEM",
        actorId: "scheduler",
        summary: `tick: job ${job.id} skipped (case not open)`,
        details: { jobId: job.id },
      });
      return false;
    }

    const messages: PolicyMessage[] = (
      await tx.customerMessage.findMany({ where: { caseId: kase.id } })
    ).map((m) => ({ id: m.id, caseId: m.caseId, status: m.status, ageMinutes: 0 }));

    const jobs = (await tx.scheduledJob.findMany({ where: { caseId: kase.id } })).map((j) => ({
      id: j.id,
      caseId: j.caseId,
      kind: j.kind,
      status: j.status,
      runAt: j.runAt.toISOString(),
    }));

    const actors: RosterActor[] = (
      await tx.actor.findMany({ where: { merchantId: job.merchantId } })
    ).map((a) => ({ id: a.id, name: a.name, role: a.role, onDuty: a.onDuty }));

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
    const policyCase: PolicyCase = {
      id: kase.id,
      status: kase.status,
      ownership: kase.ownership as PolicyCase["ownership"],
      ownerId: kase.ownerId,
      ackedAt: kase.ackedAt ? kase.ackedAt.toISOString() : null,
      missedAcks: kase.missedAcks,
      escalationLevel: kase.escalationLevel,
      nextDueAt: kase.nextDueAt ? kase.nextDueAt.toISOString() : null,
      version: kase.version,
      orderId: kase.orderId,
    };

    const ctx: PolicyTickContext = {
      job: { id: job.id, caseId: kase.id, kind: job.kind, status: "RUNNING", runAt: job.runAt.toISOString() },
      order: policyOrder,
      case: policyCase,
      messages,
      jobs,
      actors,
      now: nowIso,
      config: tooling.config,
    };

    const commands = decideOnTick(ctx);
    const escalated = commands.some((c) => c.kind === "AddNote" && c.noteKind === "SYSTEM");

    // A tick counts as a missed-ack; escalate the level when the threshold is passed.
    await tx.supportCase.update({
      where: { id: kase.id },
      data: {
        missedAcks: { increment: 1 },
        ...(escalated ? { escalationLevel: { increment: 1 } } : {}),
        version: { increment: 1 },
      },
    });

    if (commands.length > 0) {
      await writeAudit(tx, {
        at: nowIso,
        merchantId: job.merchantId,
        kind: "DECISION",
        actorType: "SYSTEM",
        actorId: "policy:v1",
        subjectOrder: order.externalOrderId,
        subjectCase: kase.id,
        summary: `tick policy decided ${commands.length} command(s)`,
        details: { kinds: commands.map((c) => c.kind) },
      });
      await applyCommands(
        tx,
        {
          merchantId: job.merchantId,
          orderId: order.id,
          externalOrderId: order.externalOrderId,
          eventId: null,
          now: nowIso,
          idGen: tooling.idGen,
          correlationId: `tick_${job.id}`,
        },
        commands,
      );
    }

    await completeJob(tx, job.id, job.attempt, "DONE");
    return true;
  });
}

/** Convenience used by tests/replay: run all due jobs until none remain. */
export async function drainTicks(deps: TickDeps, nowIso: string): Promise<TickResult> {
  const total: TickResult = { claimed: 0, applied: 0, skipped: 0 };
  for (let i = 0; i < 1000; i++) {
    const r = await onTick(deps, nowIso);
    total.claimed += r.claimed;
    total.applied += r.applied;
    total.skipped += r.skipped;
    if (r.claimed === 0) break;
  }
  return total;
}

export type { Db };
