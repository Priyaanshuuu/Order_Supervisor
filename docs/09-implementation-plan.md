# 09 — Implementation Plan (4-hour build)

> Evidence labels: **[V]** verified (linked) · **[K]** known engineering knowledge, not re-fetched · **[R]** recommendation · **[A]** assumption · **[U]** unverified.
> This is a plan, not code. Everything marked [K] about Prisma/SQLite should be checked on day one (doc 06 §10).

---

## 1. Principles for the 4 hours

1. **Build the evaluation target for real:** inbox/dedupe, reducer, case + ownership, scheduler + tick, close/cancel/invalidate, approval state machine, outbox, audit, replay, tests.
2. **Mock the edges:** WhatsApp sender, staff notifications, courier/OMS (fixtures). The brief forbids auto-sends anyway.
3. **Pure core first** (reducer, policy, gates) — it is the fastest thing to test and the thing reviewers read.
4. **Cut UI before cutting correctness.** REST + CLI + `curl` examples is acceptable; a thin approval page is a bonus.
5. **Voice, Redis, real auth: out.**

---

## 2. Repository structure

```
sagepilot-order-supervisor/
├─ README.md                      # quick start (≤3 commands), design summary, assumptions, limitations
├─ research/                      # these documents
├─ package.json                   # scripts: setup, dev, replay, test
├─ .env.example                   # DATABASE_URL, WEBHOOK_SECRET, LLM_MODE, LLM_API_KEY, ROLE_TOKENS
├─ prisma/
│  ├─ schema.prisma
│  ├─ migrations/                 # incl. raw SQL: audit_log append-only triggers
│  └─ seed.ts                     # merchant, roster
├─ fixtures/sp-1042/              # seed.json, order O-1, courier E-51 / E-52, llm/ (recorded decisions)
├─ src/
│  ├─ core/                       # PURE: no DB, no Next.js, no Date.now
│  │  ├─ types.ts                 # enums, zod schemas, command types
│  │  ├─ reducer.ts               # reduceOrder(state, event) → {state, material, flags}
│  │  ├─ policy.ts                # decide(ctx) → Command[]
│  │  ├─ assignment.ts            # pickOwner(roster, openCounts)
│  │  ├─ facts.ts                 # buildFactsPacket(), factsHash()
│  │  ├─ gates.ts                 # claims check, banned phrases, PII, schema
│  │  ├─ templates.ts             # fallback draft, reminder digest
│  │  └─ report.ts                # buildReportData(), renderMarkdown()
│  ├─ infra/
│  │  ├─ db.ts                    # Prisma client, tx helper, CAS helpers, busy-retry
│  │  ├─ clock.ts                 # Clock, SystemClock, SimClock
│  │  ├─ scheduler.ts             # tick(), claim/lease, enqueue, cancel
│  │  ├─ outbox.ts                # enqueue(), dispatcher
│  │  ├─ providers/               # whatsapp-mock.ts, notifier-console.ts
│  │  ├─ llm/                     # gateway.ts, live adapter, fixture.ts
│  │  ├─ auth.ts                  # HMAC verify, role tokens
│  │  └─ audit.ts
│  ├─ supervisor/
│  │  ├─ ingest.ts                # handleInbound(source, rawBody, headers)
│  │  ├─ execute.ts               # applyCommands(tx, commands)
│  │  ├─ agentRun.ts              # runAgent(caseId, trigger)
│  │  ├─ humanActions.ts          # claim, ack, reassign, note, approve, reject, edit, close
│  │  └─ tick.ts                  # onTick(now)
│  └─ app/                        # Next.js adapters only
│     ├─ api/**/route.ts          # parse → call supervisor → serialize
│     └─ (ui)/cases, approvals    # optional thin pages
├─ scripts/
│  ├─ replay.ts                   # one-command replay
│  └─ invariants.ts               # I1–I10 checks used by replay and tests
└─ tests/
   ├─ core/                       # reducer, policy, gates, assignment
   ├─ integration/                # ingest idempotency, concurrency, recovery
   └─ replay.golden.test.ts
```

---

## 3. Module breakdown

| Module | Key functions | Notes |
|---|---|---|
| `core/reducer` | `reduceOrder`, `sortKey`, `statusMap` | Implements R1–R8 (doc 04); returns `material:boolean` and flags (`LATE_STALE`, `ETA_RETRACTED`) |
| `core/policy` | `decide({order, case, messages, jobs, now, config})` | Returns commands: `OpenCase`, `AssignOwner`, `ScheduleJob`, `CancelJobs`, `RequestAgentRun`, `InvalidateDrafts`, `CloseCase`, `Notify`, `AddNote` |
| `core/gates` | `runGates(decision, packet)` | Claims check, banned phrases, PII, schema, evidence refs |
| `supervisor/ingest` | `handleInbound` | TX-A (doc 03 §6) |
| `supervisor/agentRun` | `runAgent` | Packet → LLM (outside TX) → gates → TX-B with basis check |
| `infra/scheduler` | `tick(now)` | CAS claim `PENDING→RUNNING`, lease, same-attempt completion, coalescing |
| `infra/outbox` | `enqueue`, `dispatchDue` | Idempotency keys; relevance re-check before send |
| `supervisor/humanActions` | CAS-based operations | 409 payloads include current owner/version |

---

## 4. API endpoint design

| Method + path | Auth | Purpose | OK | Errors |
|---|---|---|---|---|
| `POST /api/feeds/orders` | HMAC | Order upsert | 200 `{receipt_id, outcome}` | 401, 422 |
| `POST /api/webhooks/courier` | HMAC | Courier event | 200 `{receipt_id, outcome, event_id}` | 401, 422 |
| `GET /api/cases?status=open&owner=me` | token | List | 200 | — |
| `GET /api/cases/:id` | token | Case + order + timeline + notes + drafts | 200 | 404 |
| `GET /api/cases/:id/report` | token | Latest report (md/json) | 200 | 404 |
| `POST /api/cases/:id/claim` | SUPPORT/LEAD | `{expected_version, reason?}` | 200 `{owner, version}` | **409** `CASE_ALREADY_OWNED` |
| `POST /api/cases/:id/acknowledge` | owner | Acknowledge | 200 | 403, 409 |
| `POST /api/cases/:id/reassign` | SUPPORT/LEAD | `{to, reason, expected_version}` | 200 | 409 |
| `POST /api/cases/:id/notes` | SUPPORT+ | Note or "contacted customer" | 201 | — |
| `POST /api/cases/:id/close` | LEAD | Manual close | 200 | 409 |
| `GET /api/approvals?status=pending` | APPROVER | Queue | 200 | — |
| `POST /api/messages/:id/approve` | APPROVER | `{content_hash}` | 200 `{status:"QUEUED"}` | 409 `MESSAGE_INVALIDATED` / `HASH_MISMATCH` |
| `POST /api/messages/:id/reject` | APPROVER | `{reason}` | 200 | 409 |
| `POST /api/messages/:id/edit` | APPROVER | `{text, approve?:bool}` → new version | 200 | 422 |
| `GET /api/audit?case_id=` | token | Trace | 200 | — |
| `POST /api/dev/clock/advance` · `POST /api/dev/tick` | dev flag | Simulation only | 200 | 404 when disabled |
| `GET /healthz` | none | Liveness | 200 | — |

Headers: `X-Signature: t=<unix>,v1=<hex>` where `v1 = HMAC_SHA256(secret, t + "." + rawBody)`; optional `Idempotency-Key` on human POSTs [R].

```json
// 200 on replayed courier event
{"receipt_id": "rc_3", "outcome": "DUPLICATE_IDENTICAL", "event_id": "ev_2"}

// 409 on a lost claim race
{"error": "CASE_ALREADY_OWNED", "owner": {"id": "act_asha", "name": "Asha", "since": "2026-01-12T09:20:00+05:30"}, "version": 3}

// 409 on approving a withdrawn draft
{"error": "MESSAGE_INVALIDATED", "reason": "ORDER_DELIVERED", "at": "2026-01-12T11:00:00+05:30"}
```

---

## 5. Database setup (Prisma + SQLite) [K — verify]

- `DATABASE_URL="file:./dev.db"`; tests use one file per test file (`test-<uuid>.db`).
- On connect: `PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON`.
- **JSON as text; enums as validated strings** (connector support varies by version).
- **Partial uniqueness via nullable unique fields:** `activeKey`, `pendingKey`.
- **CAS:** `updateMany({ where: { id, version }, data: { …, version: { increment: 1 } } })` → check `count === 1`.
- **Unique violations:** catch Prisma's unique-constraint error code (`P2002`) → treat as duplicate.
- **Interactive transactions** with short bodies; **no LLM or network inside**.
- **Append-only audit:** raw SQL triggers raising on UPDATE/DELETE.
- **Concurrency tests:** use separate connections/processes; wrap writes in a busy-retry helper.
- **Postgres path:** swap provider/URL; add `SELECT … FOR UPDATE` in `lockOrder()`; run the same tests [V: [PostgreSQL locking](https://www.postgresql.org/docs/current/interactive/explicit-locking.html)].

---

## 6. Implementation sequence and time boxes

| Time | Block | Output | Exit check |
|---|---|---|---|
| 0:00–0:20 | Scaffold: TS, Vitest, Prisma schema, Clock/SimClock, fixtures, zod types | Schema applies, tests run | `prisma migrate` OK |
| 0:20–1:00 | **Inbox + reducer + matching + receipts + audit** | `handleInbound` with HMAC, dedupe, NOOP, late-event rules | T-02, T-05, T-23 |
| 1:00–1:40 | **Policy + case + assignment + scheduler + reminders + close/cancel/invalidate** | Open/assign/schedule; 10:20 reminder; 11:00 close | Replay stages 1–4 with templates, no LLM |
| 1:40–2:20 | **Agent gateway:** facts packet, gates, template fallback, fixture client (+ live adapter), report builder | Draft m1, reports v1/v2 | T-07, T-10, T-31 |
| 2:20–2:50 | **Human actions + approval + outbox + REST routes** | claim/ack/approve/reject; 409 semantics | T-15, T-20, T-33 |
| 2:50–3:30 | **Replay script + invariants + concurrency & recovery tests** | `npm run replay` PASS | AC-1…AC-9 |
| 3:30–4:00 | README, recap, `curl` examples; thin UI only if ahead | Docs | AC-10 |

**Cut list if behind (in order):** UI → live LLM adapter → P1 tests → claim-race demo → conflict flag. **Never cut:** dedupe, CAS ownership, tick/cancel/invalidate, approval-bound outbox, audit, replay self-check.

---

## 7. Prioritisation

| Must | Should | Could | Won't (now) |
|---|---|---|---|
| Inbox/dedupe · reducer · case/owner · scheduler · close/invalidate · approval + outbox mock · audit · replay · P0 tests · README · recap | Live LLM mode · thin approval page · conflict flag · P1 tests | Claim-race demo · voice-seam fixture · Postgres run | Redis/BullMQ · real WhatsApp · SSO · voice · multi-courier |

---

## 8. One-command replay design

- **Setup:** `npm run setup` (install + migrate + seed). **Replay:** `npm run replay`.
- **Flow:** create a temp DB → migrate → seed → build services with `SimClock(2026-01-12T09:00+05:30)` and `LLM_MODE=fixture` (default; `--live` uses a real key) → for each step set the clock, sign the payload, call `handleInbound` (the *same* function the route handlers call) → `drain()` agent runs and outbox deterministically → print the stage log → run `invariants.ts` → exit non-zero on any failure.
- **Determinism:** counter-based ids in replay mode (`ev_1`, `C-0001`, `m1`); no `Date.now`/`Math.random` in `core/` (lint rule); LLM fixtures keyed by `(prompt_version, facts_hash)`.
- **Artifacts:** `replay-output/` with `audit.json`, `reports/*.md`, `final-snapshot.json` — attach to the submission.
- **Flags:** `--live`, `--with-claim-race`, `--approve-at=10:30`, `--keep-db`, `--http` (drive a local server instead of calling handlers directly).

---

## 9. What is real, mocked, deferred

| Component | Real | Mocked | Deferred |
|---|---|---|---|
| Inbox, dedupe, reducer, policy, case/ownership, scheduler, outbox, approval state machine, audit | ✅ | | |
| HMAC verification | ✅ | | |
| LLM | Live optional | Fixture default | Tiering, caching layer polish |
| WhatsApp send | | ✅ writes to `sent_messages` + console | Real BSP, templates, receipts |
| Staff notifications | | ✅ outbox rows + console | Slack/email/voice |
| Courier/OMS | | ✅ fixtures | Real adapters |
| Auth | Static role tokens | | SSO |
| Clock | `SimClock` (replay), `SystemClock` (dev) | | Business-hours calendar |
| UI | Optional thin pages | | Full dashboard |
| Multi-tenancy | `merchant_id` columns + one test | | RLS, per-tenant config UI |

---

## 10. Requirement → mechanism → test

| Requirement | Mechanism | Test |
|---|---|---|
| Two teammates, same order | One active case + CAS owner | T-03, T-15 |
| Both assume the other follows up | Owner + deadlines + reminders + escalation | Replay 10:20, T-18 |
| Duplicated courier updates | Inbox unique key, NOOP | T-02, T-05 |
| No revised ETA | `UNKNOWN` + gates | T-07, T-10 |
| Merchant approves every message | Approval state machine + outbox | T-20, T-36, AC-6 |
| Trace of inputs/decisions/actions | `audit_log` | AC-7 |
| Delivered closes everything | Close/cancel/invalidate | Replay 11:00, T-20, T-23 |
| Act on silence | Scheduler + injected clock | Replay 10:20, T-28, T-32 |

---

## 11. Risks and mitigations

| Risk | Mitigation |
|---|---|
| Prisma + SQLite lock errors under parallel writes [K] | Busy-timeout + retry helper; run concurrency tests with separate processes; document that SQLite serialises writers |
| UI eats the time | Hard cap 30 min, only after AC-1…AC-9 |
| LLM flakiness | Fixture default; gates; template fallback |
| Scope creep (voice, Redis) | This plan's "Won't" column |
| Over-modelling | Start with the 11-table minimum; skip `shipments` |
| Unclear brief details | State assumptions in README (doc 01 §8) |

---

## 12. README outline

1. What this is (one paragraph + diagram) · 2. Quick start (3 commands) · 3. Replay and expected output · 4. Architecture and the three idempotency layers · 5. Decisions and trade-offs (SQLite, no Redis, LLM boundary) · 6. Assumptions · 7. Limitations · 8. Tests · 9. Roadmap (Phase 2/3).

The submission's short **merchant recap** is maintained as doc 10 and should be linked from §9 (Roadmap) or §7 (Limitations) so the trade-offs are one click away.

`.env.example`: `DATABASE_URL`, `WEBHOOK_SECRET`, `ROLE_TOKENS` (JSON map), `LLM_MODE=fixture|live`, `LLM_API_KEY` (optional), `FOLLOW_UP_MINUTES=60`, `ESCALATE_AFTER_MISSES=2`.
