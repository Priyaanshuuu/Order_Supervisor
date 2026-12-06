import { db } from "../_lib/server";
import { requireRole } from "../_lib/auth";

/** GET /api/approvals?status=pending — the approval queue (doc 09 §4). */
export async function GET(request: Request): Promise<Response> {
  const auth = requireRole(request, ["APPROVER", "ADMIN"]);
  if ("response" in auth) return auth.response;

  const url = new URL(request.url);
  const status = url.searchParams.get("status") ?? "pending";
  const merchantId = process.env["MERCHANT_ID"] ?? "m_demo";

  const drafts = await db().customerMessage.findMany({
    where: {
      status: status === "pending" ? "PENDING_APPROVAL" : undefined,
      case: { merchantId },
    },
    orderBy: { id: "asc" },
    include: { case: { include: { order: true } } },
  });

  return Response.json({
    approvals: drafts.map((m) => ({
      id: m.id,
      caseId: m.caseId,
      order: m.case.order.externalOrderId,
      body: m.body,
      generatedBy: m.generatedBy,
      contentHash: m.contentHash,
      factsHash: m.factsHash,
      basisOrderVersion: m.basisOrderVersion,
    })),
  });
}
