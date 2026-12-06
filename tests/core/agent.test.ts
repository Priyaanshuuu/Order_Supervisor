import { describe, it, expect } from "vitest";
import { buildFactsPacket, factsHash, contentHash } from "@core/facts";
import { runGates, type SupervisorDecision } from "@core/gates";
import { templateDecision, templateCustomerUpdate, reminderDigest } from "@core/templates";
import { buildReportData, renderMarkdown } from "@core/report";

// Shared fact input (const object literal → spreadable into buildFactsPacket).
const BASE_PACKET_INPUT = {
  caseId: "C-0001",
  order: { externalOrderId: "SP-1042", paymentStatus: "CONFIRMED", lifecycle: "SHIPPED", exception: "DELAYED" },
  eta: { state: "UNKNOWN" as const, value: null as string | null },
  lastCourierAt: "2026-01-12T09:20:00.000Z" as string | null,
  nowMs: Date.parse("2026-01-12T09:20:00.000Z"),
  timeline: [
    { ref: "ev_1", at: "09:00", source: "order_feed", text: "Order created, tracking TR-77, payment confirmed" },
    { ref: "ev_2", at: "09:20", source: "courier", text: "Courier reported status 'delayed' (revised_eta=null)" },
  ],
  ownership: { ownerFirst: "Asha", acknowledged: false, approver: "Dev" },
};

const BASE_PACKET = buildFactsPacket(BASE_PACKET_INPUT);

function goodDecision(over: Partial<SupervisorDecision> = {}): SupervisorDecision {
  return {
    schema: "supervisor_decision.v1",
    assessment: {
      summary: "Courier reports SP-1042 as delayed and has not given a new delivery date.",
      severity: "MEDIUM",
      why: "A delayed status with unknown ETA means no date can be given.",
      evidence: ["ev_2"],
    },
    abstain: { value: false, reason: null },
    recommended_action: "DRAFT_CUSTOMER_UPDATE",
    next_step_for_owner: "Check tracking and acknowledge.",
    unknowns: ["revised delivery date"],
    customer_message: {
      text: "Hi there, a quick update on your order SP-1042: it is running late, and the courier hasn't given us a new delivery date yet. We're keeping a close eye on it, and Asha from our team will message you as soon as we hear more. Thanks for your patience.",
      language: "en",
      claims: [{ type: "order_id", value: "SP-1042" }],
    },
    ...over,
  };
}

describe("facts packet", () => {
  it("marks ETA unknown as must-not-state-date and lists unknowns", () => {
    expect(BASE_PACKET.eta.state).toBe("UNKNOWN");
    expect(BASE_PACKET.constraints.must_not_state_delivery_date).toBe(true);
    expect(BASE_PACKET.unknown).toContain("revised delivery date");
  });

  it("computes freshness from age", () => {
    const fresh = buildFactsPacket({
      ...BASE_PACKET_INPUT,
      nowMs: Date.parse("2026-01-12T09:25:00.000Z"),
    });
    const stale = buildFactsPacket({
      ...BASE_PACKET_INPUT,
      nowMs: Date.parse("2026-01-12T12:20:00.000Z"),
    });
    expect(fresh.freshness.level).toBe("FRESH");
    expect(stale.freshness.level).toBe("STALE");
  });

  it("factsHash ignores timestamps (only fact-relevant fields)", () => {
    const a = factsHash(BASE_PACKET);
    const later = buildFactsPacket({ ...BASE_PACKET_INPUT, nowMs: Date.parse("2026-01-12T11:00:00.000Z") });
    expect(factsHash(later)).toBe(a); // time change ≠ fact change

    const withEta = buildFactsPacket({
      ...BASE_PACKET_INPUT,
      eta: { state: "KNOWN", value: "2026-01-13T00:00:00.000Z" },
    });
    expect(factsHash(withEta)).not.toBe(a); // a real fact change ⇒ new hash
  });

  it("contentHash is stable for identical text", () => {
    expect(contentHash("hello")).toBe(contentHash("hello"));
    expect(contentHash("hello")).not.toBe(contentHash("hello "));
  });
});

describe("gates", () => {
  it("G1–G3, G4, G5, G7 pass for a well-formed grounded draft", () => {
    const r = runGates(goodDecision(), BASE_PACKET);
    expect(r.pass).toBe(true);
    expect(r.outcome).toBe("PASS");
  });

  it("G4 blocks a date/promise when ETA is unknown (T-10)", () => {
    const bad = goodDecision();
    bad.customer_message!.text = "Your order will arrive by tomorrow.";
    const r = runGates(bad, BASE_PACKET);
    expect(r.pass).toBe(false);
    expect(r.outcome).toBe("REPAIR");
    expect(r.gates.find((g) => g.gate === 4)?.outcome).toBe("REPAIR");
  });

  it("G5 blocks banned content and internal tracking ids", () => {
    const refund = goodDecision();
    refund.customer_message!.text = "We will refund you for the delay.";
    expect(runGates(refund, BASE_PACKET).outcome).toBe("REPAIR");

    const tracking = goodDecision();
    tracking.customer_message!.text = "Tracking TR-77 shows the parcel is delayed.";
    expect(runGates(tracking, BASE_PACKET).outcome).toBe("REPAIR");
  });

  it("G6 rejects PII (no repair)", () => {
    const pii = goodDecision();
    pii.customer_message!.text = "Call me on 9876543210 about order SP-1042.";
    expect(runGates(pii, BASE_PACKET).outcome).toBe("REJECT");
  });

  it("G2 rejects a disallowed recommended_action", () => {
    const bad = goodDecision({ recommended_action: "SEND_IMMEDIATELY" });
    const r = runGates(bad, BASE_PACKET);
    expect(r.gates.find((g) => g.gate === 2)?.outcome).toBe("REPAIR");
  });

  it("G3 rejects unknown evidence refs", () => {
    const bad = goodDecision();
    bad.assessment.evidence = ["ev_999"];
    expect(runGates(bad, BASE_PACKET).gates.find((g) => g.gate === 3)?.outcome).toBe("REPAIR");
  });

  it("G9 forces abstain when conflicts are present", () => {
    const conflicted = buildFactsPacket({
      ...BASE_PACKET_INPUT,
      conflicts: ["OMS says delivered 08:50; courier says delayed 09:20"],
    });
    const r = runGates(goodDecision(), conflicted);
    expect(r.outcome).toBe("FORCED");
    expect(r.pass).toBe(false);
  });

  it("abstain decisions must carry no customer message", () => {
    const abstain = goodDecision({ abstain: { value: true, reason: "conflict" } });
    expect(runGates(abstain, BASE_PACKET).pass).toBe(false);
  });
});

describe("templates (fallback)", () => {
  it("template draft contains no date when ETA is unknown", () => {
    const t = templateCustomerUpdate(BASE_PACKET);
    expect(t).toMatch(/hasn't given us a new delivery date|no.*delivery date/i);
    expect(runGates({ ...goodDecision(), customer_message: { text: t, language: "en", claims: [] } }, BASE_PACKET).pass).toBe(true);
  });

  it("templateDecision abstains when conflicts exist", () => {
    const conflicted = buildFactsPacket({
      ...BASE_PACKET_INPUT,
      conflicts: ["source disagreement"],
    });
    const d = templateDecision(conflicted);
    expect(d.abstain.value).toBe(true);
    expect(d.customer_message).toBeNull();
  });

  it("reminder digest is deterministic and names the silence window", () => {
    const digest = reminderDigest({
      caseId: "C-0001",
      externalOrderId: "SP-1042",
      at: "10:20",
      silenceMinutes: 60,
      lastEvent: "E-51 delayed at 09:20",
      etaState: "UNKNOWN",
      pendingDraftAgeMinutes: 60,
      missedAcks: 1,
      nextCheckAt: "11:20",
    });
    expect(digest).toContain("No courier update for 60 min");
    expect(digest).toContain("Next automatic check: 11:20");
    expect(digest).toBe(
      reminderDigest({
        caseId: "C-0001",
        externalOrderId: "SP-1042",
        at: "10:20",
        silenceMinutes: 60,
        lastEvent: "E-51 delayed at 09:20",
        etaState: "UNKNOWN",
        pendingDraftAgeMinutes: 60,
        missedAcks: 1,
        nextCheckAt: "11:20",
      }),
    );
  });
});

describe("report", () => {
  const narrative = { summary: "Delayed with no new date.", why: "Unknown ETA.", next_step: "Acknowledge." };

  it("builds ReportData with the required fields (incl. handoffs)", () => {
    const data = buildReportData({
      packet: BASE_PACKET,
      narrative,
      owner: "Asha",
      handoffs: 0,
      actionsTaken: ["case opened", "owner assigned"],
      pendingActions: ["approval of m1"],
      nextFollowUpAt: "10:20",
      draftAwaitingApproval: true,
      generatedAt: "09:20",
      trigger: "courier event E-51",
    });
    expect(data.handoffs).toBe(0);
    expect(data.draft_awaiting_approval).toBe(true);
    expect(data.owner).toBe("Asha");
    expect(data.unknown).toContain("revised delivery date");
    expect(data.sources).toEqual(["order_feed", "courier"]);
  });

  it("renders markdown containing status, owner and unknowns", () => {
    const data = buildReportData({
      packet: BASE_PACKET,
      narrative,
      owner: "Asha",
      handoffs: 0,
      actionsTaken: ["case opened"],
      pendingActions: [],
      nextFollowUpAt: "10:20",
      draftAwaitingApproval: true,
      generatedAt: "09:20",
      trigger: "courier event E-51",
    });
    const md = renderMarkdown(data, { generatedAt: "09:20", trigger: "courier event E-51", version: 1 });
    expect(md).toContain("ORDER EXCEPTION REPORT · SP-1042");
    expect(md).toContain("HANDOFFS");
    expect(md).toContain("HANDOFFS        0");
    expect(md).toContain("UNKNOWN");
    expect(md).toContain("DRAFT       awaiting approval");
  });
});