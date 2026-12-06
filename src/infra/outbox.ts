import type { Db, PrismaClientType } from "./db";

/**
 * Transactional outbox (doc 03 §6, doc 06 I4): every side effect is first
 * written as an outbox row with a unique idempotency key, then dispatched.
 * An effect with a given key happens at most once (unique constraint).
 */

export interface EnqueueOutboxInput {
  id: string;
  merchantId: string;
  kind: "NOTIFY_STAFF" | "SEND_CUSTOMER_MESSAGE";
  idempotencyKey: string;
  payload: unknown;
}

/** Insert an outbox row; a duplicate idempotency key is a no-op (P2002 swallowed). */
export async function enqueueOutbox(db: Db, input: EnqueueOutboxInput): Promise<boolean> {
  try {
    await db.outbox.create({
      data: {
        id: input.id,
        merchantId: input.merchantId,
        kind: input.kind,
        idempotencyKey: input.idempotencyKey,
        payloadJson: JSON.stringify(input.payload),
        status: "PENDING",
      },
    });
    return true; // newly created
  } catch (err) {
    if (isUnique(err)) return false; // already enqueued — idempotent
    throw err;
  }
}

export interface OutboxRow {
  id: string;
  merchantId: string;
  kind: string;
  idempotencyKey: string;
  payloadJson: string;
  status: string;
  attempts: number;
}

/** Claim the next due PENDING row (CAS: PENDING → SENDING), or null. */
export async function claimNextOutbox(
  client: PrismaClientType,
  now: Date,
): Promise<OutboxRow | null> {
  const row = await client.outbox.findFirst({
    where: {
      status: "PENDING",
      OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
    },
    orderBy: { idempotencyKey: "asc" },
  });
  if (!row) return null;

  const res = await client.outbox.updateMany({
    where: { id: row.id, status: "PENDING" },
    data: { status: "SENDING", attempts: { increment: 1 } },
  });
  if (res.count !== 1) return null;
  return { ...row, attempts: row.attempts + 1 };
}

export async function markSent(client: PrismaClientType, id: string, providerRef: string): Promise<void> {
  await client.outbox.update({
    where: { id },
    data: { status: "SENT", providerRef, lastError: null },
  });
}

export async function markFailed(
  client: PrismaClientType,
  id: string,
  error: string,
  nextAttemptAt: Date | null,
): Promise<void> {
  await client.outbox.update({
    where: { id },
    data: {
      status: nextAttemptAt ? "PENDING" : "FAILED",
      lastError: error,
      nextAttemptAt,
    },
  });
}

function isUnique(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: string }).code === "P2002"
  );
}
