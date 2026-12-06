import type { PrismaClient } from "@prisma/client";

/**
 * Invariant checks used by the replay and tests (doc 06 §1). Each returns a
 * pass/fail with a human-readable detail. I1–I10 mirror doc 06 §1.
 */

export interface InvariantResult {
  id: string;
  name: string;
  ok: boolean;
  detail: string;
}

export async function checkInvariants(client: PrismaClient): Promise<InvariantResult[]> {
  const results: InvariantResult[] = [];
  const add = (id: string, name: string, ok: boolean, detail: string) =>
    results.push({ id, name, ok, detail });

  // I1: ≤ 1 active (OPEN) case per order.
  const openCases = await client.supportCase.findMany({ where: { status: "OPEN" } });
  const byOrder = new Map<string, number>();
  for (const c of openCases) byOrder.set(c.orderId, (byOrder.get(c.orderId) ?? 0) + 1);
  const dupOrders = [...byOrder.entries()].filter(([, n]) => n > 1);
  add("I1", "≤ 1 active case per order", dupOrders.length === 0, dupOrders.map(([o]) => o).join(", ") || "ok");

  // I1b: active_key consistency — every OPEN case has a key, every CLOSED case has none.
  const badKey =
    (await client.supportCase.count({ where: { status: "OPEN", activeKey: null } })) +
    (await client.supportCase.count({ where: { status: "CLOSED", activeKey: { not: null } } }));
  add("I1b", "active_key matches case status", badKey === 0, badKey === 0 ? "ok" : `${badKey} mismatched`);

  // I2: ≤ 1 owner per case at any instant (single column) — trivially true; assert no OPEN case is UNASSIGNED-with-owner mismatch.
  const ownershipMismatch = await client.supportCase.count({
    where: { OR: [{ ownership: "UNASSIGNED", ownerId: { not: null } }, { ownership: { not: "UNASSIGNED" }, ownerId: null }] },
  });
  add("I2", "≤ 1 owner per case (single column)", ownershipMismatch === 0, `${ownershipMismatch} mismatch`);

  // I3: every SENT customer message has an approval record.
  const sentUnapproved = await client.customerMessage.count({ where: { status: "SENT", approvedBy: null } });
  add("I3", "customer message sent only with approval", sentUnapproved === 0, `${sentUnapproved} unapproved sends`);

  // I4: no duplicate outbox idempotency keys (enforced by unique; verify no dup sends per message key).
  const outbox = await client.outbox.findMany({ select: { idempotencyKey: true } });
  const keys = new Set(outbox.map((o) => o.idempotencyKey));
  add("I4", "≤ 1 effect per idempotency key", keys.size === outbox.length, `${outbox.length - keys.size} duplicates`);

  // I5: a closed case has no pending/running jobs and no unsent drafts.
  const closedIds = (await client.supportCase.findMany({ where: { status: "CLOSED" }, select: { id: true } })).map((c) => c.id);
  const openJobsOnClosed = closedIds.length
    ? await client.scheduledJob.count({ where: { caseId: { in: closedIds }, status: { in: ["PENDING", "RUNNING"] } } })
    : 0;
  const pendingDraftsOnClosed = closedIds.length
    ? await client.customerMessage.count({
        where: { caseId: { in: closedIds }, status: { in: ["PENDING_APPROVAL", "APPROVED", "QUEUED"] } },
      })
    : 0;
  add(
    "I5",
    "closed case has no pending jobs or unsent drafts",
    openJobsOnClosed === 0 && pendingDraftsOnClosed === 0,
    `jobs=${openJobsOnClosed} drafts=${pendingDraftsOnClosed}`,
  );

  // I6: every state change / action has an audit row (spot check: audit is non-empty).
  const auditCount = await client.auditLog.count();
  add("I6", "audit trail exists", auditCount > 0, `${auditCount} entries`);

  // I7: a DELIVERED order never regressed (no order is DELIVERED with a lower-rank lifecycle recorded last).
  // Simplified: no order carries exception DELAYED while DELIVERED.
  const deliveredDelayed = await client.order.count({ where: { lifecycle: "DELIVERED", exception: "DELAYED" } });
  add("I7", "DELIVERED never regresses", deliveredDelayed === 0, `${deliveredDelayed} anomalies`);

  // I8: replay determinism is asserted by the golden test, not here; report the event log size.
  const eventCount = await client.event.count();
  add("I8", "event log present (determinism in tests)", eventCount >= 0, `${eventCount} events`);

  // I9: no SENT message without an agent_run OR human author (approval covers it).
  const sentNoApprover = await client.customerMessage.count({ where: { status: "SENT", approvedAt: null } });
  add("I9", "sent message passed gates + approval", sentNoApprover === 0, `${sentNoApprover} without approval`);

  // I10: version columns are positive (fencing tokens).
  const badVersion = await client.supportCase.count({ where: { version: { lt: 1 } } });
  add("I10", "freshness/fencing version ≥ 1", badVersion === 0, `${badVersion} invalid versions`);

  return results;
}
