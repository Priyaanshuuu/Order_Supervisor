import { randomUUID } from "node:crypto";

/**
 * Id generation. Replay and tests use a deterministic counter (doc 09 §8:
 * "counter-based ids in replay mode"); the running service can use random ids.
 */
export interface IdGen {
  next(kind: string, pad?: number): string;
}

/** Deterministic, per-kind sequential ids: ev_1, C-0001, m1, … */
export class SeqIds implements IdGen {
  private counters = new Map<string, number>();

  next(kind: string, pad = 0): string {
    const n = (this.counters.get(kind) ?? 0) + 1;
    this.counters.set(kind, n);
    const num = pad > 0 ? String(n).padStart(pad, "0") : String(n);
    return `${kind}${num}`;
  }
}

/** Random ids for production use (not deterministic). */
export class RandomIds implements IdGen {
  next(kind: string): string {
    return `${kind}${randomUUID()}`;
  }
}
