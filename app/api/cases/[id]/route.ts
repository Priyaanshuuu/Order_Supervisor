import { db } from "../../_lib/server";
import { requirePrincipal } from "../../_lib/auth";
import { readAudit } from "@infra/audit";

/** GET /api/cases/:id — case + order + timeline + notes + drafts (doc 09 §4). */
export async function GET(
  request: Request,
  ctx: RouteContext<"/api/cases/[id]">,
): Promise<Response> {
  const auth = requirePrincipal(request);
  if ("response" in auth) return auth.response;

  const { id } = await ctx.params;
  const kase = await db().supportCase.findUnique({
    where: { id },
    include: { order: true, notes: true, messages: true, jobs: true },
  });
  if (!kase) return Response.json({ error: "NOT_FOUND" }, { status: 404 });

  const audit = await readAudit(db(), { merchantId: kase.merchantId, caseId: kase.id });

  return Response.json({
    case: {
      id: kase.id,
      order: kase.order.externalOrderId,
      tracking: kase.order.trackingId,
      status: kase.status,
      ownership: kase.ownership,
      ownerId: kase.ownerId,
      ackedAt: kase.ackedAt?.toISOString() ?? null,
      nextDueAt: kase.nextDueAt?.toISOString() ?? null,
      handoffs: handoffCount(audit.map((a) => a.summary)),
      version: kase.version,
    },
    order: {
      lifecycle: kase.order.lifecycle,
      exception: kase.order.exception,
      etaState: kase.order.etaState,
      eta: kase.order.eta?.toISOString() ?? null,
      paymentStatus: kase.order.paymentStatus,
    },
    notes: kase.notes.map((n) => ({ id: n.id, kind: n.kind, body: n.body, at: n.createdAt.toISOString() })),
    jobs: kase.jobs.map((j) => ({ id: j.id, kind: j.kind, status: j.status, runAt: j.runAt.toISOString() })),
    drafts: kase.messages.map((m) => ({
      id: m.id,
      status: m.status,
      body: m.body,
      generatedBy: m.generatedBy,
      contentHash: m.contentHash,
    })),
    audit: audit.map((a) => ({ seq: a.seq, at: a.at.toISOString(), kind: a.kind, summary: a.summary })),
  });
}

/** Count ownership changes recorded in the audit trail (doc 04 §5). */
function handoffCount(summaries: string[]): number {
  return summaries.filter((s) => s === "human claim" || s === "human reassign").length;
}
