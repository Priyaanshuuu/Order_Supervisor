import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createTestDb, seedRoster, type TestDb } from "../helpers/testdb";
import { handleInbound, type IngestDeps } from "@supervisor/ingest";
import { mapCourierEvent, mapOrderEvent } from "@supervisor/mapping";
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

function orderBody() {
  return JSON.stringify({
    event_id: "O-1",
    order_id: "SP-1042",
    tracking_id: "TR-77",
    payment: "confirmed",
  });
}
function delayBody() {
  return JSON.stringify({ event_id: "E-51", tracking_id: "TR-77", status: "delayed", revised_eta: null });
}
function deliveryBody() {
  return JSON.stringify({ event_id: "E-52", tracking_id: "TR-77", status: "delivered" });
}

async function sendOrder(receivedAt: string, seq: number) {
  const raw = orderBody();
  return handleInbound(deps, {
    source: "ORDER_FEED",
    rawBody: raw,
    signatureHeader: signHeader(SECRET, 1_768_199_400, raw),
    event: mapOrderEvent(JSON.parse(raw), { receivedAt, seq }),
  });
}
async function sendCourier(raw: string, receivedAt: string, seq: number) {
  return handleInbound(deps, {
    source: "COURIER",
    rawBody: raw,
    signatureHeader: signHeader(SECRET, 1_768_199_400, raw),
    event: mapCourierEvent(JSON.parse(raw), { receivedAt, seq }),
  });
}

describe("ingest — happy path (09:20)", () => {
  it("applies the order feed, then opens one case on the delay", async () => {
    const o = await sendOrder("2026-01-12T09:00:00.000Z", 1);
    expect(o.outcome).toBe("ACCEPTED_APPLIED");

    const d = await sendCourier(delayBody(), "2026-01-12T09:20:00.000Z", 2);
    expect(d.outcome).toBe("ACCEPTED_APPLIED");
    expect(d.material).toBe(true);

    const order = await db.client.order.findUniqueOrThrow({
      where: { merchantId_externalOrderId: { merchantId: "m_demo", externalOrderId: "SP-1042" } },
    });
    expect(order.exception).toBe("DELAYED");
    expect(order.etaState).toBe("UNKNOWN");

    const cases = await db.client.supportCase.findMany({ where: { orderId: order.id } });
    expect(cases).toHaveLength(1);
    expect(cases[0].activeKey).toBe("SP-1042");
    expect(cases[0].ownerId).toBe("act_asha");

    const jobs = await db.client.scheduledJob.findMany({ where: { caseId: cases[0].id } });
    expect(jobs.map((j) => j.kind).sort()).toEqual(["AGENT_RUN", "FOLLOW_UP"]);
    const followUp = jobs.find((j) => j.kind === "FOLLOW_UP")!;
    expect(followUp.runAt.toISOString()).toBe(new Date(Date.parse("2026-01-12T09:20:00.000Z") + 3600_000).toISOString());
  });
});

describe("T-02/T-03 — duplicate protection", () => {
  it("T-02: an identical replay creates only a receipt (no new effects)", async () => {
    await sendOrder("2026-01-12T09:00:00.000Z", 1);
    await sendCourier(delayBody(), "2026-01-12T09:20:00.000Z", 2);

    const before = await snapshot();
    const dup = await sendCourier(delayBody(), "2026-01-12T09:21:00.000Z", 3);
    expect(dup.outcome).toBe("DUPLICATE_IDENTICAL");
    expect(dup.eventId).not.toBeNull();

    const after = await snapshot();
    expect(after).toEqual(before); // events/orders/cases/jobs/outbox/agent_runs unchanged
  });

  it("T-03: ten parallel-ish replays produce one event, one case", async () => {
    await sendOrder("2026-01-12T09:00:00.000Z", 1);
    await sendCourier(delayBody(), "2026-01-12T09:20:00.000Z", 2);
    for (let i = 0; i < 9; i++) {
      await sendCourier(delayBody(), `2026-01-12T09:2${i}:00.000Z`, 3 + i);
    }
    expect(await db.client.event.count()).toBe(2); // O-1 + E-51
    expect(await db.client.supportCase.count()).toBe(1);
    expect(await db.client.ingestReceipt.count()).toBe(11); // 2 accepted + 9 duplicates
  });

  it("flags DUPLICATE_CONFLICTING when the same event id carries different bytes", async () => {
    await sendOrder("2026-01-12T09:00:00.000Z", 1);
    await sendCourier(delayBody(), "2026-01-12T09:20:00.000Z", 2);
    const conflicting = JSON.stringify({
      event_id: "E-51",
      tracking_id: "TR-77",
      status: "delayed",
      revised_eta: "2026-01-13T00:00:00.000Z",
    });
    const dup = await sendCourier(conflicting, "2026-01-12T09:21:00.000Z", 3);
    expect(dup.outcome).toBe("DUPLICATE_CONFLICTING");
  });
});

describe("T-05 — semantic duplicate is a NOOP", () => {
  it("a new id with the same state does not bump the version or open a case", async () => {
    await sendOrder("2026-01-12T09:00:00.000Z", 1);
    await sendCourier(delayBody(), "2026-01-12T09:20:00.000Z", 2);

    const order1 = await db.client.order.findFirstOrThrow();
    const sameState = JSON.stringify({
      event_id: "E-51b",
      tracking_id: "TR-77",
      status: "delayed",
      revised_eta: null,
    });
    const r = await sendCourier(sameState, "2026-01-12T09:40:00.000Z", 3);
    expect(r.outcome).toBe("NOOP");
    expect(r.material).toBe(false);

    const order2 = await db.client.order.findFirstOrThrow();
    expect(order2.version).toBe(order1.version); // no version bump
    expect(await db.client.supportCase.count()).toBe(1); // still one case
  });
});

describe("T-23 — delivered-before-delayed (out of order)", () => {
  it("applies delivered; the late delayed is LATE_STALE and opens no case", async () => {
    await sendOrder("2026-01-12T09:00:00.000Z", 1);
    // delivered arrives FIRST (lower arrival seq) with an 11:00 timestamp
    const del = await sendCourier(deliveryBody(), "2026-01-12T11:00:00.000Z", 2);
    expect(del.material).toBe(true);

    // the delayed arrives later but with an OLDER timestamp (09:20)
    const late = await sendCourier(delayBody(), "2026-01-12T09:20:00.000Z", 3);
    expect(late.flags).toContain("LATE_STALE");
    expect(late.material).toBe(false);

    const order = await db.client.order.findFirstOrThrow();
    expect(order.lifecycle).toBe("DELIVERED");
    expect(await db.client.supportCase.count()).toBe(0); // no case opened
  });
});

describe("T-33 — bad signature", () => {
  it("401, receipt only, no events/cases/outbox", async () => {
    const raw = delayBody();
    const res = await handleInbound(deps, {
      source: "COURIER",
      rawBody: raw,
      signatureHeader: "t=1,v1=deadbeef",
      event: mapCourierEvent(JSON.parse(raw), { receivedAt: "2026-01-12T09:20:00.000Z", seq: 1 }),
    });
    expect(res.httpStatus).toBe(401);
    expect(res.outcome).toBe("REJECTED_SIGNATURE");
    expect(await db.client.event.count()).toBe(0);
    expect(await db.client.supportCase.count()).toBe(0);
    expect(await db.client.outbox.count()).toBe(0);
    const receipts = await db.client.ingestReceipt.findMany();
    expect(receipts).toHaveLength(1);
    expect(receipts[0].signatureOk).toBe(false);
  });
});

describe("quarantine — unknown tracking id", () => {
  it("quarantines a courier event with no matching order", async () => {
    const r = await sendCourier(delayBody(), "2026-01-12T09:20:00.000Z", 1);
    expect(r.outcome).toBe("QUARANTINED");
    const ev = await db.client.event.findFirstOrThrow();
    expect(ev.status).toBe("QUARANTINED");
    expect(await db.client.supportCase.count()).toBe(0);
  });
});

async function snapshot() {
  return {
    events: await db.client.event.count(),
    orders: await db.client.order.count(),
    cases: await db.client.supportCase.count(),
    jobs: await db.client.scheduledJob.count(),
    outbox: await db.client.outbox.count(),
    agentRuns: await db.client.agentRun.count(),
  };
}
