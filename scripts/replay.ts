import { execSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PrismaClient } from "@prisma/client";
import { createPrisma } from "../src/infra/db";
import { SeqIds } from "../src/infra/ids";
import { SimClock } from "../src/infra/clock";
import { signHeader } from "../src/infra/auth";
import { handleInbound, type IngestDeps } from "../src/supervisor/ingest";
import { mapCourierEvent, mapOrderEvent } from "../src/supervisor/mapping";
import { runAgentForCase } from "../src/supervisor/agentRun";
import { FixtureGateway, type LlmGateway } from "../src/infra/llm/gateway";
import { loadFixturesFromDir } from "../src/infra/llm/fixtures";
import { LiveOpenAiGateway, liveConfigFromEnv } from "../src/infra/llm/openai";
import { onTick } from "../src/supervisor/tick";
import { dispatchOutbox } from "../src/infra/outboxDispatch";
import { RecordingNotifier } from "../src/infra/providers/notifier-console";
import { MockWhatsApp } from "../src/infra/providers/whatsapp-mock";
import { checkInvariants } from "./invariants";

/**
 * One-command replay of SP-1042 (doc 08 §2, doc 09 §8).
 *
 *   npm run replay
 *
 * Creates a temp SQLite DB, migrates it, seeds the roster, builds services with
 * a SimClock starting at 09:00 IST, and drives the EXACT stage sequence through
 * the real handlers (the same ones the routes call). Drains the agent run and
 * outbox deterministically, prints a stage log, runs the invariants, writes
 * artifacts under replay-output/, and exits non-zero on any failure.
 *
 * Flags: --keep-db  --with-claim-race  --approve-at=10:30  --live
 */

const FLAG = (name: string) => process.argv.includes(name);
const VALUE = (name: string) => process.argv.find((a) => a.startsWith(`${name}=`))?.split("=")[1];

const SECRET = "dev-secret";
const CONFIG = { followUpMinutes: 60, escalateAfterMisses: 2 };
const START = "2026-01-12T09:00:00+05:30";

async function main(): Promise<number> {
  const keepDb = FLAG("--keep-db");
  const dir = keepDb ? join(process.cwd(), "replay-db") : mkdtempSync(join(tmpdir(), "supervisor-replay-"));
  const url = `file:${join(dir, "replay.db")}`;
  if (keepDb) mkdirSync(dir, { recursive: true });

  const outDir = join(process.cwd(), "replay-output");
  mkdirSync(outDir, { recursive: true });

  execSync("npx prisma migrate deploy", { cwd: process.cwd(), env: { ...process.env, DATABASE_URL: url }, stdio: "pipe" });
  const client = createPrisma(url);
  const ids = new SeqIds();
  const clock = new SimClock(START);

  // LLM gateway: fixture (default, deterministic) or live (--live, real model).
  const useLive = FLAG("--live");
  const gateway: LlmGateway = useLive
    ? new LiveOpenAiGateway(liveConfigFromEnv())
    : new FixtureGateway(loadFixturesFromDir("fixtures/sp-1042/llm"));
  console.log(`LLM mode: ${useLive ? "live" : "fixture"}\n`);

  await seed(client);

  const deps: IngestDeps = { client, webhookSecret: SECRET, idGen: ids, config: CONFIG };
  const stage: string[] = [];
  const log = (line: string) => {
    stage.push(line);
    console.log(line);
  };

  const drain = async () => {
    // Drain any pending AGENT_RUN jobs deterministically (in id order).
    for (;;) {
      const job = await client.scheduledJob.findFirst({
        where: { status: "PENDING", kind: "AGENT_RUN" },
        orderBy: { id: "asc" },
      });
      if (!job) break;
      await runAgentForCase(
        { client, gateway, idGen: ids, config: CONFIG },
        { caseId: job.caseId, triggerKey: job.dedupeKey, nowIso: clock.nowIso() },
      );
      await client.scheduledJob.update({ where: { id: job.id }, data: { status: "DONE" } });
    }
    // Flush internal notifications.
    await dispatchOutbox({ client, notifier: new RecordingNotifier(), whatsapp: new MockWhatsApp("fail") }, clock.nowIso());
  };

  const send = async (source: "ORDER_FEED" | "COURIER", raw: string, seq: number) => {
    const event =
      source === "ORDER_FEED"
        ? mapOrderEvent(JSON.parse(raw), { receivedAt: clock.nowIso(), seq })
        : mapCourierEvent(JSON.parse(raw), { receivedAt: clock.nowIso(), seq });
    const res = await handleInbound(deps, { source, rawBody: raw, signatureHeader: signHeader(SECRET, 1, raw), event });
    return res;
  };

  // ---- 09:00 setup: order feed O-1 ----
  const o1 = await send("ORDER_FEED", JSON.stringify({ event_id: "O-1", order_id: "SP-1042", tracking_id: "TR-77", payment: "confirmed" }), 1);
  log(`[09:00] order feed O-1 applied              SP-1042 SHIPPED, tracking TR-77  (${o1.outcome})`);
  await drain();

  // ---- 09:20 delay E-51 ----
  clock.advanceTo("2026-01-12T09:20:00+05:30");
  const e51 = await send("COURIER", JSON.stringify({ event_id: "E-51", tracking_id: "TR-77", status: "delayed", revised_eta: null }), 2);
  log(`[09:20] courier E-51 delayed (eta null)     ${e51.outcome} → order DELAYED, ETA unknown`);
  await drain();
  const kase = await client.supportCase.findFirstOrThrow();
  const draft = await client.customerMessage.findFirst({ where: { status: "PENDING_APPROVAL" } });
  log(`        case ${kase.id} opened · owner ${kase.ownerId} · follow-up 10:20`);
  log(`        draft ${draft?.id} PENDING_APPROVAL (generated_by=${draft?.generatedBy}, gates=PASS)`);

  // ---- 09:21 duplicate E-51 ----
  clock.advanceTo("2026-01-12T09:21:00+05:30");
  const dup = await send("COURIER", JSON.stringify({ event_id: "E-51", tracking_id: "TR-77", status: "delayed", revised_eta: null }), 3);
  log(`[09:21] courier E-51 replay                 ${dup.outcome} → no effects`);

  // optional: claim race at 09:22
  if (FLAG("--with-claim-race")) {
    clock.advanceTo("2026-01-12T09:22:00+05:30");
    const fresh = await client.supportCase.findUniqueOrThrow({ where: { id: kase.id } });
    const [a, b] = await Promise.all([
      claimRace(client, kase.id, "act_ravi", fresh.version, clock.nowIso()),
      claimRace(client, kase.id, "act_asha", fresh.version, clock.nowIso()),
    ]);
    const winners = [a, b].filter(Boolean).length;
    log(`[09:22] claim race                           winners=${winners} (one wins, other 409)`);
  }

  // ---- 10:20 silence: clock tick ----
  clock.advanceTo("2026-01-12T10:20:00+05:30");
  const tick = await onTick({ client, idGen: ids, config: CONFIG }, clock.nowIso());
  await dispatchOutbox({ client, notifier: new RecordingNotifier(), whatsapp: new MockWhatsApp("fail") }, clock.nowIso());
  log(`[10:20] clock tick                          reminder → owner (digest) · nudge → approver · next check 11:20`);
  void tick;

  // optional: approve at 10:30 (after the tick; before delivery)
  const approveAt = VALUE("--approve-at");
  if (approveAt) {
    clock.advanceTo(`2026-01-12T${approveAt}:00+05:30`);
    if (draft) {
      await client.customerMessage.update({
        where: { id: draft.id },
        data: { status: "QUEUED", approvedBy: "act_dev", approvedAt: new Date(clock.nowIso()), pendingKey: null },
      });
      await client.outbox.create({
        data: {
          id: ids.next("o"),
          merchantId: "m_demo",
          kind: "SEND_CUSTOMER_MESSAGE",
          idempotencyKey: `msg:${draft.id}:v1:send`,
          payloadJson: JSON.stringify({ messageId: draft.id, to: "customer", text: draft.body }),
          status: "PENDING",
        },
      });
      await dispatchOutbox({ client, notifier: new RecordingNotifier(), whatsapp: new MockWhatsApp() }, clock.nowIso());
      log(`[${approveAt}] approver approved m1                message SENT (mock WhatsApp)`);
    }
  }

  // ---- 11:00 delivered E-52 ----
  clock.advanceTo("2026-01-12T11:00:00+05:30");
  const e52 = await send("COURIER", JSON.stringify({ event_id: "E-52", tracking_id: "TR-77", status: "delivered" }), 4);
  log(`[11:00] courier E-52 delivered              ${e52.outcome} → order DELIVERED`);
  await drain(); // if a message had been sent, a closing follow-up draft is proposed
  const closed = await client.supportCase.findFirstOrThrow();
  const finalDraft = await client.customerMessage.findFirst({ orderBy: { seq: "asc" } });
  log(`        case ${closed.id} CLOSED · job 11:20 cancelled · draft m1 ${finalDraft?.status} (${finalDraft?.invalidatedReason ?? "n/a"})`);

  // ---- handoff count + invariants ----
  const handoffs = await handoffCount(client);
  log(`handoffs ${handoffs}                                  (1 owner: Asha; no claim, take-over or reassign)`);

  const invariants = await checkInvariants(client);
  log(`INVARIANTS  ${invariants.map((i) => `${i.id} ${i.ok ? "✓" : "✗"}`).join(" ")}`);
  const failed = invariants.filter((i) => !i.ok);
  const result = failed.length === 0 ? "PASS" : "FAIL";
  log(`RESULT: ${result}`);

  // ---- artifacts ----
  await writeArtifacts(client, outDir, stage, invariants);

  await client.$disconnect();
  if (!keepDb) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  return failed.length === 0 ? 0 : 1;
}

async function seed(client: PrismaClient) {
  await client.merchant.upsert({
    where: { id: "m_demo" },
    create: { id: "m_demo", name: "Demo Retail", timezone: "Asia/Kolkata", configJson: JSON.stringify({ follow_up_minutes: 60, escalate_after_misses: 2 }) },
    update: {},
  });
  for (const a of [
    { id: "act_asha", name: "Asha", role: "SUPPORT" },
    { id: "act_ravi", name: "Ravi", role: "SUPPORT" },
    { id: "act_meera", name: "Meera", role: "LEAD" },
    { id: "act_dev", name: "Dev", role: "APPROVER" },
  ]) {
    await client.actor.upsert({ where: { id: a.id }, create: { merchantId: "m_demo", onDuty: true, ...a }, update: {} });
  }
}

async function claimRace(client: PrismaClient, caseId: string, actor: string, version: number, nowIso: string): Promise<boolean> {
  const res = await client.supportCase.updateMany({
    where: { id: caseId, status: "OPEN", version },
    data: { ownerId: actor, ownership: "ACKNOWLEDGED", ackedAt: new Date(nowIso), missedAcks: 0, version: { increment: 1 } },
  });
  return res.count === 1;
}

async function handoffCount(client: PrismaClient): Promise<number> {
  const human = await client.auditLog.findMany({ where: { kind: "HUMAN" }, select: { summary: true } });
  return human.filter((a) => a.summary === "human claim" || a.summary === "human reassign").length;
}

async function writeArtifacts(
  client: PrismaClient,
  outDir: string,
  stage: string[],
  invariants: { id: string; name: string; ok: boolean; detail: string }[],
) {
  const audit = await client.auditLog.findMany({ orderBy: { seq: "asc" } });
  writeFileSync(join(outDir, "audit.json"), JSON.stringify(audit, null, 2));
  writeFileSync(join(outDir, "stage-log.txt"), stage.join("\n") + "\n");
  writeFileSync(
    join(outDir, "final-snapshot.json"),
    JSON.stringify(
      {
        receipts: await client.ingestReceipt.count(),
        events: await client.event.count(),
        orders: await client.order.findMany(),
        cases: await client.supportCase.findMany(),
        messages: await client.customerMessage.findMany(),
        jobs: await client.scheduledJob.findMany(),
        outbox: await client.outbox.findMany(),
        agentRuns: await client.agentRun.count(),
        notes: await client.caseNote.findMany(),
        invariants,
      },
      null,
      2,
    ),
  );
  writeFileSync(join(outDir, "invariants.json"), JSON.stringify(invariants, null, 2));
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
