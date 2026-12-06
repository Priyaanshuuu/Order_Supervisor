/**
 * Injectable clock (doc 06 §42): the core never calls Date.now().
 * `SimClock` drives the replay; `SystemClock` is for local dev.
 * All times are stored/compared as UTC epoch milliseconds.
 */
export interface Clock {
  /** Current time as epoch milliseconds. */
  nowMs(): number;
  /** Current time as an ISO 8601 string. */
  nowIso(): string;
}

export class SystemClock implements Clock {
  nowMs(): number {
    return Date.now();
  }
  nowIso(): string {
    return new Date(this.nowMs()).toISOString();
  }
}

export class SimClock implements Clock {
  private currentMs: number;

  constructor(startIso: string) {
    this.currentMs = Date.parse(startIso);
    if (Number.isNaN(this.currentMs)) {
      throw new Error(`SimClock: invalid start time "${startIso}"`);
    }
  }

  nowMs(): number {
    return this.currentMs;
  }

  nowIso(): string {
    return new Date(this.currentMs).toISOString();
  }

  /** Advance to an absolute simulated time (never goes backwards). */
  advanceTo(iso: string): void {
    const target = Date.parse(iso);
    if (Number.isNaN(target)) {
      throw new Error(`SimClock.advanceTo: invalid time "${iso}"`);
    }
    if (target < this.currentMs) {
      throw new Error(`SimClock.advanceTo: cannot go backwards (${iso})`);
    }
    this.currentMs = target;
  }

  /** Advance by a number of minutes. */
  advanceByMinutes(minutes: number): void {
    this.currentMs += minutes * 60_000;
  }
}
