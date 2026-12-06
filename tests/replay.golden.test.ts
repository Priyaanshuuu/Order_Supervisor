import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createTestDb, seedRoster, type TestDb } from "./helpers/testdb";
import { handleInbound, type IngestDeps, type IngestResult } from "@supervisor/ingest";
import { mapCourierEvent, mapOrderEvent } from "@supervisor/mapping";
import { runAgentForCase } from "@supervisor/agentRun";
import { onTick } from "@supervisor/tick";
import { drainOutbox } from "@infra/outboxDispatch";
import { signHeader } from "@infra/auth";
import { SeqIds } from "@infra/ids";
import { SimClock } from "@infra/clock";
import { FixtureGateway } from "@infra/llm/gateway";
import { loadFixturesFromDir } from "@infra/llm/fixtures";
import { RecordingNotifier } from "@infra/providers/notifier-console";
import { MockWhatsApp } from "@infra/providers/whatsapp-mock";
import { checkInvariants } from "../scripts/invariants";

/**
 * Golden replay (T-01, doc 08 §2): the exact SP-1042 sequence through the real
 * handlers, asserting the final snapshot from doc 08 §2 and all invariants.
 */

const SECRET = "dev-secret";
const CONFIG = { followUpMinutes: 60, escalateAfterMisses: 2 };
const START = "2026-01-12T09:00:00+05:30";

let db: TestDb;
let deps: IngestDeps;
let ids: SeqIds;
let clock: SimClock;

beforeEach(async () => {
  db = await createTestDb();
  await seedRoster(db.client);
  ids = new SeqIds();
  clock = new SimClock(START);
  deps = { client: db.client, webhookSecret: SECRET, idGen: ids, config: CONFIG };
});

afterEach(async () => {
  await db.close();
});

async function deliver(source: "ORDER_FEED" | "COURIER", raw: string): Promise<IngestResult> {
  const map = source === "ORDER_FEED" ? mapOrderEvent : mapCourierEvent;
  const event = map(JSON.parse(raw), { receivedAt: clock.nowIso(), seq: 0 });
  return handleInbound(deps, { source, rawBody: raw, signatureHeader: signHeader(SECRET, 1, raw), event });
}

async function drainAgentRuns() {
  for (;;) {
    const job = await db.client.scheduledJob.findFirst({ where: { status: "PENDING", kind: "AGENT_RUN" }, orderBy: { id: "asc" } });
    if (!job) break;
    await runAgentForCase(
      { client: db.client, gateway: new FixtureGateway(loadFixturesFromDir("fixtures/sp-1042/llm")), idGen: ids, config: CONFIG },
      { caseId: job.caseId, triggerKey: job.dedupeKey, nowIso: clock.nowIso() },
    );
    await db.client.scheduledJob.update({ where: { id: job.id }, data: { status: "DONE" } });
  }
}

async function runReplay() {
  await deliver("ORDER_FEED", JSON.stringify({ event_id: "O-1", order_id: "SP-1042", tracking_id: "TR-77", payment: "confirmed" }));
  await drainAgentRuns();

  clock.advanceTo("2026-01-12T09:20:00+05:30");
  const d = await deliver("COURIER", JSON.stringify({ event_id: "E-51", tracking_id: "TR-77", status: "delayed", revised_eta: null }));
  await drainAgentRuns();

  clock.advanceTo("2026-01-12T09:21:00+05:30");
  const dup = await deliver("COURIER", JSON.stringify({ event_id: "E-51", tracking_id: "TR-77", status: "delayed", revised_eta: null }));

  clock.advanceTo("2026-01-12T10:20:00+05:30");
  await onTick({ client: db.client, idGen: ids, config: CONFIG }, clock.nowIso());
  // internal notifications only; the mock WhatsApp is set to fail so any customer
  // send would surface loudly (there should be none in the base replay).
  await drainOutbox({ client: db.client, notifier: new RecordingNotifier(), whatsapp: new MockWhatsApp("fail") }, clock.nowIso());

  clock.advanceTo("2026-01-12T11:00:00+05:30");
  const del = await deliver("COURIER", JSON.stringify({ event_id: "E-52", tracking_id: "TR-77", status: "delivered" }));
  await drainAgentRuns();

  return { d, dup, del };
}

describe("golden replay — SP-1042 (T-01)", () => {
  it("produces the doc 08 §2 final snapshot", async () => {
    const { d, dup, del } = await runReplay();
    expect(d.outcome).toBe("ACCEPTED_APPLIED");
    expect(dup.outcome).toBe("DUPLICATE_IDENTICAL");
    expect(del.outcome).toBe("ACCEPTED_APPLIED");

    // Receipts: 3 accepted (O-1, E-51, E-52) + 1 duplicate
    const receipts = await db.client.ingestReceipt.groupBy({ by: ["outcome"], _count: true });
    const byOutcome = Object.fromEntries(receipts.map((r) => [r.outcome, r._count]));
    expect(byOutcome["ACCEPTED_APPLIED"]).toBe(3);
    expect(byOutcome["DUPLICATE_IDENTICAL"]).toBe(1);

    expect(await db.client.event.count()).toBe(3);

    const order = await db.client.order.findFirstOrThrow();
    expect(order.lifecycle).toBe("DELIVERED");
    expect(order.exception).toBe("NONE");
    expect(order.closedAt).not.toBeNull();

    const kase = await db.client.supportCase.findFirstOrThrow();
    expect(kase.status).toBe("CLOSED");
    expect(kase.closeReason).toBe("DELIVERED_BY_COURIER");
    expect(kase.ownerId).toBe("act_asha");
    expect(kase.activeKey).toBeNull();

    const msgs = await db.client.customerMessage.findMany();
    expect(msgs).toHaveLength(1);
    expect(msgs[0].status).toBe("INVALIDATED");
    expect(msgs[0].invalidatedReason).toBe("ORDER_DELIVERED");

    const jobs = await db.client.scheduledJob.findMany();
    const followUps = jobs.filter((j) => j.kind === "FOLLOW_UP");
    expect(followUps.every((j) => j.status !== "PENDING")).toBe(true);

    // one agent run (one LLM call)
    expect(await db.client.agentRun.count()).toBe(1);

    // 0 customer sends
    expect(await db.client.outbox.count({ where: { kind: "SEND_CUSTOMER_MESSAGE" } })).toBe(0);

    // invariants all hold
    const inv = await checkInvariants(db.client);
    const failed = inv.filter((i) => !i.ok);
    expect(failed, JSON.stringify(failed)).toHaveLength(0);
  });

  it("is deterministic: two runs end with the same state hash (modulo ids)", async () => {
    const hash1 = await runAndHash();
    // fresh DB for the second run
    await db.close();
    db = await createTestDb();
    await seedRoster(db.client);
    ids = new SeqIds();
    clock = new SimClock(START);
    deps = { client: db.client, webhookSecret: SECRET, idGen: ids, config: CONFIG };
    const hash2 = await runAndHash();
    expect(hash2).toBe(hash1);
  });
});

async function runAndHash(): Promise<string> {
  await runReplay();
  const order = await db.client.order.findFirstOrThrow();
  const kase = await db.client.supportCase.findFirstOrThrow();
  const msgs = await db.client.customerMessage.findMany({ orderBy: { seq: "asc" } });
  return JSON.stringify({
    lifecycle: order.lifecycle,
    exception: order.exception,
    eta: order.etaState,
    case: kase.status,
    closeReason: kase.closeReason,
    owner: kase.ownerId,
    msgs: msgs.map((m) => ({ status: m.status, body: m.body, reason: m.invalidatedReason })),
  });
}
