import { describe, it, expect } from "vitest";
import {
  decideOnEvent,
  decideOnTick,
  type PolicyEventContext,
  type PolicyTickContext,
  type PolicyOrder,
  type PolicyCase,
} from "@core/policy";
import { pickOwner, openCaseCounts, type RosterActor } from "@core/assignment";
import type { Command } from "@core/types";

const NOW = "2026-01-12T09:20:00.000Z";

function delayedOrder(over: Partial<PolicyOrder> = {}): PolicyOrder {
  return {
    id: "ord_SP-1042",
    externalOrderId: "SP-1042",
    lifecycle: "SHIPPED",
    exception: "DELAYED",
    etaState: "UNKNOWN",
    eta: null,
    paymentStatus: "CONFIRMED",
    version: 2,
    closedAt: null,
    ...over,
  };
}

const ROSTER: RosterActor[] = [
  { id: "act_asha", name: "Asha", role: "SUPPORT", onDuty: true },
  { id: "act_ravi", name: "Ravi", role: "SUPPORT", onDuty: true },
  { id: "act_meera", name: "Meera", role: "LEAD", onDuty: true },
  { id: "act_dev", name: "Dev", role: "APPROVER", onDuty: true },
];

const CONFIG = { followUpMinutes: 60, escalateAfterMisses: 2 };

function eventCtx(over: Partial<PolicyEventContext> = {}): PolicyEventContext {
  return {
    order: delayedOrder(),
    activeCase: null,
    messages: [],
    jobs: [],
    actors: ROSTER,
    allCases: [],
    now: NOW,
    eventId: "ev_2",
    config: CONFIG,
    ...over,
  };
}

const kinds = (cmds: Command[]) => cmds.map((c) => c.kind);

describe("assignment", () => {
  it("picks the on-duty SUPPORT actor with the fewest open cases", () => {
    const counts = openCaseCounts([
      { ownerId: "act_ravi", ownership: "ASSIGNED", status: "OPEN", episode: 1 },
    ]);
    const owner = pickOwner(ROSTER, counts);
    expect(owner?.id).toBe("act_asha");
  });

  it("ignores non-SUPPORT and off-duty actors", () => {
    const roster: RosterActor[] = [
      { id: "act_lead", name: "Meera", role: "LEAD", onDuty: true },
      { id: "act_off", name: "Off", role: "SUPPORT", onDuty: false },
    ];
    expect(pickOwner(roster, new Map())).toBeNull();
  });

  it("breaks ties deterministically by actor id", () => {
    const owner = pickOwner(ROSTER, new Map()); // Asha vs Ravi, both 0
    expect(owner?.id).toBe("act_asha");
  });
});

describe("policy — open path (09:20)", () => {
  it("opens a case, assigns the least-loaded owner, schedules follow-up and agent run", () => {
    const cmds = decideOnEvent(eventCtx());
    expect(kinds(cmds)).toContain("OpenCase");
    expect(kinds(cmds)).toContain("AssignOwner");
    expect(kinds(cmds)).toContain("ScheduleJob");
    expect(kinds(cmds)).toContain("RequestAgentRun");

    const open = cmds.find((c) => c.kind === "OpenCase");
    expect(open && open.kind === "OpenCase" && open.activeKey).toBe("SP-1042");

    const sched = cmds.find((c) => c.kind === "ScheduleJob");
    expect(sched && sched.kind === "ScheduleJob" && sched.runAt).toBe(
      new Date(Date.parse(NOW) + 60 * 60_000).toISOString(),
    );
  });

  it("opens nothing when payment is not confirmed", () => {
    const cmds = decideOnEvent(eventCtx({ order: delayedOrder({ paymentStatus: "PENDING" }) }));
    expect(cmds).toHaveLength(0);
  });

  it("opens nothing when an active case already exists", () => {
    const activeCase: PolicyCase = {
      id: "C-0001",
      status: "OPEN",
      ownership: "ASSIGNED",
      ownerId: "act_asha",
      ackedAt: null,
      missedAcks: 0,
      escalationLevel: 0,
      nextDueAt: NOW,
      version: 1,
      orderId: "ord_SP-1042",
    };
    const cmds = decideOnEvent(eventCtx({ activeCase }));
    expect(cmds).toHaveLength(0); // 09:21-style: nothing new
  });

  it("opens nothing for a NOOP / non-exception order", () => {
    const cmds = decideOnEvent(eventCtx({ order: delayedOrder({ exception: "NONE" }) }));
    expect(cmds).toHaveLength(0);
  });
});

describe("policy — close path (11:00)", () => {
  const activeCase: PolicyCase = {
    id: "C-0001",
    status: "OPEN",
    ownership: "ASSIGNED",
    ownerId: "act_asha",
    ackedAt: null,
    missedAcks: 1,
    escalationLevel: 0,
    nextDueAt: NOW,
    version: 2,
    orderId: "ord_SP-1042",
  };

  it("closes the case, cancels jobs and invalidates a pending draft", () => {
    const cmds = decideOnEvent(
      eventCtx({
        order: delayedOrder({ lifecycle: "DELIVERED", exception: "NONE", version: 3, closedAt: NOW }),
        activeCase,
        messages: [{ id: "m1", caseId: "C-0001", status: "PENDING_APPROVAL", ageMinutes: 100 }],
        jobs: [{ id: "J-2", caseId: "C-0001", kind: "FOLLOW_UP", status: "PENDING", runAt: NOW }],
      }),
    );
    expect(kinds(cmds)).toContain("CloseCase");
    expect(kinds(cmds)).toContain("CancelJobs");
    expect(kinds(cmds)).toContain("InvalidateDrafts");

    const inv = cmds.find((c) => c.kind === "InvalidateDrafts");
    expect(inv && inv.kind === "InvalidateDrafts" && inv.reason).toBe("ORDER_DELIVERED");
  });

  it("does not request a closing draft when no customer message was ever sent", () => {
    const cmds = decideOnEvent(
      eventCtx({
        order: delayedOrder({ lifecycle: "DELIVERED", exception: "NONE", version: 3, closedAt: NOW }),
        activeCase,
        messages: [{ id: "m1", caseId: "C-0001", status: "INVALIDATED", ageMinutes: 100 }],
      }),
    );
    expect(kinds(cmds)).not.toContain("RequestAgentRun"); // "close only loops we opened"
    expect(kinds(cmds)).toContain("CloseCase");
  });

  it("cancels an order's case with CANCELLED_ORDER", () => {
    const cmds = decideOnEvent(
      eventCtx({
        order: delayedOrder({ lifecycle: "CANCELLED", closedAt: NOW }),
        activeCase,
      }),
    );
    const close = cmds.find((c) => c.kind === "CloseCase");
    expect(close && close.kind === "CloseCase" && close.reason).toBe("CANCELLED_ORDER");
  });
});

describe("policy — tick path (10:20)", () => {
  function tickCtx(over: Partial<PolicyTickContext> = {}): PolicyTickContext {
    const kase: PolicyCase = {
      id: "C-0001",
      status: "OPEN",
      ownership: "ASSIGNED",
      ownerId: "act_asha",
      ackedAt: null,
      missedAcks: 0,
      escalationLevel: 0,
      nextDueAt: NOW,
      version: 1,
      orderId: "ord_SP-1042",
    };
    return {
      job: { id: "J-1", caseId: "C-0001", kind: "FOLLOW_UP", status: "RUNNING", runAt: NOW },
      order: delayedOrder(),
      case: kase,
      messages: [{ id: "m1", caseId: "C-0001", status: "PENDING_APPROVAL", ageMinutes: 60 }],
      jobs: [],
      actors: ROSTER,
      now: NOW,
      config: CONFIG,
      ...over,
    };
  }

  it("reminds the owner, nudges the approver and schedules the next follow-up", () => {
    const cmds = decideOnTick(tickCtx());
    const notifies = cmds.filter((c) => c.kind === "Notify");
    expect(notifies).toHaveLength(2); // owner reminder + approver nudge
    expect(kinds(cmds)).toContain("AddNote");

    const sched = cmds.find((c) => c.kind === "ScheduleJob");
    expect(sched && sched.kind === "ScheduleJob" && sched.runAt).toBe(
      new Date(Date.parse(NOW) + 60 * 60_000).toISOString(),
    );
  });

  it("does nothing when the case is already closed", () => {
    const cmds = decideOnTick(
      tickCtx({ case: { ...tickCtx().case, status: "CLOSED" } }),
    );
    expect(cmds).toHaveLength(0);
  });

  it("escalates to the lead after the configured number of misses", () => {
    const cmds = decideOnTick(
      tickCtx({ case: { ...tickCtx().case, missedAcks: 2 } }), // 3rd miss > threshold 2
    );
    const esc = cmds.find((c) => c.kind === "AddNote" && c.noteKind === "SYSTEM");
    expect(esc).toBeDefined();
  });
});
