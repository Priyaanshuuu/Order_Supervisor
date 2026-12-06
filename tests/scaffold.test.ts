import { describe, it, expect } from "vitest";

describe("scaffold smoke test", () => {
  it("runs vitest in a TS environment", () => {
    expect(1 + 1).toBe(2);
  });
});