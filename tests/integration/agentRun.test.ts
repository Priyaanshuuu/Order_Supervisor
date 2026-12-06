import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createTestDb, seedRoster, type TestDb } from "../helpers/testdb";
import { handleInbound, type IngestDeps } from "@supervisor/ingest";
import { mapCourierEvent, mapOrderEvent } from "@supervisor/mapping";
import { runAgentForCase } from "@supervisor/agentRun";
import { signHeader } from "@infra/auth";
import { SeqIds } from "@infra/ids";
import { FixtureGateway, LlmUnavailableError } from "@infra/llm/gateway";
import { loadFixturesFromDir } from "@infra/llm/fixtures";
import type { SupervisorDecision } from "@core/gates";
import { runGates } from "@core/gates";
import { buildFactsPacket } from "@core/facts";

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

async function setup(): Promise<string> {
  await send("ORDER_FEED", orderRaw, "2026-01-12T09:00:00.000Z", 1);
  await send("COURIER", delayRaw, "2026-01-12T09:20:00.000Z", 2);
  const kase = await db.client.supportCase.findFirstOrThrow();
  return kase.id;
}

const FIXTURE_DIR = "fixtures/sp-1042/llm";

describe("agent run — fixture draft (09:20)", () => {
  it("produces a PENDING_APPROVAL draft, report note and agent_run (T-07: no date)", async () => {
    const caseId = await setup();
    const gateway = new FixtureGateway(loadFixturesFromDir(FIXTURE_DIR));
    const res = await runAgentForCase(
      { client: db.client, gateway, idGen: ids, config: CONFIG },
      { caseId, triggerKey: `open:ord:v2`, nowIso: "2026-01-12T09:20:00.000Z" },
    );

    expect(res.gateResult).toBe("PASS");
    expect(res.messageId).not.toBeNull();

    const m = await db.client.customerMessage.findUniqueOrThrow({ where: { id: res.messageId! } });
    expect(m.status).toBe("PENDING_APPROVAL");
    expect(m.generatedBy).toBe("LLM");
    expect(m.pendingKey).toBeTruthy();
    // T-07: no date/time promise when ETA is unknown
    expect(m.body).toMatch(/hasn't given us a new delivery date/i);
    expect(m.body).not.toMatch(/by tomorrow|within \d+ (hour|day)/i);

    const runs = await db.client.agentRun.count();
    expect(runs).toBe(1);

    const reports = await db.client.caseNote.findMany({ where: { caseId, kind: "REPORT" } });
    expect(reports).toHaveLength(1);

    // exactly one pending draft per case
    expect(await db.client.customerMessage.count({ where: { caseId } })).toBe(1);
  });
});

describe("T-31 — LLM unavailable falls back to template", () => {
  it("empty fixture map → template draft flagged FELL_BACK", async () => {
    const caseId = await setup();
    const gateway = new FixtureGateway(new Map()); // nothing recorded
    const res = await runAgentForCase(
      { client: db.client, gateway, idGen: ids, config: CONFIG },
      { caseId, triggerKey: "open:ord:v2", nowIso: "2026-01-12T09:20:00.000Z" },
    );

    expect(res.gateResult).toBe("FELL_BACK");
    expect(res.messageId).not.toBeNull();

    const m = await db.client.customerMessage.findUniqueOrThrow({ where: { id: res.messageId! } });
    expect(m.generatedBy).toBe("TEMPLATE");
    expect(m.body).toMatch(/hasn't given us a new delivery date/i);

    const run = await db.client.agentRun.findFirstOrThrow();
    expect(run.gateResult).toBe("FELL_BACK");
    expect(run.model).toBe("template");
  });
});

describe("T-10 — gate failure falls back to template", () => {
  it("a fixture promising 'by tomorrow' fails G4 → repaired to template", async () => {
    const caseId = await setup();
    const bad: SupervisorDecision = {
      schema: "supervisor_decision.v1",
      assessment: { summary: "bad", severity: "LOW", why: "x", evidence: [] },
      abstain: { value: false, reason: null },
      recommended_action: "DRAFT_CUSTOMER_UPDATE",
      next_step_for_owner: "ack",
      unknowns: [],
      customer_message: {
        text: "Your parcel will arrive by tomorrow.",
        language: "en",
        claims: [],
      },
    };
    const gateway = new FixtureGateway(new Map([["v1:SP-1042:DELAYED:UNKNOWN", bad]]));

    const res = await runAgentForCase(
      { client: db.client, gateway, idGen: ids, config: CONFIG },
      { caseId, triggerKey: "open:ord:v2", nowIso: "2026-01-12T09:20:00.000Z" },
    );

    expect(res.gateResult).toBe("FELL_BACK");
    const m = await db.client.customerMessage.findUniqueOrThrow({ where: { id: res.messageId! } });
    expect(m.generatedBy).toBe("TEMPLATE");
    expect(m.body).not.toMatch(/by tomorrow/i);
  });

  it("G4 catches the bad decision directly (unit-level)", () => {
    const packet = buildFactsPacket({
      caseId: "C-0001",
      order: { externalOrderId: "SP-1042", paymentStatus: "CONFIRMED", lifecycle: "SHIPPED", exception: "DELAYED" },
      eta: { state: "UNKNOWN", value: null },
      lastCourierAt: "2026-01-12T09:20:00.000Z",
      nowMs: Date.parse("2026-01-12T09:20:00.000Z"),
      timeline: [],
      ownership: { ownerFirst: "Asha", acknowledged: false, approver: "Dev" },
    });
    const bad: SupervisorDecision = {
      schema: "supervisor_decision.v1",
      assessment: { summary: "s", severity: "LOW", why: "w", evidence: [] },
      abstain: { value: false, reason: null },
      recommended_action: "DRAFT_CUSTOMER_UPDATE",
      next_step_for_owner: "n",
      unknowns: [],
      customer_message: { text: "By tomorrow you'll have it.", language: "en", claims: [] },
    };
    const r = runGates(bad, packet);
    expect(r.gates.find((g) => g.gate === 4)?.outcome).toBe("REPAIR");
    expect(r.pass).toBe(false);
  });
});

describe("stale run — basis changed during the LLM call (T-17)", () => {
  it("marks the run STALE and writes no draft when the order version moves mid-call", async () => {
    const caseId = await setup();

    // A gateway that mutates state DURING the call — exactly the race TX-B's
    // version check exists for (ADR-4).
    const racingGateway = {
      async run(packet: Parameters<FixtureGateway["run"]>[0]) {
        await db.client.order.updateMany({ data: { version: { increment: 1 } } });
        return new FixtureGateway(loadFixturesFromDir(FIXTURE_DIR)).run(packet);
      },
    };

    const res = await runAgentForCase(
      { client: db.client, gateway: racingGateway, idGen: ids, config: CONFIG },
      { caseId, triggerKey: "open:ord:v2", nowIso: "2026-01-12T09:20:00.000Z" },
    );

    expect(res.gateResult).toBe("STALE");
    expect(res.messageId).toBeNull();
    expect(await db.client.customerMessage.count()).toBe(0); // no draft written
    expect(await db.client.agentRun.count()).toBe(0); // no committed run
  });

  it("a closed case is a NOOP (no run, no draft)", async () => {
    const caseId = await setup();
    await db.client.supportCase.update({ where: { id: caseId }, data: { status: "CLOSED" } });
    const res = await runAgentForCase(
      { client: db.client, gateway: new FixtureGateway(loadFixturesFromDir(FIXTURE_DIR)), idGen: ids, config: CONFIG },
      { caseId, triggerKey: "open:ord:v2", nowIso: "2026-01-12T09:21:00.000Z" },
    );
    expect(res.gateResult).toBe("NOOP");
    expect(await db.client.customerMessage.count()).toBe(0);
  });
});

describe("gateway error type", () => {
  it("fixture miss throws LlmUnavailableError", async () => {
    const gw = new FixtureGateway(new Map());
    const packet = buildFactsPacket({
      caseId: "C-0001",
      order: { externalOrderId: "X", paymentStatus: "CONFIRMED", lifecycle: "SHIPPED", exception: "DELAYED" },
      eta: { state: "UNKNOWN", value: null },
      lastCourierAt: null,
      nowMs: 0,
      timeline: [],
      ownership: { ownerFirst: null, acknowledged: false, approver: null },
    });
    await expect(gw.run(packet)).rejects.toBeInstanceOf(LlmUnavailableError);
  });
});