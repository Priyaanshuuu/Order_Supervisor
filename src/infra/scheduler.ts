import type { Db } from "./db";
import { busyRetry } from "./db";

/**
 * DB-backed scheduler: a jobs table plus an explicit `tick(now)` (doc 03 §9).
 * No in-memory timers — the clock is injected, so replay is deterministic.
 *
 * Claim protocol: PENDING → RUNNING with an incremented `attempt` and a lease.
 * Completion is fenced by (id, attempt): a stale worker's write affects 0 rows.
 */

const LEASE_MS = 30_000;

export interface ClaimedJob {
  id: string;
  merchantId: string;
  caseId: string;
  kind: string;
  runAt: Date;
  attempt: number;
}

export interface EnqueueJobInput {
  id: string;
  merchantId: string;
  caseId: string;
  kind: "AGENT_RUN" | "FOLLOW_UP" | "ESCALATE_CHECK";
  runAt: string;
  dedupeKey: string;
}

/** Insert a job, idempotently (unique dedupe_key ⇒ safe to call twice). */
export async function enqueueJob(db: Db, input: EnqueueJobInput): Promise<void> {
  await db.scheduledJob.create({
    data: {
      id: input.id,
      merchantId: input.merchantId,
      caseId: input.caseId,
      kind: input.kind,
      runAt: new Date(input.runAt),
      dedupeKey: input.dedupeKey,
      status: "PENDING",
      attempt: 0,
    },
  });
}

export async function cancelJobsForCase(db: Db, caseId: string, reason: string): Promise<number> {
  const res = await db.scheduledJob.updateMany({
    where: { caseId, status: { in: ["PENDING", "RUNNING"] } },
    data: { status: "CANCELLED", cancelReason: reason },
  });
  return res.count;
}

/** Claim the next due PENDING job (CAS: PENDING → RUNNING), or null. */
export async function claimNextDue(
  client: Db,
  now: Date,
  opts: { kinds?: string[]; leaseUntil?: Date } = {},
): Promise<ClaimedJob | null> {
  const leaseUntil = opts.leaseUntil ?? new Date(now.getTime() + LEASE_MS);
  const due = await client.scheduledJob.findFirst({
    where: {
      status: "PENDING",
      runAt: { lte: now },
      ...(opts.kinds ? { kind: { in: opts.kinds } } : {}),
    },
    orderBy: [{ runAt: "asc" }, { id: "asc" }],
  });
  if (!due) return null;

  // CAS: only the claim that flips PENDING→RUNNING wins.
  const res = await busyRetry(() =>
    client.scheduledJob.updateMany({
      where: { id: due.id, status: "PENDING" },
      data: { status: "RUNNING", attempt: { increment: 1 }, leaseUntil },
    }),
  );
  if (res.count !== 1) return null; // someone else claimed it

  return {
    id: due.id,
    merchantId: due.merchantId,
    caseId: due.caseId,
    kind: due.kind,
    runAt: due.runAt,
    attempt: due.attempt + 1,
  };
}

/**
 * Complete a RUNNING job, fenced by attempt: a stale worker (whose attempt no
 * longer matches) affects 0 rows and is ignored (doc 06 I10).
 */
export async function completeJob(
  client: Db,
  jobId: string,
  attempt: number,
  outcome: "DONE" | "FAILED" = "DONE",
): Promise<boolean> {
  const res = await client.scheduledJob.updateMany({
    where: { id: jobId, status: "RUNNING", attempt },
    data: { status: outcome, leaseUntil: null },
  });
  return res.count === 1;
}

/**
 * Requeue jobs whose lease expired while RUNNING (recovery). Returns count.
 */
export async function requeueExpiredJobs(client: Db, now: Date): Promise<number> {
  const res = await client.scheduledJob.updateMany({
    where: { status: "RUNNING", leaseUntil: { lt: now } },
    data: { status: "PENDING", leaseUntil: null },
  });
  return res.count;
}
