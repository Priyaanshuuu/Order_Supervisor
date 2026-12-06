import { db } from "../api/_lib/server";
import { readAudit } from "@infra/audit";

/**
 * Read models for the dashboard (doc 02 §9). Pure reads over the projections
 * plus the audit log; nothing here writes.
 */
const MERCHANT = process.env["MERCHANT_ID"] ?? "m_demo";

export interface ApprovalItem {
  id: string;
  caseId: string;
  order: string;
  body: string;
  generatedBy: string;
  contentHash: string;
  factsHash: string;
}

export interface CaseRow {
  id: string;
  order: string;
  tracking: string | null;
  status: string;
  ownership: string;
  ownerName: string | null;
  ownerId: string | null;
  version: number;
  exception: string;
  etaState: string;
  paymentStatus: string;
  nextDueAt: string | null;
  handoffs: number;
}

export interface TimelineEntry {
  seq: number;
  at: string;
  kind: string;
  summary: string;
}

export interface ReportView {
  caseId: string;
  order: string;
  status: string;
  owner: string | null;
  handoffs: number;
  known: string[];
  unknown: string[];
  actions: string[];
  drafts: { id: string; status: string; generatedBy: string; body: string }[];
  notes: { kind: string; body: string; at: string }[];
  timeline: TimelineEntry[];
  customerMessagesSent: number;
}

export async function listApprovals(): Promise<ApprovalItem[]> {
  const drafts = await db().customerMessage.findMany({
    where: { status: "PENDING_APPROVAL", case: { merchantId: MERCHANT } },
    orderBy: { id: "asc" },
    include: { case: { include: { order: true } } },
  });
  return drafts.map((m) => ({
    id: m.id,
    caseId: m.caseId,
    order: m.case.order.externalOrderId,
    body: m.body,
    generatedBy: m.generatedBy,
    contentHash: m.contentHash,
    factsHash: m.factsHash,
  }));
}

export async function listCases(): Promise<CaseRow[]> {
  const cases = await db().supportCase.findMany({
    where: { merchantId: MERCHANT },
    orderBy: [{ status: "asc" }, { ownerSince: "desc" }],
    include: { order: true, owner: true },
  });

  const rows: CaseRow[] = [];
  for (const c of cases) {
    const audit = await readAudit(db(), { merchantId: MERCHANT, caseId: c.id });
    rows.push({
      id: c.id,
      order: c.order.externalOrderId,
      tracking: c.order.trackingId,
      status: c.status,
      ownership: c.ownership,
      ownerName: c.owner?.name ?? null,
      ownerId: c.ownerId,
      version: c.version,
      exception: c.order.exception,
      etaState: c.order.etaState,
      paymentStatus: c.order.paymentStatus,
      nextDueAt: c.nextDueAt?.toISOString() ?? null,
      handoffs: countHandoffs(audit.map((a) => a.summary)),
    });
  }
  return rows;
}

export async function reportForCase(caseId: string): Promise<ReportView | null> {
  const kase = await db().supportCase.findUnique({
    where: { id: caseId },
    include: { order: true, owner: true, notes: true, messages: true },
  });
  if (!kase) return null;

  const audit = await readAudit(db(), { merchantId: MERCHANT, caseId: kase.id });

  const timeline: TimelineEntry[] = audit.map((a) => ({
    seq: a.seq,
    at: a.at.toISOString(),
    kind: a.kind,
    summary: a.summary,
  }));

  const known: string[] = [`payment ${kase.order.paymentStatus.toLowerCase()}`];
  if (kase.order.exception !== "NONE") known.push(`courier reports "${kase.order.exception.toLowerCase()}"`);
  const unknown: string[] = [];
  if (kase.order.etaState === "KNOWN" && kase.order.eta) {
    known.push(`revised delivery date ${kase.order.eta.toISOString()}`);
  } else {
    unknown.push("revised delivery date", "reason for delay");
  }

  const actions = audit.filter((a) => a.kind === "ACTION").map((a) => a.summary);

  return {
    caseId: kase.id,
    order: kase.order.externalOrderId,
    status: `${kase.order.lifecycle} · ${kase.order.exception} · ETA ${kase.order.etaState}`,
    owner: kase.owner?.name ?? null,
    handoffs: countHandoffs(audit.map((a) => a.summary)),
    known,
    unknown,
    actions,
    drafts: kase.messages.map((m) => ({ id: m.id, status: m.status, generatedBy: m.generatedBy, body: m.body })),
    notes: kase.notes.map((n) => ({ kind: n.kind, body: n.body, at: n.createdAt.toISOString() })),
    timeline,
    customerMessagesSent: kase.messages.filter((m) => m.status === "SENT").length,
  };
}

/** Ownership changes while open (doc 04 §5): claim or reassign. */
function countHandoffs(summaries: string[]): number {
  return summaries.filter((s) => s === "human claim" || s === "human reassign").length;
}
