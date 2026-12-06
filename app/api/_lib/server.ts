import { createPrisma } from "@infra/db";
import { SystemClock, SimClock, type Clock } from "@infra/clock";
import { RandomIds } from "@infra/ids";
import { parseRoleTokens, type Principal, type Role } from "@infra/auth";
import { loadFixturesFromDir } from "@infra/llm/fixtures";
import { FixtureGateway, type LlmGateway } from "@infra/llm/gateway";
import { LiveOpenAiGateway, liveConfigFromEnv } from "@infra/llm/openai";
import { runAgentForCase } from "@supervisor/agentRun";

/**
 * Server-side wiring for the thin Next.js adapter (doc 03 §10, doc 09 §4).
 * The adapter only parses/serialises — all domain logic stays in core/supervisor.
 * A module-scoped singleton keeps one Prisma client per server process.
 */

let clientSingleton: ReturnType<typeof createPrisma> | null = null;

export function db() {
  if (!clientSingleton) clientSingleton = createPrisma();
  return clientSingleton;
}

/** SimClock when SIM_CLOCK_START is set (replay/dev), else SystemClock. */
export function clock(): Clock {
  const start = process.env["SIM_CLOCK_START"];
  if (start) return new SimClock(start);
  return new SystemClock();
}

/**
 * Random ids for the live HTTP adapter. The deterministic replay does NOT go
 * through these routes — it calls the handlers directly with its own SeqIds
 * (doc 09 §8), so ids here must be unique across concurrent requests.
 */
export function idGen() {
  return new RandomIds();
}

export function config() {
  return {
    followUpMinutes: Number(process.env["FOLLOW_UP_MINUTES"] ?? 60),
    escalateAfterMisses: Number(process.env["ESCALATE_AFTER_MISSES"] ?? 2),
  };
}

export function webhookSecret(): string {
  return process.env["WEBHOOK_SECRET"] ?? "dev-secret";
}

/** LLM gateway from env: LLM_MODE=live|fixture (fixture is the default, doc 09 §8). */
export function llmGateway(): LlmGateway {
  const mode = (process.env["LLM_MODE"] ?? "fixture").toLowerCase();
  if (mode === "live") {
    return new LiveOpenAiGateway(liveConfigFromEnv());
  }
  return new FixtureGateway(loadFixturesFromDir("fixtures/sp-1042/llm"));
}

/**
 * Drain any pending AGENT_RUN jobs. Called after the webhook response (via
 * `after()`), so the LLM never sits in the request path (doc 03 §6, ADR-4).
 */
export async function drainAgentRuns(nowIso: string): Promise<number> {
  const client = db();
  let done = 0;
  for (;;) {
    const job = await client.scheduledJob.findFirst({
      where: { status: "PENDING", kind: "AGENT_RUN" },
      orderBy: { id: "asc" },
    });
    if (!job) break;
    try {
      await runAgentForCase(
        { client, gateway: llmGateway(), idGen: idGen(), config: config() },
        { caseId: job.caseId, triggerKey: job.dedupeKey, nowIso },
      );
      await client.scheduledJob.update({ where: { id: job.id }, data: { status: "DONE" } });
      done++;
    } catch (err) {
      console.error("agent run failed:", err);
      await client.scheduledJob.update({
        where: { id: job.id },
        data: { status: "FAILED", cancelReason: String(err).slice(0, 200) },
      });
      break;
    }
  }
  return done;
}

const ROLE_BY_ACTOR: Record<string, Role> = {
  act_dev: "APPROVER",
  act_meera: "LEAD",
  act_asha: "SUPPORT",
  act_ravi: "SUPPORT",
};

/** Resolve a bearer token to a principal, or null when unauthenticated. */
export function principalFrom(request: Request): Principal | null {
  const header = request.headers.get("authorization");
  if (!header?.toLowerCase().startsWith("bearer ")) return null;
  const token = header.slice(7).trim();
  const tokens = parseRoleTokens(process.env["ROLE_TOKENS"]);
  for (const [actorId, tok] of tokens) {
    if (tok === token) return { actorId, role: ROLE_BY_ACTOR[actorId] ?? "SUPPORT" };
  }
  return null;
}

/** Consistent JSON error envelope for the human API. */
export function jsonError(status: number, body: Record<string, unknown>): Response {
  return Response.json(body, { status });
}

/**
 * The time to stamp an inbound request with. The live adapter uses wall time;
 * the deterministic replay drives the handlers directly with a SimClock instead
 * of going through these routes (doc 09 §8).
 */
export function arrivedNow(): string {
  return clock().nowIso();
}
