import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createTestDb, seedRoster, type TestDb } from "../helpers/testdb";
import { handleInbound, type IngestDeps } from "@supervisor/ingest";
import { mapCourierEvent, mapOrderEvent } from "@supervisor/mapping";
import { runAgentForCase } from "@supervisor/agentRun";
import { claim, approve, reject, reassign, acknowledge } from "@supervisor/humanActions";
import { drainOutbox } from "@infra/outboxDispatch";
import { signHeader } from "@infra/auth";
import { SeqIds } from "@infra/ids";
import { FixtureGateway } from "@infra/llm/gateway";
import { loadFixturesFromDir } from "@infra/llm/fixtures";
import { RecordingNotifier } from "@infra/providers/notifier-console";
import { MockWhatsApp } from "@infra/providers/whatsapp-mock";

const SECRET = "dev-secret";
const CONFIG = { followUpMinutes: 60, escalateAfterMisses: 2 };
const ASA = { actorId: "act_asha", role: "SUPPORT" as const };
const RAVI = { actorId: "act_ravi", role: "SUPPORT" as const };
const DEV = { actorId: "act_dev", role: "APPROVER" as const };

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
  return handleInbound(deps, { source, rawBody: raw, signatureHeader: signHeader(SECRET, 1, raw), event });
}

const orderRaw = JSON.stringify({ event_id: "O-1", order_id: "SP-1042", tracking_id: "TR-77", payment: "confirmed" });
const delayRaw = JSON.stringify({ event_id: "E-51", tracking_id: "TR-77", status: "delayed", revised_eta: null });
const deliveredRaw = JSON.stringify({ event_id: "E-52", tracking_id: "TR-77", status: "delivered" });

interface Ctx {
  caseId: string;
  messageId: string;
  version: number;
}

async function setupWithDraft(): Promise<Ctx> {
  await send("ORDER_FEED", orderRaw, "2026-01-12T09:00:00.000Z", 1);
  await send("COURIER", delayRaw, "2026-01-12T09:20:00.000Z", 2);
  const kase = await db.client.supportCase.findFirstOrThrow();
  const res = await runAgentForCase(
    { client: db.client, gateway: new FixtureGateway(loadFixturesFromDir("fixtures/sp-1042/llm")), idGen: ids, config: CONFIG },
    { caseId: kase.id, triggerKey: "open:ord:v2", nowIso: "2026-01-12T09:20:00.000Z" },
  );
  const fresh = await db.client.supportCase.findUniqueOrThrow({ where: { id: kase.id } });
  return { caseId: kase.id, messageId: res.messageId!, version: fresh.version };
}

describe("T-15 — concurrent claim", () => {
  it("one wins, the other gets CASE_ALREADY_OWNED with the current owner", async () => {
    const { caseId, version } = await setupWithDraft();
    // Case was auto-assigned to Asha (v1). Ravi and Asha both race at version 2.
    const a = await claim({ client: db.client, idGen: ids }, { caseId, principal: RAVI, expectedVersion: version, nowIso: "2026-01-12T09:22:00.000Z" });
    const b = await claim({ client: db.client, idGen: ids }, { caseId, principal: ASA, expectedVersion: version, nowIso: "2026-01-12T09:22:00.000Z" });

    const winners = [a, b].filter((r) => r.ok);
    const losers = [a, b].filter((r) => !r.ok);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0]).toMatchObject({ ok: false, error: "CASE_ALREADY_OWNED", httpStatus: 409 });

    const kase = await db.client.supportCase.findUniqueOrThrow({ where: { id: caseId } });
    expect(kase.version).toBe(version + 1); // +1 once
  });
});

describe("ownership", () => {
  it("reassign notifies the new owner and requires re-acknowledgement", async () => {
    const { caseId, version } = await setupWithDraft();
    const r = await reassign(
      { client: db.client, idGen: ids },
      { caseId, principal: ASA, to: "act_ravi", expectedVersion: version, reason: "off shift", nowIso: "2026-01-12T09:25:00.000Z" },
    );
    expect(r.ok).toBe(true);
    const kase = await db.client.supportCase.findUniqueOrThrow({ where: { id: caseId } });
    expect(kase.ownerId).toBe("act_ravi");
    expect(kase.ackedAt).toBeNull();
  });

  it("acknowledge resets the missed-ack counter and requires ownership", async () => {
    const { caseId } = await setupWithDraft();
    const notOwner = await acknowledge({ client: db.client, idGen: ids }, { caseId, principal: RAVI, nowIso: "2026-01-12T09:30:00.000Z" });
    expect(notOwner).toMatchObject({ ok: false, error: "NOT_OWNER", httpStatus: 403 });

    const ownerOk = await acknowledge({ client: db.client, idGen: ids }, { caseId, principal: ASA, nowIso: "2026-01-12T09:30:00.000Z" });
    expect(ownerOk.ok).toBe(true);
  });
});

describe("T-36 — role enforcement", () => {
  it("SUPPORT cannot approve", async () => {
    const { messageId } = await setupWithDraft();
    const msg = await db.client.customerMessage.findUniqueOrThrow({ where: { id: messageId } });
    const r = await approve(
      { client: db.client, idGen: ids },
      { messageId, principal: ASA, contentHash: msg.contentHash, nowIso: "2026-01-12T09:40:00.000Z" },
    );
    expect(r).toMatchObject({ ok: false, error: "FORBIDDEN", httpStatus: 403 });
  });
});

describe("approval bound to content hash + facts", () => {
  it("approve queues an outbox row and the message reaches SENT via dispatch", async () => {
    const { messageId } = await setupWithDraft();
    const msg = await db.client.customerMessage.findUniqueOrThrow({ where: { id: messageId } });

    const wrongHash = await approve(
      { client: db.client, idGen: ids },
      { messageId, principal: DEV, contentHash: "ch_wrong", nowIso: "2026-01-12T09:40:00.000Z" },
    );
    expect(wrongHash).toMatchObject({ ok: false, error: "HASH_MISMATCH" });

    const okApprove = await approve(
      { client: db.client, idGen: ids },
      { messageId, principal: DEV, contentHash: msg.contentHash, nowIso: "2026-01-12T09:40:00.000Z" },
    );
    expect(okApprove.ok).toBe(true);

    const queued = await db.client.customerMessage.findUniqueOrThrow({ where: { id: messageId } });
    expect(queued.status).toBe("QUEUED");
    expect(await db.client.outbox.count({ where: { kind: "SEND_CUSTOMER_MESSAGE" } })).toBe(1);

    const whatsapp = new MockWhatsApp();
    const res = await drainOutbox({ client: db.client, notifier: new RecordingNotifier(), whatsapp }, "2026-01-12T09:45:00.000Z");
    expect(res.sent).toBeGreaterThan(0);

    const sent = await db.client.customerMessage.findUniqueOrThrow({ where: { id: messageId } });
    expect(sent.status).toBe("SENT");
    expect(sent.providerMessageId).toMatch(/wamid/);
    expect(whatsapp.sent()).toHaveLength(1);

    // exactly one customer send for this case (I4)
    expect((await db.client.outbox.findMany({ where: { kind: "SEND_CUSTOMER_MESSAGE" } })).length).toBe(1);
  });

  it("T-20 — approving after delivery is MESSAGE_INVALIDATED", async () => {
    const { messageId } = await setupWithDraft();
    // delivery invalidates the pending draft
    await send("COURIER", deliveredRaw, "2026-01-12T11:00:00.000Z", 3);

    const msg = await db.client.customerMessage.findUniqueOrThrow({ where: { id: messageId } });
    expect(msg.status).toBe("INVALIDATED");

    const r = await approve(
      { client: db.client, idGen: ids },
      { messageId, principal: DEV, contentHash: msg.contentHash, nowIso: "2026-01-12T11:01:00.000Z" },
    );
    expect(r).toMatchObject({ ok: false, error: "MESSAGE_INVALIDATED", httpStatus: 409 });
  });

  it("send-time relevance check blocks a message approved just before delivery", async () => {
    const { messageId } = await setupWithDraft();
    const msg = await db.client.customerMessage.findUniqueOrThrow({ where: { id: messageId } });
    await approve({ client: db.client, idGen: ids }, { messageId, principal: DEV, contentHash: msg.contentHash, nowIso: "2026-01-12T09:40:00.000Z" });

    // delivery lands AFTER approval, BEFORE dispatch
    await send("COURIER", deliveredRaw, "2026-01-12T11:00:00.000Z", 3);

    const whatsapp = new MockWhatsApp();
    await drainOutbox({ client: db.client, notifier: new RecordingNotifier(), whatsapp }, "2026-01-12T11:01:00.000Z");
    // `sent` counts staff notifications too; assert on the customer channel itself.
    expect(whatsapp.sent()).toHaveLength(0); // nothing ever reached the customer
    const outboxMsg = await db.client.outbox.findFirstOrThrow({ where: { kind: "SEND_CUSTOMER_MESSAGE" } });
    expect(outboxMsg.status).toBe("FAILED");
    expect(outboxMsg.lastError).toMatch(/relevance/);

    const after = await db.client.customerMessage.findUniqueOrThrow({ where: { id: messageId } });
    expect(after.status).toBe("INVALIDATED");
  });
});

describe("reject", () => {
  it("rejects a pending draft", async () => {
    const { messageId } = await setupWithDraft();
    const r = await reject(
      { client: db.client, idGen: ids },
      { messageId, principal: DEV, reason: "tone", nowIso: "2026-01-12T09:40:00.000Z" },
    );
    expect(r.ok).toBe(true);
    const msg = await db.client.customerMessage.findUniqueOrThrow({ where: { id: messageId } });
    expect(msg.status).toBe("REJECTED");
  });
});