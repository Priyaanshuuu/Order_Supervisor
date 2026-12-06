# Order Operations Supervisor

When a parcel is late, customers message the merchant on WhatsApp — sometimes two teammates reply, sometimes both assume the other is handling it. This supervisor sits between the **order feed**, the **courier feed** and the **support team**: it keeps one reliable picture of each order, makes sure **exactly one named person** is accountable for each delay, drives follow-ups from a **clock** (not from waiting), and prepares a **grounded draft message** that a human must approve before anything reaches a customer. Everything leaves a trace of inputs, decisions and actions.

> A chatbot answers questions. A supervisor **notices things and makes sure someone deals with them.**

The full design is in [`docs/`](./docs) (start at `01`–`09`; the plain-language merchant recap is [`docs/10`](./docs/10-merchant-recap.md)).

---

## Quick start (3 commands)

```bash
npm install
npm run setup        # prisma generate + migrate dev (creates prisma/dev.db)
npm run replay       # one-command replay of the SP-1042 case → prints RESULT: PASS
```

`npm run setup` needs a `.env`; copy `.env.example` first:

```bash
cp .env.example .env
```

Then:

| Command | What it does |
|---|---|
| `npm run replay` | The graded artifact: replays the exact SP-1042 sequence (`E-51` delay → duplicate → 10:20 silence → `E-52` delivered) through the real handlers, runs invariants I1–I10, writes artifacts to `replay-output/`, exits non-zero on failure. |
| `npm test` | Vitest: pure-core units + integration (idempotency, concurrency, recovery) + the golden replay. |
| `npm run eval` | Offline LLM eval: golden decisions, groundedness, injection, style. |
| `npm run dev` | Next.js dashboard at http://localhost:3000 — approval queue + case board + proof-of-work report. |
| `npm run typecheck` / `npm run lint` | TypeScript and ESLint. |

### Replay flags

```bash
npm run replay -- --with-claim-race       # 09:22: two teammates claim at once, one wins
npm run replay -- --approve-at=10:30      # the draft is approved and sent (mock WhatsApp)
npm run replay -- --keep-db               # keep replay-db/ for inspection (default: temp DB)
npm run replay -- --live                  # use a real model instead of the fixture
```

### LLM modes

The message draft comes from a **fixture** by default, so the replay is deterministic and offline. To use a real model, set `LLM_MODE=live` in `.env` plus an OpenAI-compatible endpoint:

```bash
LLM_MODE="live"
LLM_API_KEY="<your key>"
LLM_BASE_URL="https://openrouter.ai/api/v1"          # any OpenAI-compatible endpoint
LLM_MODEL="meta-llama/llama-3.1-8b-instruct:free"    # free-tier model
```

Works with **OpenRouter** (free models), **Groq** (free tier), **OpenAI**, or local **Ollama** (`LLM_BASE_URL="http://localhost:11434/v1"`, `LLM_MODEL="llama3.1"`, `LLM_API_KEY="ollama"`). The provider call is plain `fetch` — no SDK.

Both modes go through the **same agent path**: facts packet → model/fixture → **9 deterministic gates** → one repair retry → **template fallback**. An unsafe draft (invented date, refund language, PII) is blocked and replaced by the template regardless of what the model said. In the running server the model call happens **after** the webhook response (via Next.js `after()`), never in the request path. `npm run eval` is offline-only and does not call the model.

---

## What the replay proves

```
[09:00] order feed O-1 applied              SP-1042 SHIPPED, tracking TR-77
[09:20] courier E-51 delayed (eta null)     ACCEPTED_APPLIED → order DELAYED, ETA unknown
        case C-0001 opened · owner Asha · follow-up 10:20
        draft m1 PENDING_APPROVAL (generated_by=LLM, gates=PASS)
[09:21] courier E-51 replay                 DUPLICATE_IDENTICAL → no effects
[10:20] clock tick                          reminder → owner (digest) · nudge → approver
[11:00] courier E-52 delivered              ACCEPTED_APPLIED → order DELIVERED
        case C-0001 CLOSED · job cancelled · draft m1 INVALIDATED (ORDER_DELIVERED)
handoffs 0                                  (1 owner throughout)
INVARIANTS  I1 ✓ I1b ✓ I2 ✓ I3 ✓ I4 ✓ I5 ✓ I6 ✓ I7 ✓ I8 ✓ I9 ✓ I10 ✓
RESULT: PASS
```

Final snapshot matches `docs/08 §2`: 4 receipts (3 accepted, 1 duplicate) · 3 events · order `DELIVERED` · 1 case `CLOSED` · 1 draft `INVALIDATED` · **0 customer sends** · 1 agent run.

---

## Where data enters and leaves

- **Webhooks enter** at `POST /api/webhooks/courier` and `POST /api/feeds/orders` (HMAC-signed). Each call writes a delivery receipt, dedupes by `dedupe_key`, reduces order state, runs policy and enqueues the resulting work — all in one transaction.
- **Customer messages leave** only through the **outbox**: an APPROVER approves a draft (`POST /api/messages/:id/approve`), which writes an outbox row in the same transaction; the dispatcher re-checks relevance at send time and calls the (mock) WhatsApp provider. Nothing sends without approval.
- **Humans act** through `app/actions.ts` (dashboard) or the REST API (`/api/cases/*`, `/api/approvals`, `/api/messages/*`).

---

## Architecture

A **modular monolith with a functional core / imperative shell** (see `docs/03`):

```
src/core/         PURE: no DB, no Next.js, no Date.now
  reducer          R1–R8: late/sticky/NOOP, ETA unknown/retracted
  policy           (order, case, now) → Command[]
  assignment       least-open-cases roster policy
  facts, gates,    facts packet, 9 deterministic gates, templates, report
  templates, report
src/infra/        db, clock, scheduler, outbox, providers, llm, auth, ids, audit
src/supervisor/   ingest (TX-A), execute, agentRun (TX-B), tick, humanActions
app/              thin Next.js adapters (routes + dashboard) — no domain logic
scripts/          replay.ts, invariants.ts, eval.ts
prisma/           schema + migrations (init, audit triggers)
```

- **Events are immutable; state is derived.** The order projection is rebuilt by a pure reducer; case/message state is ordinary mutable state with an audit trail.
- **Idempotency at four layers** (`docs/04 §9`): inbox (unique `dedupe_key`), state change (reducer `NOOP` + CAS on `orders.version`), decision (case `active_key`, job `dedupe_key`), side effect (outbox `idempotency_key`).
- **The LLM is advisory.** It receives a **facts packet** and returns a typed decision; it cannot change state, send, or assign. Output passes **9 deterministic gates** (claims, banned phrases, PII, injection, length…) before a draft is queued.
- **The clock is injected.** `SimClock` drives the replay; no in-memory timers.

### Key decisions & trade-offs

- **SQLite + Prisma MVP** (zero-setup, one-command replay) → Postgres/Neon in Phase 2 (ADR-6). Partial uniqueness via nullable-unique `activeKey`/`pendingKey`.
- **No Redis, no broker, no separate worker** — a DB-backed jobs table + `tick()` is enough at this scale (`docs/03 §10`).
- **LLM fixture by default** (`LLM_MODE=fixture`), live optional (`LLM_MODE=live` + an OpenAI-compatible endpoint): replay is deterministic and offline; a live provider is a flag, not a dependency. Template fallback exists for every failure mode, and both modes share the same gates.
- **No auto-send, ever.** Approval binds to exact `content_hash` + `facts_hash`; a changed fact invalidates a stale draft.

---

## Assumptions (from `docs/01 §8`)

One tracking id ↔ one order in the pilot · courier `event_id` is unique and stable across retries · `revised_eta: null` means *unknown*, never *on time* · support roster is seed data (Asha, Ravi, Meera, Dev) · follow-up interval 60 min, escalate after 2 unanswered reminders · merchant timezone Asia/Kolkata.

## Limitations & what's deferred

No polished multi-page UI (a single dashboard page), no live LLM by default, no automatic conflict reconciliation, no voice, no real WhatsApp/BSP. Rendering trade-offs and the pilot's pause criteria are in `docs/10`.

## Roadmap

Phase 2: Postgres, real courier/OMS adapters, delivery receipts, conflict-reconciliation jobs, ownership mirrored into the helpdesk. Phase 3: voice (behind the same approval gate). See `docs/07`, `docs/09 §7`.
