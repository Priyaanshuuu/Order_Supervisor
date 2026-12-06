import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createTestDb, seedRoster, type TestDb } from "../helpers/testdb";
import { enqueueOutbox, claimNextOutbox, markSent, markFailed } from "@infra/outbox";

let db: TestDb;

beforeAll(async () => {
  db = await createTestDb();
  await seedRoster(db.client);
});

afterAll(async () => {
  await db.close();
});

const NOW = new Date("2026-01-12T09:20:00.000Z");

describe("outbox", () => {
  it("enqueues once; a duplicate idempotency key is a no-op", async () => {
    const first = await enqueueOutbox(db.client, {
      id: "o1",
      merchantId: "m_demo",
      kind: "SEND_CUSTOMER_MESSAGE",
      idempotencyKey: "msg:m1:v1:send",
      payload: { text: "hi" },
    });
    const second = await enqueueOutbox(db.client, {
      id: "o2",
      merchantId: "m_demo",
      kind: "SEND_CUSTOMER_MESSAGE",
      idempotencyKey: "msg:m1:v1:send",
      payload: { text: "hi again" },
    });
    expect(first).toBe(true);
    expect(second).toBe(false);
    const count = await db.client.outbox.count({ where: { idempotencyKey: "msg:m1:v1:send" } });
    expect(count).toBe(1);
  });

  it("claims a pending row once (PENDING→SENDING)", async () => {
    const claimed = await claimNextOutbox(db.client, NOW);
    expect(claimed?.idempotencyKey).toBe("msg:m1:v1:send");
    expect(claimed?.attempts).toBe(1);
  });

  it("marks sent with a provider reference", async () => {
    await markSent(db.client, "o1", "wamid.mock.1");
    const row = await db.client.outbox.findUnique({ where: { id: "o1" } });
    expect(row?.status).toBe("SENT");
    expect(row?.providerRef).toBe("wamid.mock.1");
  });

  it("retries with backoff: PENDING again when a next attempt is set", async () => {
    await enqueueOutbox(db.client, {
      id: "o3",
      merchantId: "m_demo",
      kind: "NOTIFY_STAFF",
      idempotencyKey: "notify:o3",
      payload: {},
    });
    const claimed = await claimNextOutbox(db.client, NOW);
    expect(claimed?.id).toBe("o3");
    await markFailed(db.client, "o3", "timeout", new Date(NOW.getTime() + 5_000));
    const row = await db.client.outbox.findUnique({ where: { id: "o3" } });
    expect(row?.status).toBe("PENDING");
    expect(row?.attempts).toBe(1);
  });

  it("dead-letters after attempts are exhausted (no next attempt)", async () => {
    await enqueueOutbox(db.client, {
      id: "o4",
      merchantId: "m_demo",
      kind: "NOTIFY_STAFF",
      idempotencyKey: "notify:o4",
      payload: {},
    });
    await claimNextOutbox(db.client, NOW);
    await markFailed(db.client, "o4", "permanent", null);
    const row = await db.client.outbox.findUnique({ where: { id: "o4" } });
    expect(row?.status).toBe("FAILED");
  });
});
