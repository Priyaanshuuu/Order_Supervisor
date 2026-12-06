import { after } from "next/server";
import { handleInbound } from "@supervisor/ingest";
import { mapCourierEvent } from "@supervisor/mapping";
import { db, idGen, config, webhookSecret, drainAgentRuns, arrivedNow } from "../../_lib/server";

/**
 * Courier webhook ingress (doc 03 §4): the untrusted boundary "webhook enters
 * here". Verifies HMAC over the raw body, validates schema, then hands off to
 * the ingest pipeline. Returns 200 for accepted AND duplicate (so senders stop
 * retrying), 401 for a bad signature, 422 for a malformed payload.
 *
 * Not cached (POST, and route handlers are uncached by default).
 */
export async function POST(request: Request): Promise<Response> {
  const rawBody = await request.text();
  const signatureHeader = request.headers.get("x-signature");

  let event;
  try {
    event = mapCourierEvent(JSON.parse(rawBody), {
      receivedAt: new Date().toISOString(),
      seq: 0,
    });
  } catch (err) {
    return Response.json({ error: "REJECTED_SCHEMA", message: String(err) }, { status: 422 });
  }

  const result = await handleInbound(
    { client: db(), webhookSecret: webhookSecret(), idGen: idGen(), config: config() },
    { source: "COURIER", rawBody, signatureHeader, event },
  );

  // The LLM must not sit in the request path (ADR-4): drain any agent-run job
  // the ingest enqueued AFTER the response is sent.
  if (result.material) {
    const nowIso = arrivedNow();
    after(() => drainAgentRuns(nowIso));
  }

  return Response.json(
    { receipt_id: result.receiptId, outcome: result.outcome, event_id: result.eventId },
    { status: result.httpStatus },
  );
}
