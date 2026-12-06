import type { Ownership } from "./types";

/**
 * Roster-based owner assignment (doc 08 §2, rule "least_open_cases").
 * Pure: takes the roster and current open-case counts, returns the chosen owner.
 * Tie-break is deterministic by actor id so replays are reproducible.
 */

export interface RosterActor {
  id: string;
  name: string;
  role: string; // SUPPORT | LEAD | APPROVER | ADMIN
  onDuty: boolean;
}

export interface OpenCaseRef {
  ownerId: string | null;
  ownership: Ownership;
  status: string; // OPEN | CLOSED
  episode: number;
}

const OPEN = "OPEN";

/**
 * Count currently-open cases owned by each actor.
 */
export function openCaseCounts(cases: OpenCaseRef[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const c of cases) {
    if (c.status !== OPEN || c.ownerId === null) continue;
    counts.set(c.ownerId, (counts.get(c.ownerId) ?? 0) + 1);
  }
  return counts;
}

/**
 * Pick the SUPPORT actor with the fewest open cases (least_open_cases).
 * Only on-duty SUPPORT actors are eligible. Ties break by actor id (ascending).
 * Returns null when no eligible actor exists.
 */
export function pickOwner(actors: RosterActor[], openCounts: Map<string, number>): RosterActor | null {
  const eligible = actors
    .filter((a) => a.role === "SUPPORT" && a.onDuty)
    .sort((a, b) => {
      const ca = openCounts.get(a.id) ?? 0;
      const cb = openCounts.get(b.id) ?? 0;
      if (ca !== cb) return ca - cb;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  return eligible[0] ?? null;
}
