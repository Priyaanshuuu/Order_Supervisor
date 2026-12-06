import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createTestDb, seedRoster, type TestDb } from "../helpers/testdb";
import { handleInbound, type IngestDeps } from "@supervisor/ingest";
import { mapCourierEvent, mapOrderEvent } from "@supervisor/mapping";
import { runAgentForCase } from "@supervisor/agentRun";
import { signHeader } from "@infra/auth";
import { SeqIds } from "@infra/ids";
import { FixtureGateway } from "@infra/llm/gateway";
import { loadFixturesFromDir } from "@infra/llm/fixtures";
import { LiveOpenAiGateway } from "@infra/llm/openai";

/**
 * Both LLM modes must produce a valid, gate-passing draft through the SAME
 * agent-run path: fixture (default) and live (OpenAI-compatible, injected fetch).
 */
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

const orderRaw = JSON.stringify({ event_id: "O-1", order_id: "SP-1042", tracking_id: "TR-77", payment: "confirmed" });
const delayRaw = JSON.stringify({ event_id: "E-51", tracking_id: "TR-77", status: "delayed", revised_eta: null });

async function setup(): Promise<string> {
  const send = async (source: "ORDER_FEED" | "COURIER", raw: string, seq: number) => {
    const event =
      source === "ORDER_FEED"
        ? mapOrderEvent(JSON.parse(raw), { receivedAt: "2026-01-12T09:20:00.000Z", seq })
        : mapCourierEvent(JSON.parse(raw), { receivedAt: "2026-01-12T09:20:00.000Z", seq });
    return handleInbound(deps, { source, rawBody: raw, signatureHeader: signHeader(SECRET, 1, raw), event });
  };
  await send("ORDER_FEED", orderRaw, 1);
  await send("COURIER", delayRaw, 2);
  const kase = await db.client.supportCase.findFirstOrThrow();
  return kase.id;
}

describe("fixture mode (offline)", () => {
  it("produces an LLM draft that passes the gates", async () => {
    const caseId = await setup();
    const res = await runAgentForCase(
      { client: db.client, gateway: new FixtureGateway(loadFixturesFromDir("fixtures/sp-1042/llm")), idGen: ids, config: CONFIG },
      { caseId, triggerKey: "t", nowIso: "2026-01-12T09:20:00.000Z" },
    );
    expect(res.gateResult).toBe("PASS");
    const m = await db.client.customerMessage.findUniqueOrThrow({ where: { id: res.messageId! } });
    expect(m.generatedBy).toBe("LLM");
    expect(m.status).toBe("PENDING_APPROVAL");
  });
});

describe("live mode (OpenAI-compatible, injected fetch)", () => {
  it("produces a live LLM draft that passes the gates", async () => {
    const caseId = await setup();
    const decision = {
      schema: "supervisor_decision.v1",
      assessment: { summary: "Delayed, no new date.", severity: "MEDIUM", why: "ETA unknown.", evidence: ["ev_2"] },
      abstain: { value: false, reason: null },
      recommended_action: "DRAFT_CUSTOMER_UPDATE",
      next_step_for_owner: "Check tracking and acknowledge.",
      unknowns: ["revised delivery date"],
      customer_message: {
        text: "Hi there, a quick update on your order SP-1042: it is running late, and the courier hasn't given us a new delivery date yet. Asha from our team will message you as soon as we hear more.",
        language: "en",
        claims: [],
      },
    };
    const fetchImpl = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: JSON.stringify(decision) } }], usage: {} }),
        text: async () => "",
      }) as unknown as Response) as unknown as typeof fetch;

    const gateway = new LiveOpenAiGateway({ apiKey: "k", baseUrl: "https://x/v1", model: "free", fetchImpl });
    const res = await runAgentForCase(
      { client: db.client, gateway, idGen: ids, config: CONFIG },
      { caseId, triggerKey: "t", nowIso: "2026-01-12T09:20:00.000Z" },
    );

    expect(res.gateResult).toBe("PASS");
    expect(res.source).toBe("LIVE");
    const m = await db.client.customerMessage.findUniqueOrThrow({ where: { id: res.messageId! } });
    expect(m.generatedBy).toBe("LLM");
    expect(m.body).not.toMatch(/by tomorrow|within \d+ (hour|day)/i);
  });

  it("an unsafe live response falls back to the template (FELL_BACK)", async () => {
    const caseId = await setup();
    const fetchImpl = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: JSON.stringify({ schema: "supervisor_decision.v1", assessment: { summary: "s", severity: "L", why: "w", evidence: [] }, abstain: { value: false, reason: null }, recommended_action: "DRAFT_CUSTOMER_UPDATE", next_step_for_owner: "n", unknowns: [], customer_message: { text: "It will arrive by tomorrow.", language: "en", claims: [] } }) } }],
        }),
        text: async () => "",
      }) as unknown as Response) as unknown as typeof fetch;

    const gateway = new LiveOpenAiGateway({ apiKey: "k", baseUrl: "https://x/v1", model: "free", fetchImpl });
    const res = await runAgentForCase(
      { client: db.client, gateway, idGen: ids, config: CONFIG },
      { caseId, triggerKey: "t", nowIso: "2026-01-12T09:20:00.000Z" },
    );

    expect(res.gateResult).toBe("FELL_BACK");
    const m = await db.client.customerMessage.findUniqueOrThrow({ where: { id: res.messageId! } });
    expect(m.generatedBy).toBe("TEMPLATE");
    expect(m.body).not.toMatch(/by tomorrow/i);
  });
});
