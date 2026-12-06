import { db, idGen, config, drainAgentRuns } from "../../_lib/server";
import { onTick } from "@supervisor/tick";

/**
 * POST /api/dev/tick — simulation only (doc 09 §4). Disabled unless the dev flag
 * is set, so it can never be hit in a real deployment.
 *
 * Runs clock-driven follow-ups, then drains any pending agent runs (LLM calls)
 * so a simulated-clock workflow can complete without a live webhook.
 */
export async function POST(request: Request): Promise<Response> {
  if (process.env["ENABLE_DEV_ROUTES"] !== "true") {
    return Response.json({ error: "NOT_FOUND" }, { status: 404 });
  }
  const body = (await request.json().catch(() => ({}))) as { now?: string };
  const now = body.now ?? new Date().toISOString();

  const result = await onTick({ client: db(), idGen: idGen(), config: config() }, now);
  const agentRuns = await drainAgentRuns(now);
  return Response.json({ ...result, agentRuns, now });
}
