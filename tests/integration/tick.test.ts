import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createTestDb, seedRoster, type TestDb } from "../helpers/testdb";
import { handleInbound, type IngestDeps } from "@supervisor/ingest";
import { mapCourierEvent, mapOrderEvent } from "@supervisor/mapping";
import { onTick } from "@supervisor/tick";
import { signHeader } from "@infra/auth";
import { SeqIds } from "@infra/ids";

const SECRET = "dev-secret";
const CONFIG = { followUpMinutes: 60, escalateAfterMisses: 2 };

let db: TestDb;
let deps: IngestDeps;
let ids: SeqIds;

beforeEach(async () => {
  db = await createTestDb();
  await seedRoster(db.client);
  ids = new SeqIds();
  deps = { client: db.client, webhookSecret: SECRET, idGen: ids, config: CONFIG };
});

afterEach(async () => {
  await db.close();
});

function send(source: "ORDER_FEED" | "COURIER", raw: string, receivedAt: string, seq: number) {
  const event =
    source === "ORDER_FEED"
      ? mapOrderEvent(JSON.parse(raw), { receivedAt, seq })
      : mapCourierEvent(JSON.parse(raw), { receivedAt, seq });
  return handleInbound(deps, {
    source,
    rawBody: raw,
    signatureHeader: signHeader(SECRET, 1_768_199_400, raw),
    event,
  });
}

const orderRaw = JSON.stringify({ event_id: "O-1", order_id: "SP-1042", tracking_id: "TR-77", payment: "confirmed" });
const delayRaw = JSON.stringify({ event_id: "E-51", tracking_id: "TR-77", status: "delayed", revised_eta: null });
const deliveredRaw = JSON.stringify({ event_id: "E-52", tracking_id: "TR-77", status: "delivered" });

async function setupOpenCase(opts: { withPendingDraft?: boolean } = {}) {
  await send("ORDER_FEED", orderRaw, "2026-01-12T09:00:00.000Z", 1);
  await send("COURIER", delayRaw, "2026-01-12T09:20:00.000Z", 2);

  if (opts.withPendingDraft) {
    // Stand-in for the agent run (Step 8) having produced draft m1 at 09:20.
    const kase = await db.client.supportCase.findFirstOrThrow();
    await db.client.customerMessage.create({
      data: {
        id: "m1",
        caseId: kase.id,
        seq: 1,
        status: "PENDING_APPROVAL",
        body: "Hi there, a quick update on your order SP-1042…",
        generatedBy: "TEMPLATE",
        basisOrderVersion: 2,
        factsHash: "fh_a1",
        contentHash: "ch_a1",
        pendingKey: `case:${kase.id}`,
      },
    });
  }
}

describe("tick — 10:20 silence", () => {
  it("reminds the owner and nudges the approver once, schedules the next follow-up", async () => {
    await setupOpenCase({ withPendingDraft: true });

    const before = await db.client.agentRun.count(); // no agent runner yet → 0
    const res = await onTick({ client: db.client, idGen: ids, config: CONFIG }, "2026-01-12T10:20:00.000Z");
    expect(res.claimed).toBe(1);
    expect(res.applied).toBe(1);

    const kase = await db.client.supportCase.findFirstOrThrow();
    expect(kase.missedAcks).toBe(1);

    const notifies = await db.client.outbox.findMany({ where: { kind: "NOTIFY_STAFF" } });
    const templates = notifies.map((n) => JSON.parse(n.payloadJson).template).sort();
    expect(templates).toContain("REMINDER_DIGEST");
    expect(templates).toContain("APPROVAL_NUDGE");

    const notes = await db.client.caseNote.findMany({ where: { caseId: kase.id } });
    expect(notes.some((n) => n.kind === "REMINDER")).toBe(true);

    const followUps = await db.client.scheduledJob.findMany({
      where: { caseId: kase.id, kind: "FOLLOW_UP", status: "PENDING" },
    });
    expect(followUps).toHaveLength(1);
    expect(followUps[0].runAt.toISOString()).toBe(
      new Date(Date.parse("2026-01-12T10:20:00.000Z") + 3600_000).toISOString(),
    );

    // No LLM call on a timer tick.
    expect(await db.client.agentRun.count()).toBe(before);
  });

  it("does nothing when no job is due", async () => {
    await setupOpenCase();
    const res = await onTick({ client: db.client, idGen: ids, config: CONFIG }, "2026-01-12T09:30:00.000Z");
    expect(res.claimed).toBe(0);
  });
});

describe("tick — 11:00 delivery closes everything", () => {
  it("closes the case, cancels the pending follow-up", async () => {
    await setupOpenCase();
    await onTick({ client: db.client, idGen: ids, config: CONFIG }, "2026-01-12T10:20:00.000Z");

    const res = await send("COURIER", deliveredRaw, "2026-01-12T11:00:00.000Z", 3);
    expect(res.outcome).toBe("ACCEPTED_APPLIED");

    const order = await db.client.order.findFirstOrThrow();
    expect(order.lifecycle).toBe("DELIVERED");

    const kase = await db.client.supportCase.findFirstOrThrow();
    expect(kase.status).toBe("CLOSED");
    expect(kase.activeKey).toBeNull();
    expect(kase.closeReason).toBe("DELIVERED_BY_COURIER");

    const followUps = await db.client.scheduledJob.findMany({
      where: { caseId: kase.id, kind: "FOLLOW_UP" },
    });
    expect(followUps.every((j) => j.status === "CANCELLED" || j.status === "DONE")).toBe(true);
    expect(followUps.some((j) => j.status === "PENDING")).toBe(false);

    // No customer message was ever sent → no closing draft.
    expect(await db.client.customerMessage.count()).toBe(0);
  });

  it("invalidates a pending draft when delivery arrives (11:00)", async () => {
    await setupOpenCase({ withPendingDraft: true });
    await send("COURIER", deliveredRaw, "2026-01-12T11:00:00.000Z", 3);

    const m = await db.client.customerMessage.findUniqueOrThrow({ where: { id: "m1" } });
    expect(m.status).toBe("INVALIDATED");
    expect(m.invalidatedReason).toBe("ORDER_DELIVERED");
    expect(m.pendingKey).toBeNull();

    const notes = await db.client.caseNote.findMany();
    expect(notes.some((n) => n.kind === "REPORT" && /FINAL/.test(n.body))).toBe(true);
  });

  it("a later tick after closure does nothing (no reminder storm)", async () => {
    await setupOpenCase();
    await send("COURIER", deliveredRaw, "2026-01-12T11:00:00.000Z", 3);
    const res = await onTick({ client: db.client, idGen: ids, config: CONFIG }, "2026-01-12T11:20:00.000Z");
    expect(res.claimed).toBe(0);
  });
});
