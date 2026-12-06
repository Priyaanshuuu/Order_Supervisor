import { after } from "next/server";
import { handleInbound } from "@supervisor/ingest";
import { mapOrderEvent } from "@supervisor/mapping";
import { db, idGen, config, webhookSecret, drainAgentRuns, arrivedNow } from "../../_lib/server";

/**
 * Order feed ingress (doc 03 §4): merchant OMS → us. HMAC-signed. Upserts order
 * facts (kind `order.upserted`).
 */
export async function POST(request: Request): Promise<Response> {
  const rawBody = await request.text();
  const signatureHeader = request.headers.get("x-signature");

  let event;
  try {
    event = mapOrderEvent(JSON.parse(rawBody), { receivedAt: new Date().toISOString(), seq: 0 });
  } catch (err) {
    return Response.json({ error: "REJECTED_SCHEMA", message: String(err) }, { status: 422 });
  }

  const result = await handleInbound(
    { client: db(), webhookSecret: webhookSecret(), idGen: idGen(), config: config() },
    { source: "ORDER_FEED", rawBody, signatureHeader, event },
  );

  if (result.material) {
    const nowIso = arrivedNow();
    after(() => drainAgentRuns(nowIso));
  }

  return Response.json(
    { receipt_id: result.receiptId, outcome: result.outcome, event_id: result.eventId },
    { status: result.httpStatus },
  );
}
