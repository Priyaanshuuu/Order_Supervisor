import { describe, it, expect } from "vitest";
import { buildPrompt, parseDecision, LiveOpenAiGateway } from "@infra/llm/openai";
import { LlmUnavailableError } from "@infra/llm/gateway";
import { buildFactsPacket } from "@core/facts";
import { runGates } from "@core/gates";

const packet = buildFactsPacket({
  caseId: "C-0001",
  order: { externalOrderId: "SP-1042", paymentStatus: "CONFIRMED", lifecycle: "SHIPPED", exception: "DELAYED" },
  eta: { state: "UNKNOWN", value: null },
  lastCourierAt: "2026-01-12T09:20:00.000Z",
  nowMs: Date.parse("2026-01-12T09:20:00.000Z"),
  timeline: [{ ref: "ev_2", at: "09:20", source: "courier", text: "delayed, revised_eta=null" }],
  ownership: { ownerFirst: "Asha", acknowledged: false, approver: "Dev" },
});

const goodDecision = {
  schema: "supervisor_decision.v1",
  assessment: { summary: "s", severity: "MEDIUM", why: "w", evidence: ["ev_2"] },
  abstain: { value: false, reason: null },
  recommended_action: "DRAFT_CUSTOMER_UPDATE",
  next_step_for_owner: "ack",
  unknowns: [],
  customer_message: {
    text: "Hi there, a quick update on your order SP-1042: it is running late, and the courier hasn't given us a new delivery date yet. Asha from our team will message you as soon as we hear more.",
    language: "en",
    claims: [],
  },
};

function fakeFetch(payload: unknown, ok = true, status = 200): typeof fetch {
  return (async () =>
    ({
      ok,
      status,
      json: async () => payload,
      text: async () => JSON.stringify(payload),
    }) as unknown as Response) as unknown as typeof fetch;
}

describe("prompt building", () => {
  it("separates instructions from the facts packet and includes the rules", () => {
    const { system, user } = buildPrompt(packet);
    expect(system).toContain("Never invent or estimate dates");
    expect(system).toContain("recommended_action must be one of FACTS.allowed_actions");
    expect(user).toContain("FACTS (JSON)");
    expect(user).toContain("SP-1042");
    expect(user).not.toContain("SYSTEM:"); // no instruction leakage into data
  });
});

describe("response parsing", () => {
  it("parses a bare JSON object", () => {
    expect(parseDecision(JSON.stringify(goodDecision)).schema).toBe("supervisor_decision.v1");
  });

  it("tolerates code fences and surrounding prose", () => {
    const wrapped = "Here you go:\n```json\n" + JSON.stringify(goodDecision) + "\n```\n";
    expect(parseDecision(wrapped).recommended_action).toBe("DRAFT_CUSTOMER_UPDATE");
  });

  it("throws on a non-decision payload", () => {
    expect(() => parseDecision("not json")).toThrow();
    expect(() => parseDecision(JSON.stringify({ hello: "world" }))).toThrow(LlmUnavailableError);
  });
});

describe("LiveOpenAiGateway", () => {
  it("calls the OpenAI-compatible endpoint and returns a decision", async () => {
    let captured: { url: string; body: unknown; auth: string | undefined } | null = null;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      captured = {
        url: String(url),
        body: JSON.parse(String(init.body)),
        auth: (init.headers as Record<string, string>)["authorization"],
      };
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: JSON.stringify(goodDecision) } }], usage: { prompt_tokens: 12, completion_tokens: 34 } }),
        text: async () => "",
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const gw = new LiveOpenAiGateway({ apiKey: "test-key", baseUrl: "https://api.example.com/v1", model: "free-model", fetchImpl });
    const res = await gw.run(packet);

    expect(res.source).toBe("LIVE");
    expect(res.model).toBe("free-model");
    expect(res.tokensIn).toBe(12);
    expect(res.tokensOut).toBe(34);
    expect(captured!.url).toBe("https://api.example.com/v1/chat/completions");
    expect(captured!.auth).toBe("Bearer test-key");
    expect((captured!.body as { model: string }).model).toBe("free-model");
  });

  it("a good live decision passes the deterministic gates", async () => {
    const gw = new LiveOpenAiGateway({
      apiKey: "k",
      baseUrl: "https://x/v1",
      model: "m",
      fetchImpl: fakeFetch({ choices: [{ message: { content: JSON.stringify(goodDecision) } }] }),
    });
    const res = await gw.run(packet);
    expect(runGates(res.decision, packet).pass).toBe(true);
  });

  it("an unsafe live decision (date promise) is caught by the gates", async () => {
    const bad = { ...goodDecision, customer_message: { ...goodDecision.customer_message, text: "It will arrive by tomorrow." } };
    const gw = new LiveOpenAiGateway({
      apiKey: "k",
      baseUrl: "https://x/v1",
      model: "m",
      fetchImpl: fakeFetch({ choices: [{ message: { content: JSON.stringify(bad) } }] }),
    });
    const res = await gw.run(packet);
    expect(runGates(res.decision, packet).pass).toBe(false); // agentRun then falls back to template
  });

  it("HTTP errors surface as LlmUnavailableError (→ template fallback)", async () => {
    const gw = new LiveOpenAiGateway({
      apiKey: "k",
      baseUrl: "https://x/v1",
      model: "m",
      fetchImpl: fakeFetch({ error: "bad key" }, false, 401),
    });
    await expect(gw.run(packet)).rejects.toBeInstanceOf(LlmUnavailableError);
  });

  it("a network failure surfaces as LlmUnavailableError", async () => {
    const failing = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const gw = new LiveOpenAiGateway({ apiKey: "k", baseUrl: "https://x/v1", model: "m", fetchImpl: failing });
    await expect(gw.run(packet)).rejects.toBeInstanceOf(LlmUnavailableError);
  });
});
