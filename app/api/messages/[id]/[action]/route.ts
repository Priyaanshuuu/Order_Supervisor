import { db, idGen, arrivedNow } from "../../../_lib/server";
import { requireRole } from "../../../_lib/auth";
import { approve, reject, edit, type ActionResult } from "@supervisor/humanActions";

/**
 * Message decisions (doc 09 §4): approve / reject / edit.
 * APPROVER (or ADMIN) only. The handler passes the caller's content_hash; a
 * mismatch is 409 HASH_MISMATCH, a withdrawn draft is 409 MESSAGE_INVALIDATED.
 */
export async function POST(
  request: Request,
  ctx: RouteContext<"/api/messages/[id]/[action]">,
): Promise<Response> {
  const auth = requireRole(request, ["APPROVER", "ADMIN"]);
  if ("response" in auth) return auth.response;

  const { id, action } = await ctx.params;
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const nowIso = arrivedNow();
  const deps = { client: db(), idGen: idGen() };

  let result: ActionResult<unknown>;
  switch (action) {
    case "approve":
      result = await approve(deps, {
        messageId: id,
        principal: auth.principal,
        contentHash: String(body["content_hash"] ?? ""),
        nowIso,
      });
      break;
    case "reject":
      result = await reject(deps, {
        messageId: id,
        principal: auth.principal,
        reason: String(body["reason"] ?? ""),
        nowIso,
      });
      break;
    case "edit":
      result = await edit(deps, {
        messageId: id,
        principal: auth.principal,
        text: String(body["text"] ?? ""),
        approve: Boolean(body["approve"]),
        contentHash: String(body["content_hash"] ?? ""),
        nowIso,
      });
      break;
    default:
      return Response.json({ error: "UNKNOWN_ACTION" }, { status: 404 });
  }

  if (!result.ok) return Response.json({ error: result.error, ...result.detail }, { status: result.httpStatus });
  return Response.json(result.value);
}
