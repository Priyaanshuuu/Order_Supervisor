import type { PrismaClient } from "@prisma/client";
import { inTransaction } from "./db";
import { writeAudit } from "./audit";
import { claimNextOutbox, markSent, markFailed } from "./outbox";
import { ConsoleNotifier, type Notifier } from "./providers/notifier-console";
import { MockWhatsApp, TimeoutError, type WhatsAppProvider } from "./providers/whatsapp-mock";

/**
 * Outbox dispatcher (doc 03 §8, doc 06 I3/I4): claims PENDING rows and performs
 * the side effect with an idempotency key. For customer messages it re-checks
 * relevance at SENDING time (case open + facts current) — an approved-then-
 * delivered message must NOT be sent (doc 06 §4 #8).
 */

export interface DispatchDeps {
  client: PrismaClient;
  notifier?: Notifier;
  whatsapp?: WhatsAppProvider;
  maxRows?: number;
}

export interface DispatchResult {
  processed: number;
  sent: number;
  skipped: number;
  failed: number;
}

export async function dispatchOutbox(deps: DispatchDeps, nowIso: string): Promise<DispatchResult> {
  const { client } = deps;
  const notifier = deps.notifier ?? new ConsoleNotifier();
  const whatsapp = deps.whatsapp ?? new MockWhatsApp();
  const now = new Date(nowIso);
  const max = deps.maxRows ?? 100;

  const result: DispatchResult = { processed: 0, sent: 0, skipped: 0, failed: 0 };

  for (let i = 0; i < max; i++) {
    const row = await claimNextOutbox(client, now);
    if (!row) break;
    result.processed++;

    const payload = JSON.parse(row.payloadJson) as Record<string, unknown>;

    if (row.kind === "NOTIFY_STAFF") {
      await notifier.notify({
        to: String(payload.to),
        template: String(payload.template),
        caseId: payload.caseId ? String(payload.caseId) : undefined,
      });
      await markSent(client, row.id, `notify:${row.id}`);
      result.sent++;
      continue;
    }

    // --- SEND_CUSTOMER_MESSAGE: re-check relevance before sending ---
    const messageId = String(payload.messageId ?? "");
    const verdict = await relevanceCheck(client, messageId);
    if (!verdict.ok) {
      await inTransaction(client, async (tx) => {
        await markFailed(tx, row.id, `relevance:${verdict.reason}`, null);
        if (verdict.messageStatus) {
          await tx.customerMessage.update({
            where: { id: messageId },
            data: { status: "INVALIDATED", invalidatedReason: verdict.reason, pendingKey: null },
          });
        }
        await writeAudit(tx, {
          at: nowIso,
          merchantId: row.merchantId,
          kind: "ACTION",
          actorType: "SYSTEM",
          actorId: "outbox",
          subjectCase: verdict.caseId ?? null,
          summary: `send suppressed at dispatch: ${verdict.reason}`,
          details: { outboxId: row.id, messageId, reason: verdict.reason },
        });
      });
      result.skipped++;
      continue;
    }

    try {
      const { providerRef } = await whatsapp.send({
        to: String(payload.to ?? ""),
        text: String(payload.text ?? ""),
        idempotencyKey: row.idempotencyKey,
      });
      await inTransaction(client, async (tx) => {
        await markSent(tx, row.id, providerRef);
        await tx.customerMessage.update({
          where: { id: messageId },
          data: { status: "SENT", providerMessageId: providerRef, pendingKey: null, version: { increment: 1 } },
        });
        await writeAudit(tx, {
          at: nowIso,
          merchantId: row.merchantId,
          kind: "ACTION",
          actorType: "SYSTEM",
          actorId: "outbox",
          subjectCase: verdict.caseId ?? null,
          summary: `customer message sent (${providerRef})`,
          details: { outboxId: row.id, messageId, providerRef },
        });
      });
      result.sent++;
    } catch (err) {
      const ambiguous = err instanceof TimeoutError;
      await inTransaction(client, async (tx) => {
        if (ambiguous) {
          // Send status unknown — reconcile before any retry (doc 06 #16).
          await tx.outbox.update({
            where: { id: row.id },
            data: { status: "SEND_UNKNOWN", lastError: "timeout" },
          });
          await tx.customerMessage.update({ where: { id: messageId }, data: { status: "SEND_UNKNOWN" } });
        } else {
          const next = new Date(now.getTime() + 5_000);
          await markFailed(tx, row.id, err instanceof Error ? err.message : "send failed", next);
        }
      });
      result.failed++;
    }
  }

  return result;
}

interface RelevanceVerdict {
  ok: boolean;
  reason: string;
  caseId?: string;
  messageStatus?: string;
}

async function relevanceCheck(client: PrismaClient, messageId: string): Promise<RelevanceVerdict> {
  const msg = await client.customerMessage.findUnique({ where: { id: messageId } });
  if (!msg) return { ok: false, reason: "MESSAGE_NOT_FOUND" };
  if (msg.status !== "APPROVED" && msg.status !== "QUEUED") {
    return { ok: false, reason: `MESSAGE_${msg.status}`, caseId: msg.caseId, messageStatus: msg.status };
  }
  const kase = await client.supportCase.findUnique({ where: { id: msg.caseId } });
  if (!kase || kase.status !== "OPEN") {
    return { ok: false, reason: "CASE_CLOSED", caseId: msg.caseId, messageStatus: msg.status };
  }
  const order = await client.order.findUnique({ where: { id: kase.orderId } });
  // Facts current at send time: the order facts must not have moved since approval.
  if (!order || order.version !== msg.basisOrderVersion) {
    return { ok: false, reason: "FACTS_CHANGED", caseId: msg.caseId, messageStatus: msg.status };
  }
  return { ok: true, reason: "OK", caseId: kase.id };
}

/** Run dispatch until no PENDING rows remain (replay helper). */
export async function drainOutbox(deps: DispatchDeps, nowIso: string): Promise<DispatchResult> {
  const total: DispatchResult = { processed: 0, sent: 0, skipped: 0, failed: 0 };
  for (let i = 0; i < 1000; i++) {
    const r = await dispatchOutbox(deps, nowIso);
    total.processed += r.processed;
    total.sent += r.sent;
    total.skipped += r.skipped;
    total.failed += r.failed;
    if (r.processed === 0) break;
  }
  return total;
}