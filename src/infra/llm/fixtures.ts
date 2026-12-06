import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { SupervisorDecision } from "@core/gates";
import { FixtureGateway, packetKey } from "./gateway";
import type { FactsPacketV1 } from "@core/facts";

/**
 * Fixture loader for `LLM_MODE=fixture` (doc 09 §8): recorded decisions, keyed
 * by (prompt_version, packet identity), so replay is deterministic and offline.
 */

export type FixtureMap = Map<string, SupervisorDecision>;

export function loadFixturesFromDir(dir: string): FixtureMap {
  const map: FixtureMap = new Map();
  if (!existsSync(dir)) return map;
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".json")) continue;
    try {
      const raw = JSON.parse(readFileSync(join(dir, file), "utf8")) as {
        key?: string;
        decision: SupervisorDecision;
      };
      if (raw.key && raw.decision) map.set(raw.key, raw.decision);
    } catch {
      // ignore malformed fixture files — they simply won't match
    }
  }
  return map;
}

export function fixtureGateway(map: FixtureMap): FixtureGateway {
  return new FixtureGateway(map);
}

/** Convenience: build a fixture record for a packet (used by scripts). */
export function fixtureRecord(packet: FactsPacketV1, decision: SupervisorDecision) {
  return { key: packetKey(packet), decision };
}