import type { FactsPacketV1 } from "@core/facts";
import type { SupervisorDecision } from "@core/gates";

/**
 * LLM gateway (doc 05, doc 09 §9): provider-agnostic, called OUTSIDE any
 * transaction (ADR-4), returning a typed SupervisorDecision.
 *
 * - fixture mode (default): deterministic decisions keyed by
 *   (prompt_version, facts_hash) — replay is reproducible and offline.
 * - live mode (--live): real provider call, still schema-validated on return.
 */

export interface LlmCallResult {
  decision: SupervisorDecision;
  /** "FIXTURE" | "LIVE" | "TEMPLATE" */
  source: string;
  model: string;
  promptVersion: string;
  tokensIn: number;
  tokensOut: number;
  latencyMs: number;
}

export interface LlmGateway {
  run(packet: FactsPacketV1): Promise<LlmCallResult>;
}

export const PROMPT_VERSION = "v1";

export class LlmUnavailableError extends Error {
  constructor(reason = "LLM unavailable") {
    super(reason);
    this.name = "LlmUnavailableError";
  }
}

/**
 * Fixture gateway: looks up a recorded decision by (prompt_version, facts_hash).
 * When nothing is recorded it THROWS — the caller falls back to the template
 * (this is what T-31 exercises: LLM unavailable → template draft flagged).
 *
 * Fixtures live in `fixtures/sp-1042/llm/<facts_hash>.json`.
 */
export class FixtureGateway implements LlmGateway {
  constructor(private readonly fixtures: Map<string, SupervisorDecision>) {}

  async run(packet: FactsPacketV1): Promise<LlmCallResult> {
    const key = packetKey(packet);
    const hit = this.fixtures.get(key);
    if (!hit) throw new LlmUnavailableError(`no fixture for ${key}`);
    return {
      decision: hit,
      source: "FIXTURE",
      model: "fixture",
      promptVersion: PROMPT_VERSION,
      tokensIn: 0,
      tokensOut: 0,
      latencyMs: 0,
    };
  }
}

/**
 * Live gateway — a thin adapter. Not wired to a real provider in the pilot
 * (LLM_MODE=fixture by default); structured output is re-validated by gates.
 */
export class LiveGateway implements LlmGateway {
  constructor(private readonly impl: (packet: FactsPacketV1) => Promise<SupervisorDecision>) {}

  async run(packet: FactsPacketV1): Promise<LlmCallResult> {
    const t0 = Date.now();
    const decision = await this.impl(packet);
    return {
      decision,
      source: "LIVE",
      model: "live",
      promptVersion: PROMPT_VERSION,
      tokensIn: 0,
      tokensOut: 0,
      latencyMs: Date.now() - t0,
    };
  }
}

/** Fixture lookup key: prompt version + the packet's fact-relevant content. */
export function packetKey(packet: FactsPacketV1): string {
  // Mirrors factsHash fields so fixtures stay keyed by what matters.
  return `${PROMPT_VERSION}:${packet.order.id}:${packet.order.exception}:${packet.eta.state}`;
}