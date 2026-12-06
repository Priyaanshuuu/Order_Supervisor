import { describe, it, expect } from "vitest";
import { SimClock } from "@infra/clock";

describe("SimClock", () => {
  const START = "2026-01-12T09:00:00+05:30";

  it("starts at the given instant", () => {
    const c = new SimClock(START);
    expect(c.nowIso()).toBe(new Date(Date.parse(START)).toISOString());
  });

  it("advances to an absolute simulated time", () => {
    const c = new SimClock(START);
    c.advanceTo("2026-01-12T10:20:00+05:30");
    expect(c.nowIso()).toBe(new Date(Date.parse("2026-01-12T10:20:00+05:30")).toISOString());
  });

  it("advances by minutes", () => {
    const c = new SimClock(START);
    c.advanceByMinutes(80);
    expect(c.nowIso()).toBe(new Date(Date.parse(START) + 80 * 60_000).toISOString());
  });

  it("refuses to go backwards", () => {
    const c = new SimClock(START);
    expect(() => c.advanceTo("2026-01-12T08:00:00+05:30")).toThrow(/backwards/);
  });

  it("rejects an invalid start", () => {
    expect(() => new SimClock("not-a-date")).toThrow(/invalid start/);
  });
});
