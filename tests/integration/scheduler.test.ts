import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createTestDb, seedRoster, type TestDb } from "../helpers/testdb";
import {
  enqueueJob,
  claimNextDue,
  completeJob,
  cancelJobsForCase,
  requeueExpiredJobs,
} from "@infra/scheduler";
import { writeAudit, readAudit } from "@infra/audit";

let db: TestDb;

beforeAll(async () => {
  db = await createTestDb();
  await seedRoster(db.client);
  // minimal order + case to satisfy FKs
  await db.client.order.create({
    data: {
      id: "ord_1",
      merchantId: "m_demo",
      externalOrderId: "SP-1042",
      trackingId: "TR-77",
      paymentStatus: "CONFIRMED",
      lifecycle: "SHIPPED",
      exception: "DELAYED",
      etaState: "UNKNOWN",
      provenanceJson: "{}",
    },
  });
  await db.client.supportCase.create({
    data: {
      id: "C-0001",
      merchantId: "m_demo",
      orderId: "ord_1",
      episode: 1,
      activeKey: "SP-1042",
      status: "OPEN",
      ownership: "ASSIGNED",
      ownerId: "act_asha",
    },
  });
});

afterAll(async () => {
  await db.close();
});

const T0 = new Date("2026-01-12T10:20:00.000Z");

describe("scheduler", () => {
  it("claims a due job (PENDING→RUNNING) exactly once", async () => {
    await enqueueJob(db.client, {
      id: "J-1",
      merchantId: "m_demo",
      caseId: "C-0001",
      kind: "FOLLOW_UP",
      runAt: T0.toISOString(),
      dedupeKey: "followup:C-0001:1",
    });

    const claimed = await claimNextDue(db.client, T0);
    expect(claimed?.id).toBe("J-1");
    expect(claimed?.attempt).toBe(1);

    const again = await claimNextDue(db.client, T0);
    expect(again).toBeNull(); // nothing else due
  });

  it("does not claim a job scheduled in the future", async () => {
    await enqueueJob(db.client, {
      id: "J-future",
      merchantId: "m_demo",
      caseId: "C-0001",
      kind: "FOLLOW_UP",
      runAt: new Date(T0.getTime() + 60 * 60_000).toISOString(),
      dedupeKey: "followup:C-0001:future",
    });
    const claimed = await claimNextDue(db.client, T0);
    expect(claimed).toBeNull();
  });

  it("completes only with the matching attempt (fencing)", async () => {
    const stale = await completeJob(db.client, "J-1", 999, "DONE");
    expect(stale).toBe(false); // wrong attempt ⇒ 0 rows
    const ok = await completeJob(db.client, "J-1", 1, "DONE");
    expect(ok).toBe(true);
  });

  it("cancels pending jobs for a case", async () => {
    const n = await cancelJobsForCase(db.client, "C-0001", "DELIVERED_BY_COURIER");
    expect(n).toBeGreaterThanOrEqual(1);
    const j = await db.client.scheduledJob.findUnique({ where: { id: "J-future" } });
    expect(j?.status).toBe("CANCELLED");
  });

  it("re-queues a job whose lease expired", async () => {
    await enqueueJob(db.client, {
      id: "J-lease",
      merchantId: "m_demo",
      caseId: "C-0001",
      kind: "FOLLOW_UP",
      runAt: T0.toISOString(),
      dedupeKey: "followup:C-0001:lease",
    });
    // Claim with a lease that expires immediately in the past.
    const claimed = await claimNextDue(db.client, T0, { leaseUntil: new Date(T0.getTime() - 1) });
    expect(claimed?.id).toBe("J-lease");

    const requeued = await requeueExpiredJobs(db.client, T0);
    expect(requeued).toBe(1);
    const j = await db.client.scheduledJob.findUnique({ where: { id: "J-lease" } });
    expect(j?.status).toBe("PENDING");
  });
});

describe("audit", () => {
  it("appends and reads back in seq order", async () => {
    await writeAudit(db.client, {
      at: T0.toISOString(),
      merchantId: "m_demo",
      kind: "DECISION",
      actorType: "SYSTEM",
      actorId: "policy:v1",
      subjectOrder: "SP-1042",
      subjectCase: "C-0001",
      summary: "Open case: courier delay, ETA unknown",
      details: { rule: "R-OPEN-01" },
      causedByEventId: "ev_2",
      correlationId: "corr_ev_2",
    });
    const rows = await readAudit(db.client, { merchantId: "m_demo", caseId: "C-0001" });
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe("DECISION");
    expect(JSON.parse(rows[0].detailsJson).rule).toBe("R-OPEN-01");
  });
});
