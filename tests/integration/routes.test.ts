import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

/**
 * Route-level contract tests (doc 09 §4): the thin Next.js adapter maps domain
 * results to the documented status codes. We point the process at a temp DB and
 * import the route modules directly (no server boot).
 */

const dir = mkdtempSync(join(tmpdir(), "supervisor-routes-"));
const file = join(dir, `${randomUUID()}.db`);
const url = `file:${file}`;

process.env["DATABASE_URL"] = url;
process.env["WEBHOOK_SECRET"] = "dev-secret";
process.env["ROLE_TOKENS"] = JSON.stringify({
  act_asha: "tok_asha",
  act_ravi: "tok_ravi",
  act_meera: "tok_meera",
  act_dev: "tok_dev",
});
process.env["MERCHANT_ID"] = "m_demo";
process.env["FOLLOW_UP_MINUTES"] = "60";
process.env["ESCALATE_AFTER_MISSES"] = "2";

// Imported AFTER env is set, so the module-scoped Prisma client uses the temp DB.
let courier: typeof import("../../app/api/webhooks/courier/route");
let casesList: typeof import("../../app/api/cases/route");
let approvalsList: typeof import("../../app/api/approvals/route");
let signHeader: typeof import("@infra/auth").signHeader;
let db: typeof import("../../app/api/_lib/server").db;

beforeAll(async () => {
  execSync("npx prisma migrate deploy", { cwd: process.cwd(), env: { ...process.env }, stdio: "pipe" });
  courier = await import("../../app/api/webhooks/courier/route");
  casesList = await import("../../app/api/cases/route");
  approvalsList = await import("../../app/api/approvals/route");
  signHeader = (await import("@infra/auth")).signHeader;
  db = (await import("../../app/api/_lib/server")).db;

  await db().merchant.create({
    data: { id: "m_demo", name: "Demo", timezone: "Asia/Kolkata", configJson: "{}" },
  });
  for (const a of [
    { id: "act_asha", name: "Asha", role: "SUPPORT" },
    { id: "act_ravi", name: "Ravi", role: "SUPPORT" },
    { id: "act_meera", name: "Meera", role: "LEAD" },
    { id: "act_dev", name: "Dev", role: "APPROVER" },
  ]) {
    await db().actor.create({ data: { merchantId: "m_demo", onDuty: true, ...a } });
  }
});

afterAll(async () => {
  await db().$disconnect();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const delayRaw = JSON.stringify({ event_id: "E-51", tracking_id: "TR-77", status: "delayed", revised_eta: null });

function req(body: string, headers: Record<string, string> = {}): Request {
  return new Request("http://localhost/api/webhooks/courier", {
    method: "POST",
    body,
    headers: { "content-type": "application/json", ...headers },
  });
}

describe("POST /api/webhooks/courier", () => {
  it("accepts a signed event (200) and reports a duplicate replay (200)", async () => {
    const sig = signHeader("dev-secret", 1, delayRaw);
    const first = await courier.POST(req(delayRaw, { "x-signature": sig }));
    expect(first.status).toBe(200);
    const body = await first.json();
    // No order yet → quarantined (still 200).
    expect(["QUARANTINED", "ACCEPTED_APPLIED"]).toContain(body.outcome);

    const second = await courier.POST(req(delayRaw, { "x-signature": sig }));
    expect(second.status).toBe(200);
    expect((await second.json()).outcome).toBe("DUPLICATE_IDENTICAL");
  });

  it("rejects a bad signature with 401 and no side effects", async () => {
    const before = await db().event.count();
    const res = await courier.POST(req(delayRaw, { "x-signature": "t=1,v1=bad" }));
    expect(res.status).toBe(401);
    expect((await res.json()).outcome).toBe("REJECTED_SIGNATURE");
    expect(await db().event.count()).toBe(before);
  });

  it("rejects a malformed payload with 422", async () => {
    const bad = JSON.stringify({ event_id: "X" }); // missing fields
    const res = await courier.POST(req(bad, { "x-signature": signHeader("dev-secret", 1, bad) }));
    expect(res.status).toBe(422);
  });
});

describe("GET /api/cases and /api/approvals", () => {
  it("requires a token (401 without one)", async () => {
    const cases = await casesList.GET(new Request("http://localhost/api/cases?status=open"));
    expect(cases.status).toBe(401);
  });

  it("returns a case list with a valid token (200)", async () => {
    const res = await casesList.GET(
      new Request("http://localhost/api/cases?status=open", { headers: { authorization: "Bearer tok_asha" } }),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body.cases)).toBe(true);
  });

  it("forbids SUPPORT from the approver queue (403)", async () => {
    const res = await approvalsList.GET(
      new Request("http://localhost/api/approvals", { headers: { authorization: "Bearer tok_asha" } }),
    );
    expect(res.status).toBe(403);
  });

  it("allows APPROVER to read the queue (200)", async () => {
    const res = await approvalsList.GET(
      new Request("http://localhost/api/approvals", { headers: { authorization: "Bearer tok_dev" } }),
    );
    expect(res.status).toBe(200);
    expect(Array.isArray((await res.json()).approvals)).toBe(true);
  });
});
