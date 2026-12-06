import type { PrismaClient } from "@prisma/client";
import { inTransaction, type Db } from "@infra/db";
import { writeAudit } from "@infra/audit";
import { enqueueOutbox } from "@infra/outbox";
import { contentHash } from "@core/facts";
import type { IdGen } from "@infra/ids";

/**
 * Human actions (doc 03 §4, doc 09 §4): claim / acknowledge / reassign / note /
 * approve / reject / edit. Every mutation is CAS-guarded by `case.version` (or
 * message `content_hash`), role-checked, and audited as a HUMAN entry.
 *
 * Errors are returned as typed results so the API layer can map them to status
 * codes (409 CASE_ALREADY_OWNED, 409 MESSAGE_INVALIDATED, 403, …).
 */

export type Role = "SUPPORT" | "LEAD" | "APPROVER" | "ADMIN";

export interface Principal {
  actorId: string;
  role: Role;
}

export interface ActionOk<T> {
  ok: true;
  value: T;
}
export interface ActionErr {
  ok: false;
  error: string; // CASE_ALREADY_OWNED | MESSAGE_INVALIDATED | HASH_MISMATCH | FORBIDDEN | VERSION_CONFLICT
  httpStatus: number;
  detail?: Record<string, unknown>;
}
export type ActionResult<T> = ActionOk<T> | ActionErr;

const ok = <T>(value: T): ActionOk<T> => ({ ok: true, value });
const err = (error: string, httpStatus: number, detail?: Record<string, unknown>): ActionErr => ({
  ok: false,
  error,
  httpStatus,
  detail,
});

function canSupport(p: Principal): boolean {
  return p.role === "SUPPORT" || p.role === "LEAD" || p.role === "ADMIN";
}
function canApprove(p: Principal): boolean {
  return p.role === "APPROVER" || p.role === "ADMIN";
}

export interface ActionDeps {
  client: PrismaClient;
  idGen: IdGen;
}

// ---------------------------------------------------------------------------
// Ownership actions
// ---------------------------------------------------------------------------

export async function claim(
  deps: ActionDeps,
  args: { caseId: string; principal: Principal; expectedVersion: number; reason?: string; nowIso: string },
): Promise<ActionResult<{ owner: string; version: number }>> {
  if (!canSupport(args.principal)) return err("FORBIDDEN", 403);

  return inTransaction(deps.client, async (tx) => {
    const kase = await tx.supportCase.findUnique({ where: { id: args.caseId } });
    if (!kase || kase.status !== "OPEN") return err("CASE_NOT_OPEN", 409);

    // One owner by construction: CAS on version. rows=1 → you own it.
    const res = await tx.supportCase.updateMany({
      where: { id: args.caseId, status: "OPEN", version: args.expectedVersion },
      data: {
        ownerId: args.principal.actorId,
        ownerSince: new Date(args.nowIso),
        ownership: "ACKNOWLEDGED",
        ackedAt: new Date(args.nowIso),
        missedAcks: 0,
        version: { increment: 1 },
      },
    });

    if (res.count !== 1) {
      const current = await tx.supportCase.findUniqueOrThrow({ where: { id: args.caseId } });
      return err("CASE_ALREADY_OWNED", 409, {
        owner: { id: current.ownerId, name: await ownerName(tx, current.ownerId), since: current.ownerSince?.toISOString() ?? null },
        version: current.version,
      });
    }

    await auditHuman(tx, args.nowIso, kase.merchantId, args.principal, kase.id, kase.orderId, "claim", { reason: args.reason });
    return ok({ owner: args.principal.actorId, version: args.expectedVersion + 1 });
  });
}

export async function acknowledge(
  deps: ActionDeps,
  args: { caseId: string; principal: Principal; nowIso: string },
): Promise<ActionResult<{ version: number }>> {
  return inTransaction(deps.client, async (tx) => {
    const kase = await tx.supportCase.findUnique({ where: { id: args.caseId } });
    if (!kase) return err("CASE_NOT_FOUND", 404);
    if (kase.ownerId !== args.principal.actorId) return err("NOT_OWNER", 403);

    const res = await tx.supportCase.updateMany({
      where: { id: args.caseId, status: "OPEN" },
      data: {
        ackedAt: new Date(args.nowIso),
        ownership: "ACKNOWLEDGED",
        missedAcks: 0,
        version: { increment: 1 },
      },
    });
    if (res.count !== 1) return err("CASE_NOT_OPEN", 409);

    await auditHuman(tx, args.nowIso, kase.merchantId, args.principal, kase.id, kase.orderId, "acknowledge", {});
    return ok({ version: kase.version + 1 });
  });
}

export async function reassign(
  deps: ActionDeps,
  args: {
    caseId: string;
    principal: Principal;
    to: string;
    expectedVersion: number;
    reason: string;
    nowIso: string;
  },
): Promise<ActionResult<{ version: number }>> {
  if (!canSupport(args.principal)) return err("FORBIDDEN", 403);

  return inTransaction(deps.client, async (tx) => {
    const kase = await tx.supportCase.findUnique({ where: { id: args.caseId } });
    if (!kase || kase.status !== "OPEN") return err("CASE_NOT_OPEN", 409);

    const res = await tx.supportCase.updateMany({
      where: { id: args.caseId, status: "OPEN", version: args.expectedVersion },
      data: {
        ownerId: args.to,
        ownerSince: new Date(args.nowIso),
        ownership: "ASSIGNED",
        ackedAt: null, // new owner must acknowledge
        version: { increment: 1 },
      },
    });
    if (res.count !== 1) return err("VERSION_CONFLICT", 409);

    // Notify old and new owner (doc 04 §5 side effects).
    const notifyKey = `notify:${kase.id}:reassign:v${args.expectedVersion + 1}`;
    await enqueueOutbox(tx, {
      id: deps.idGen.next("o"),
      merchantId: kase.merchantId,
      kind: "NOTIFY_STAFF",
      idempotencyKey: notifyKey,
      payload: { to: args.to, template: "REASSIGNED_TO_YOU", caseId: kase.id },
    });
    await auditHuman(tx, args.nowIso, kase.merchantId, args.principal, kase.id, kase.orderId, "reassign", {
      from: kase.ownerId,
      to: args.to,
      reason: args.reason,
    });
    return ok({ version: args.expectedVersion + 1 });
  });
}

export async function addNote(
  deps: ActionDeps,
  args: { caseId: string; principal: Principal; body: string; nowIso: string; contactedCustomer?: boolean },
): Promise<ActionResult<{ noteId: string }>> {
  if (!canSupport(args.principal)) return err("FORBIDDEN", 403);

  return inTransaction(deps.client, async (tx) => {
    const kase = await tx.supportCase.findUnique({ where: { id: args.caseId } });
    if (!kase) return err("CASE_NOT_FOUND", 404);

    const noteId = deps.idGen.next("n");
    await tx.caseNote.create({
      data: {
        id: noteId,
        caseId: kase.id,
        kind: "HUMAN",
        author: args.principal.actorId,
        body: args.body,
        createdAt: new Date(args.nowIso),
      },
    });

    // "I contacted the customer" cancels pending drafts (doc 06 #34).
    if (args.contactedCustomer) {
      const drafts = await tx.customerMessage.findMany({
        where: { caseId: kase.id, status: { in: ["PENDING_APPROVAL", "APPROVED", "QUEUED"] } },
      });
      for (const d of drafts) {
        await tx.customerMessage.update({
          where: { id: d.id },
          data: { status: "INVALIDATED", invalidatedReason: "HUMAN_CONTACTED", pendingKey: null },
        });
      }
    }

    await auditHuman(tx, args.nowIso, kase.merchantId, args.principal, kase.id, kase.orderId, "note", {
      body: args.body,
      contactedCustomer: !!args.contactedCustomer,
    });
    return ok({ noteId });
  });
}

// ---------------------------------------------------------------------------
// Approval actions (APPROVER only)
// ---------------------------------------------------------------------------

export async function approve(
  deps: ActionDeps,
  args: { messageId: string; principal: Principal; contentHash: string; nowIso: string },
): Promise<ActionResult<{ status: string }>> {
  if (!canApprove(args.principal)) return err("FORBIDDEN", 403);

  return inTransaction(deps.client, async (tx) => {
    const msg = await tx.customerMessage.findUnique({ where: { id: args.messageId } });
    if (!msg) return err("MESSAGE_NOT_FOUND", 404);
    if (msg.status === "INVALIDATED") {
      return err("MESSAGE_INVALIDATED", 409, { reason: msg.invalidatedReason, at: args.nowIso });
    }
    if (msg.status !== "PENDING_APPROVAL") return err(`MESSAGE_${msg.status}`, 409);
    if (msg.contentHash !== args.contentHash) return err("HASH_MISMATCH", 409);

    const kase = await tx.supportCase.findUnique({ where: { id: msg.caseId } });
    if (!kase || kase.status !== "OPEN") return err("CASE_CLOSED", 409);

    // Approval + outbox insert in ONE transaction (doc 06 #38).
    const res = await tx.customerMessage.updateMany({
      where: { id: args.messageId, status: "PENDING_APPROVAL" },
      data: {
        status: "QUEUED",
        approvedBy: args.principal.actorId,
        approvedAt: new Date(args.nowIso),
        version: { increment: 1 },
      },
    });
    if (res.count !== 1) return err("MESSAGE_ALREADY_HANDLED", 409);

    const order = await tx.order.findUniqueOrThrow({ where: { id: kase.orderId } });
    await enqueueOutbox(tx, {
      id: deps.idGen.next("o"),
      merchantId: kase.merchantId,
      kind: "SEND_CUSTOMER_MESSAGE",
      idempotencyKey: `msg:${msg.id}:v${msg.seq}:send`,
      payload: {
        messageId: msg.id,
        caseId: kase.id,
        orderId: order.externalOrderId,
        to: "customer",
        text: msg.body,
      },
    });

    await auditHuman(tx, args.nowIso, kase.merchantId, args.principal, kase.id, kase.orderId, "approve", {
      messageId: msg.id,
      contentHash: args.contentHash,
    });
    return ok({ status: "QUEUED" });
  });
}

export async function reject(
  deps: ActionDeps,
  args: { messageId: string; principal: Principal; reason: string; nowIso: string },
): Promise<ActionResult<{ status: string }>> {
  if (!canApprove(args.principal)) return err("FORBIDDEN", 403);

  return inTransaction(deps.client, async (tx) => {
    const msg = await tx.customerMessage.findUnique({ where: { id: args.messageId } });
    if (!msg) return err("MESSAGE_NOT_FOUND", 404);
    if (msg.status !== "PENDING_APPROVAL") return err(`MESSAGE_${msg.status}`, 409);

    await tx.customerMessage.update({
      where: { id: msg.id },
      data: { status: "REJECTED", invalidatedReason: args.reason, pendingKey: null, version: { increment: 1 } },
    });
    const kase = await tx.supportCase.findUnique({ where: { id: msg.caseId } });
    await auditHuman(tx, args.nowIso, kase!.merchantId, args.principal, kase!.id, kase!.orderId, "reject", {
      messageId: msg.id,
      reason: args.reason,
    });
    return ok({ status: "REJECTED" });
  });
}

export async function edit(
  deps: ActionDeps,
  args: { messageId: string; principal: Principal; text: string; approve?: boolean; nowIso: string; contentHash: string },
): Promise<ActionResult<{ newMessageId: string; status: string }>> {
  if (!canApprove(args.principal)) return err("FORBIDDEN", 403);

  return inTransaction(deps.client, async (tx) => {
    const msg = await tx.customerMessage.findUnique({ where: { id: args.messageId } });
    if (!msg) return err("MESSAGE_NOT_FOUND", 404);
    if (msg.status !== "PENDING_APPROVAL") return err(`MESSAGE_${msg.status}`, 409);
    if (msg.contentHash !== args.contentHash) return err("HASH_MISMATCH", 409);

    const kase = await tx.supportCase.findUnique({ where: { id: msg.caseId } });
    if (!kase || kase.status !== "OPEN") return err("CASE_CLOSED", 409);

    // Edit supersedes the old draft rather than editing text in place (doc 04 §6).
    await tx.customerMessage.update({
      where: { id: msg.id },
      data: { status: "SUPERSEDED", pendingKey: null, version: { increment: 1 } },
    });

    const newId = deps.idGen.next("m");
    const status = args.approve ? "QUEUED" : "PENDING_APPROVAL";
    await tx.customerMessage.create({
      data: {
        id: newId,
        caseId: msg.caseId,
        seq: msg.seq + 1,
        status,
        body: args.text,
        generatedBy: "HUMAN",
        basisOrderVersion: msg.basisOrderVersion,
        factsHash: msg.factsHash,
        contentHash: contentHash(args.text),
        supersedesId: msg.id,
        approvedBy: args.approve ? args.principal.actorId : null,
        approvedAt: args.approve ? new Date(args.nowIso) : null,
        pendingKey: args.approve ? null : `case:${msg.caseId}`,
      },
    });

    if (args.approve) {
      const order = await tx.order.findUniqueOrThrow({ where: { id: kase.orderId } });
      await enqueueOutbox(tx, {
        id: deps.idGen.next("o"),
        merchantId: kase.merchantId,
        kind: "SEND_CUSTOMER_MESSAGE",
        idempotencyKey: `msg:${newId}:v1:send`,
        payload: { messageId: newId, caseId: kase.id, orderId: order.externalOrderId, to: "customer", text: args.text },
      });
    }

    await auditHuman(tx, args.nowIso, kase.merchantId, args.principal, kase.id, kase.orderId, "edit", {
      from: msg.id,
      to: newId,
      approve: !!args.approve,
    });
    return ok({ newMessageId: newId, status });
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function ownerName(tx: Db, ownerId: string | null): Promise<string | null> {
  if (!ownerId) return null;
  const a = await tx.actor.findUnique({ where: { id: ownerId } });
  return a?.name ?? null;
}

async function auditHuman(
  tx: Db,
  at: string,
  merchantId: string,
  principal: Principal,
  caseId: string,
  orderId: string,
  action: string,
  details: unknown,
): Promise<void> {
  const order = await tx.order.findUnique({ where: { id: orderId } });
  await writeAudit(tx, {
    at,
    merchantId,
    kind: "HUMAN",
    actorType: "HUMAN",
    actorId: principal.actorId,
    subjectOrder: order?.externalOrderId ?? null,
    subjectCase: caseId,
    summary: `human ${action}`,
    details,
  });
}