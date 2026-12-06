import { db, idGen, arrivedNow } from "../../../_lib/server";
import { requireRole, requirePrincipal } from "../../../_lib/auth";
import { claim, acknowledge, reassign, addNote } from "@supervisor/humanActions";
import type { ActionResult } from "@supervisor/humanActions";

/**
 * Case actions (doc 09 §4): claim / acknowledge / reassign / notes.
 * Each maps a human action to the CAS-guarded supervisor function; ResultErr
 * carries the HTTP status (409 races, 403 role).
 */
export async function POST(
  request: Request,
  ctx: RouteContext<"/api/cases/[id]/[action]">,
): Promise<Response> {
  const { id, action } = await ctx.params;
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const nowIso = arrivedNow();
  const deps = { client: db(), idGen: idGen() };

  let result: ActionResult<unknown>;
  switch (action) {
    case "claim": {
      const auth = requireRole(request, ["SUPPORT", "LEAD", "ADMIN"]);
      if ("response" in auth) return auth.response;
      result = await claim(deps, {
        caseId: id,
        principal: auth.principal,
        expectedVersion: Number(body["expected_version"] ?? 0),
        reason: body["reason"] as string | undefined,
        nowIso,
      });
      break;
    }
    case "acknowledge": {
      const auth = requirePrincipal(request);
      if ("response" in auth) return auth.response;
      result = await acknowledge(deps, { caseId: id, principal: auth.principal, nowIso });
      break;
    }
    case "reassign": {
      const auth = requireRole(request, ["SUPPORT", "LEAD", "ADMIN"]);
      if ("response" in auth) return auth.response;
      result = await reassign(deps, {
        caseId: id,
        principal: auth.principal,
        to: String(body["to"] ?? ""),
        expectedVersion: Number(body["expected_version"] ?? 0),
        reason: String(body["reason"] ?? ""),
        nowIso,
      });
      break;
    }
    case "notes": {
      const auth = requireRole(request, ["SUPPORT", "LEAD", "ADMIN"]);
      if ("response" in auth) return auth.response;
      result = await addNote(deps, {
        caseId: id,
        principal: auth.principal,
        body: String(body["body"] ?? ""),
        contactedCustomer: Boolean(body["contacted_customer"]),
        nowIso,
      });
      break;
    }
    default:
      return Response.json({ error: "UNKNOWN_ACTION" }, { status: 404 });
  }

  if (!result.ok) return Response.json({ error: result.error, ...result.detail }, { status: result.httpStatus });
  return Response.json(result.value);
}
