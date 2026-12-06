import { db } from "../_lib/server";
import { requirePrincipal } from "../_lib/auth";

/** GET /api/cases?status=open&owner=me — list cases (doc 09 §4). */
export async function GET(request: Request): Promise<Response> {
  const auth = requirePrincipal(request);
  if ("response" in auth) return auth.response;

  const url = new URL(request.url);
  const status = url.searchParams.get("status");
  const owner = url.searchParams.get("owner");
  const merchantId = process.env["MERCHANT_ID"] ?? "m_demo";

  const cases = await db().supportCase.findMany({
    where: {
      merchantId,
      ...(status === "open" ? { status: "OPEN" } : {}),
      ...(owner === "me" ? { ownerId: auth.principal.actorId } : {}),
    },
    orderBy: { ownerSince: "desc" },
    include: { order: true },
  });

  return Response.json({
    cases: cases.map((c) => ({
      id: c.id,
      order: c.order.externalOrderId,
      tracking: c.order.trackingId,
      status: c.status,
      ownership: c.ownership,
      ownerId: c.ownerId,
      nextDueAt: c.nextDueAt?.toISOString() ?? null,
      version: c.version,
    })),
  });
}
