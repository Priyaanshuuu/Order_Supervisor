import type { Db } from "./db";

/**
 * Append-only audit trail (doc 04 §10). Every state change, decision and action
 * writes a row citing its cause. The table rejects UPDATE/DELETE via triggers.
 */

export type AuditKind = "INPUT" | "STATE_CHANGE" | "DECISION" | "ACTION" | "HUMAN";
export type ActorType = "SYSTEM" | "HUMAN";

export interface AuditEntry {
  at: string;
  merchantId: string;
  kind: AuditKind;
  actorType: ActorType;
  actorId: string;
  subjectOrder?: string | null;
  subjectCase?: string | null;
  summary: string;
  /** JSON-serializable details. */
  details?: unknown;
  causedByEventId?: string | null;
  correlationId?: string | null;
}

/** Append one audit row. Call inside the same transaction as the change it records. */
export async function writeAudit(db: Db, entry: AuditEntry): Promise<void> {
  await db.auditLog.create({
    data: {
      at: new Date(entry.at),
      merchantId: entry.merchantId,
      kind: entry.kind,
      actorType: entry.actorType,
      actorId: entry.actorId,
      subjectOrder: entry.subjectOrder ?? null,
      subjectCase: entry.subjectCase ?? null,
      summary: entry.summary,
      detailsJson: JSON.stringify(entry.details ?? {}),
      causedByEventId: entry.causedByEventId ?? null,
      correlationId: entry.correlationId ?? null,
    },
  });
}

/** Read the audit trail for a case or order, ordered by seq. */
export async function readAudit(
  db: Db,
  filter: { merchantId: string; caseId?: string; orderId?: string },
) {
  return db.auditLog.findMany({
    where: {
      merchantId: filter.merchantId,
      ...(filter.caseId ? { subjectCase: filter.caseId } : {}),
      ...(filter.orderId ? { subjectOrder: filter.orderId } : {}),
    },
    orderBy: { seq: "asc" },
  });
}
