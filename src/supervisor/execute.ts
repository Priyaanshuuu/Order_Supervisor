import type { Db } from "@infra/db";
import type { IdGen } from "@infra/ids";
import { enqueueJob, cancelJobsForCase } from "@infra/scheduler";
import { enqueueOutbox } from "@infra/outbox";
import { writeAudit } from "@infra/audit";
import type { CaseRef, Command } from "@core/types";

/**
 * Command executor (doc 03 §2): applies a policy command batch inside one
 * transaction and writes one ACTION audit entry per applied command.
 *
 * `caseRef: { openedCase: true }` is resolved to the case created by an earlier
 * OpenCase command in the same batch.
 */

export interface ExecutorContext {
  merchantId: string;
  /** External order id, used for `active_key` and audit subjects. */
  orderId: string;
  externalOrderId: string;
  eventId: string | null;
  now: string;
  idGen: IdGen;
  /** Optional correlation id for the audit trail. */
  correlationId?: string;
}

export interface ExecuteResult {
  openedCaseId: string | null;
}

export async function applyCommands(
  db: Db,
  ctx: ExecutorContext,
  commands: Command[],
): Promise<ExecuteResult> {
  let openedCaseId: string | null = null;

  const resolveCase = (ref: CaseRef): string => {
    if ("openedCase" in ref) {
      if (!openedCaseId) throw new Error("executor: openedCase ref before OpenCase");
      return openedCaseId;
    }
    return ref.caseId;
  };

  for (const cmd of commands) {
    switch (cmd.kind) {
      case "OpenCase": {
        const caseId = ctx.idGen.next("C-", 4);
        openedCaseId = caseId;
        await db.supportCase.create({
          data: {
            id: caseId,
            merchantId: ctx.merchantId,
            orderId: cmd.orderId,
            episode: cmd.episode,
            activeKey: cmd.activeKey,
            status: "OPEN",
            ownership: cmd.assignToOwnerId ? "ASSIGNED" : "UNASSIGNED",
            ownerId: cmd.assignToOwnerId ?? null,
            ownerSince: cmd.assignToOwnerId ? new Date(ctx.now) : null,
            openedByEventId: cmd.openedByEventId,
          },
        });
        await auditAction(db, ctx, caseId, "case opened", { episode: cmd.episode, rule: "R-OPEN-01" });
        break;
      }

      case "AssignOwner": {
        const caseId = resolveCase(cmd.caseRef);
        await db.supportCase.update({
          where: { id: caseId },
          data: {
            ownerId: cmd.ownerId,
            ownership: "ASSIGNED",
            ownerSince: new Date(ctx.now),
            version: { increment: 1 },
          },
        });
        await auditAction(db, ctx, caseId, `owner assigned: ${cmd.ownerId}`, { owner: cmd.ownerId });
        break;
      }

      case "ScheduleJob": {
        const caseId = resolveCase(cmd.caseRef);
        await enqueueJob(db, {
          id: ctx.idGen.next("J-"),
          merchantId: ctx.merchantId,
          caseId,
          kind: cmd.jobKind,
          runAt: cmd.runAt,
          dedupeKey: cmd.dedupeKey,
        });
        if (cmd.jobKind === "FOLLOW_UP") {
          await db.supportCase.update({
            where: { id: caseId },
            data: { nextDueAt: new Date(cmd.runAt) },
          });
        }
        await auditAction(db, ctx, caseId, `job scheduled: ${cmd.jobKind}`, {
          runAt: cmd.runAt,
          dedupeKey: cmd.dedupeKey,
        });
        break;
      }

      case "CancelJobs": {
        const caseId = resolveCase(cmd.caseRef);
        const n = await cancelJobsForCase(db, caseId, cmd.reason);
        await auditAction(db, ctx, caseId, `jobs cancelled (${n})`, { reason: cmd.reason, count: n });
        break;
      }

      case "RequestAgentRun": {
        const caseId = resolveCase(cmd.caseRef);
        await enqueueJob(db, {
          id: ctx.idGen.next("J-"),
          merchantId: ctx.merchantId,
          caseId,
          kind: "AGENT_RUN",
          runAt: ctx.now,
          dedupeKey: `agentrun:${caseId}:${cmd.triggerKey}`,
        });
        await auditAction(db, ctx, caseId, "agent run requested", { triggerKey: cmd.triggerKey });
        break;
      }

      case "InvalidateDrafts": {
        const caseId = resolveCase(cmd.caseRef);
        const drafts = await db.customerMessage.findMany({
          where: { caseId, status: { in: ["PENDING_APPROVAL", "APPROVED", "QUEUED"] } },
        });
        for (const d of drafts) {
          await db.customerMessage.update({
            where: { id: d.id },
            data: {
              status: "INVALIDATED",
              invalidatedReason: cmd.reason,
              pendingKey: null,
              version: { increment: 1 },
            },
          });
        }
        await auditAction(db, ctx, caseId, `drafts invalidated (${drafts.length})`, {
          reason: cmd.reason,
          count: drafts.length,
        });
        break;
      }

      case "CloseCase": {
        const caseId = resolveCase(cmd.caseRef);
        await db.supportCase.update({
          where: { id: caseId },
          data: {
            status: "CLOSED",
            activeKey: null,
            closeReason: cmd.reason,
            version: { increment: 1 },
          },
        });
        await auditAction(db, ctx, caseId, `case closed: ${cmd.reason}`, { reason: cmd.reason });
        break;
      }

      case "Notify": {
        const caseId = resolveCase(cmd.caseRef);
        await enqueueOutbox(db, {
          id: ctx.idGen.next("o"),
          merchantId: ctx.merchantId,
          kind: "NOTIFY_STAFF",
          idempotencyKey: cmd.dedupeKey,
          payload: { to: cmd.to, template: cmd.template, caseId },
        });
        await auditAction(db, ctx, caseId, `notify: ${cmd.template}`, { to: cmd.to });
        break;
      }

      case "AddNote": {
        const caseId = resolveCase(cmd.caseRef);
        await db.caseNote.create({
          data: {
            id: ctx.idGen.next("n"),
            caseId,
            kind: cmd.noteKind,
            author: "system",
            body: cmd.body,
            createdAt: new Date(ctx.now),
          },
        });
        await auditAction(db, ctx, caseId, `note: ${cmd.noteKind}`, { body: cmd.body });
        break;
      }
    }
  }

  return { openedCaseId };
}

async function auditAction(
  db: Db,
  ctx: ExecutorContext,
  caseId: string,
  summary: string,
  details: unknown,
): Promise<void> {
  await writeAudit(db, {
    at: ctx.now,
    merchantId: ctx.merchantId,
    kind: "ACTION",
    actorType: "SYSTEM",
    actorId: "executor:v1",
    subjectOrder: ctx.externalOrderId,
    subjectCase: caseId,
    summary,
    details,
    causedByEventId: ctx.eventId,
    correlationId: ctx.correlationId ?? (ctx.eventId ? `corr_${ctx.eventId}` : null),
  });
}
