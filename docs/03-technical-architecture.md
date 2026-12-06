# 03 — Technical Architecture

> Evidence labels: **[V]** verified (linked) · **[K]** known engineering knowledge, not re-fetched · **[R]** recommendation · **[A]** assumption · **[U]** unverified.

---

## 1. Design drivers and the shape they force

| Driver (from the brief) | Consequence |
|---|---|
| Duplicate/replayed webhooks must cause no duplicate effects | Inbox with unique keys, state-change idempotency, outbox with idempotency keys |
| One accountable owner, concurrent humans | Atomic compare-and-swap ownership, one-active-case-per-order constraint |
| Must act on silence | Durable, clock-injectable scheduler; no in-memory timers |
| Merchant approves every customer message | Approval is a state machine in the DB, bound to text + fact snapshot |
| Trace of inputs, decisions, actions | Append-only event log + audit log |
| 4-hour build, one-command replay, simulated clock | Modular monolith, zero required infrastructure, pure policy functions |

**Shape [R]:** a **modular monolith** with a *functional core / imperative shell*: pure functions decide (`reduce`, `decide`), a thin shell performs I/O inside transactions. LLM calls happen **outside** transactions and re-enter through a version check.

---

## 2. Architecture

```mermaid
flowchart TB
  subgraph EXT["External (untrusted)"]
    OF["Order feed"]
    CF["Courier webhooks"]
    WA["WhatsApp provider (mock in MVP)"]
  end
  subgraph APP["Supervisor service (modular monolith)"]
    ING["Ingress: verify signature, validate schema"]
    INB["Inbox: receipts + events (dedupe)"]
    RED["Reducer: order projection + provenance"]
    POL["Policy engine (pure): decide commands"]
    EXE["Command executor (one transaction)"]
    AGT["Agent gateway: facts packet, LLM, gates"]
    SCH["Scheduler: jobs table + clock tick"]
    OUT["Outbox dispatcher"]
    API["Human API: cases, notes, approvals"]
  end
  DB[("Database: events, orders, cases, messages, jobs, outbox, audit")]
  LLM["LLM provider"]
  HUM["Support team + merchant approver"]
  OF --> ING
  CF --> ING
  ING --> INB --> RED --> POL --> EXE
  EXE --> DB
  SCH --> POL
  EXE --> AGT
  AGT --> LLM
  AGT --> EXE
  EXE --> OUT --> WA
  HUM --> API --> EXE
  EXE --> HUM
```

### Component responsibilities

| Component | Responsibility | Pure? |
|---|---|---|
| **Ingress** | Verify HMAC signature on raw body, schema-validate, reject malformed with 4xx (no retry value) | I/O |
| **Inbox** | Insert delivery receipt (always) and event (unique key). Duplicate ⇒ receipt only | I/O |
| **Reducer** | `(orderState, event) → orderState'` with lifecycle rank, exception overlay, provenance; no-op if nothing material changed | **Pure** |
| **Policy engine** | `(order, case, messages, now, config) → Command[]` (open case, assign, schedule, cancel, request agent run, invalidate, close, notify) | **Pure** |
| **Command executor** | Applies commands + audit entries in **one** transaction with version checks | I/O |
| **Agent gateway** | Builds facts packet, calls LLM, runs deterministic gates, falls back to templates | I/O |
| **Scheduler** | Claims due jobs, runs policy at `clock.now()`, supports lease + fencing | I/O |
| **Outbox dispatcher** | Sends side effects (customer message via mock WhatsApp, internal notifications) idempotently | I/O |
| **Human API** | Claim / acknowledge / reassign / note / approve / reject / edit; role-checked | I/O |

---

## 3. Data flow

**Write path (event → effects)**

1. Webhook hits Ingress; signature + schema verified.
2. **TX-A** (single transaction): insert `ingest_receipt`; insert `event` (unique `dedupe_key`).
   - Conflict on `dedupe_key` ⇒ receipt marked `DUPLICATE_*`, **commit, return 200, stop**.
3. Match `tracking_id → order` (quarantine as `UNMATCHED` if unknown).
4. Reduce into the order projection with optimistic version check; if the reducer reports *no material change*, stop (decisions trigger on **state changes**, not on events).
5. Policy decides commands; executor applies them (case, owner, jobs, outbox rows, audit) in the same TX-A.
6. Commit; respond 2xx. [R: 2xx after durable write, heavy work async — consistent with common webhook guidance, V: [Hookdeck](https://hookdeck.com/webhooks/stripe/guide-duplicates-ordering-retries-timeouts).]
7. **Async:** `AGENT_RUN` job → facts packet (basis = order version *N*) → LLM → gates → **TX-B**: commit only if basis is still current and the case is still open; else mark run `STALE`.
8. Outbox rows (notifications; later customer sends) are dispatched with idempotency keys.

**Read path:** UI/API reads projections (`orders`, `support_cases`, `customer_messages`) plus `audit_log` for the timeline. Nothing reads raw payloads except the audit/debug view.

---

## 4. API and webhook boundaries

| Boundary | Direction | Auth | Notes |
|---|---|---|---|
| `POST /api/feeds/orders` | Merchant OMS → us | HMAC | Upserts order facts (event kind `order.upserted`) |
| `POST /api/webhooks/courier` | Courier → us | HMAC | Returns `{receipt_id, outcome}`; 200 for accepted *and* duplicate |
| `/api/cases/*`, `/api/approvals/*` | Humans → us | Token with role | Role checks: approver ≠ claimer |
| `POST /api/clock/advance`, `/api/supervisor/tick` | Dev/replay only | Dev flag | Disabled outside simulation |
| WhatsApp send | Us → provider | Provider secret | **Mock** in MVP |
| LLM | Us → provider | API key | Out of transaction; budgets and timeouts |

Full endpoint contracts: doc 09. Signature scheme [R]: HMAC-SHA256 over `timestamp.rawBody`, constant-time compare; timestamp tolerance disabled in simulation (replays are intentional), enabled in production. Sagepilot's own event webhooks are documented as signed requests whose receivers should verify signatures [V: [docs](https://docs.sagepilot.ai/api-reference/webhooks/overview.md)], so this matches house style.

---

## 5. Agent orchestration

One **supervisor workflow** (not a swarm): `reduce → decide → [agent run] → gate → commit`. The "agent" is a bounded function that receives a facts packet and returns a typed `SupervisorDecision` (doc 05). Rationale: the orchestration is predefined, so a *workflow* with LLM steps fits better than an autonomous agent [V: [Anthropic, Building effective agents](https://www.anthropic.com/research/building-effective-agents)]; multi-agent designs pay coordination and context-sharing costs that this problem does not justify [V: [LangChain summary of the Anthropic/Cognition debate](https://blog.langchain.com/how-and-when-to-build-multi-agent-systems)].

---

## 6. Database architecture and transaction boundaries

| Tx | Contains | Excludes |
|---|---|---|
| **TX-A ingest** | receipt, event, order CAS update, policy commands (case, owner, jobs, outbox, audit) | LLM, network I/O |
| **TX-B agent commit** | version-check, `agent_run` result, draft, report, audit | LLM call itself |
| **TX-C tick** | claim job (CAS), policy at `now`, resulting commands, audit | LLM |
| **TX-D human action** | CAS on case/message (`version`), audit, outbox | — |
| **TX-E dispatch** | claim outbox row → (call provider outside TX) → mark `SENT`/`FAILED`/`UNKNOWN` | — |

Primitives: unique constraints (`dedupe_key`, `active_key`, `idempotency_key`), **compare-and-swap** on `version`, and (Postgres only) `SELECT … FOR UPDATE` / advisory locks for per-order serialization [V: [PostgreSQL explicit locking](https://www.postgresql.org/docs/current/interactive/explicit-locking.html) — also warns against holding locks/transactions while waiting on slow work, which is why LLM calls sit outside]. Schema: doc 04.

---

## 7. Event processing and ordering

States of an inbound event: `RECEIVED → VERIFIED → DEDUPED → MATCHED → REDUCED → DECIDED → COMMITTED` (or `QUARANTINED` / `FAILED`). Ordering is **not** assumed from arrival: the reducer uses `(occurred_at ?? received_at)`, lifecycle rank and arrival `seq` as deterministic tie-breakers; terminal `DELIVERED` is sticky (doc 04). Practitioner write-ups warn that "newest timestamp wins" alone still loses on late retries, which is why rank-based rules are used [V: [Medium](https://medium.com/@findutils/late-retries-and-out-of-order-webhooks-why-newest-timestamp-wins-still-loses-f33647bfe494)] (secondary source).

---

## 8. Approval workflow

```mermaid
sequenceDiagram
  participant A as Approver
  participant API as Human API
  participant DB as Database
  participant OB as Outbox dispatcher
  participant WA as WhatsApp (mock)
  A->>API: approve(message id, content hash)
  API->>DB: TX: CAS PENDING to APPROVED, check case open and facts current, insert outbox row
  DB-->>API: committed
  OB->>DB: claim outbox row (SENDING)
  OB->>DB: re-check relevance
  OB->>WA: send with idempotency key
  WA-->>OB: provider message id
  OB->>DB: mark SENT + audit
```

The approval is bound to `content_hash` and `facts_hash`. Anything that changes either (edit, delivered event, new ETA) invalidates or supersedes the draft. Timeout on the provider call ⇒ `SEND_UNKNOWN`, reconciled before any retry (doc 06).

---

## 9. Scheduling and monitoring

- **Scheduler = table + tick.** `scheduled_jobs(run_at, kind, case_id, dedupe_key, status, lease_until, attempt)`. `tick(now)` claims due jobs with a CAS (`PENDING → RUNNING`, new `attempt`), runs them, completes with the same `attempt` (fencing).
- **Clock is injected.** `SimClock.advanceTo("10:20")` then `tick()`. Real mode: a 15-second interval calls `tick(realNow)`.
- **Recovery:** on boot call `tick`; jobs `RUNNING` with expired lease are re-queued with `attempt+1`. Overdue jobs are **coalesced per case** (one reminder, not a storm).
- **Cancellation:** closing a case cancels jobs by `(case_id)`; handlers also re-check case state (defence in depth).
- **Signals to emit [R]:** events received/duplicate/quarantined, job lag, approvals pending age, reminders sent, LLM calls/cost/fallbacks, outbox failures, dead-lettered events.

---

## 10. Stack recommendation

| Layer | MVP (4 h) | Production | Rejected / deferred, and why |
|---|---|---|---|
| Language | TypeScript (Node 20+) | Same | — |
| App shell | Next.js App Router as a **thin adapter** (route handlers + 2 pages); domain in `src/core` with no Next imports | Separate API + worker services; Next.js for dashboard | Next.js-everywhere: long-lived scheduler/worker does not belong in serverless request handlers [K]; Fastify/Hono is lighter for API-only but loses the quick UI; NestJS is heavy for 4 h |
| DB | **SQLite** file (WAL) | **PostgreSQL** | Docker Postgres in MVP: higher fidelity but adds a setup step to "one command"; embedded Postgres (PGlite) is attractive but Prisma adapter maturity is unverified [U] |
| ORM | Prisma (your preference) | Prisma or Kysely/Drizzle | Caveats [K]: no partial unique indexes in schema → use a nullable-unique `active_key`; CAS via `updateMany` + row count; JSON/enum support differs by connector/version → store JSON as text, enums as validated strings |
| Scheduler | `scheduled_jobs` + `tick` | pg-boss/Graphile Worker (Postgres-native) **or** Temporal for per-case durable workflows | **BullMQ/Redis in MVP:** the simulated clock is awkward because delays run on Redis time [K]; adds infra to the one-command run; creates a second source of truth for "what is scheduled" |
| Outbox | Table + in-process dispatcher | Same table, multiple workers using `SKIP LOCKED` | Message broker/CDC: unnecessary at this scale |
| Locks | None (constraints + CAS + fencing) | Row locks/advisory locks in Postgres | Redlock-style distributed locks: leases need fencing tokens to be safe for correctness [V: [Kleppmann](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)]; the DB already provides the token (`version`) |
| LLM | Provider-agnostic gateway; schema validation (Zod); native structured output if the provider has it [K]; fixture/replay mode | Add tiering, caching, budgets | Agent frameworks: extra abstraction for a fixed workflow [V: Anthropic guidance above] |
| Auth | HMAC webhooks; static role tokens | OIDC/SSO + RBAC | — |
| Observability | `pino` JSON logs + audit table | OpenTelemetry traces/metrics | — |
| Tests | Vitest | + load/chaos tests | — |

**Temporal as the production endpoint.** Its documented features line up with this problem: durable timers that survive worker crashes, atomic one-workflow-per-business-id enforcement, signals for external events, and async completion for human input [V: [Temporal SDK docs](https://github.com/temporalio/sdk-go/blob/v1.21.1/temporal/doc.go)]. A "case workflow" per order would replace the jobs table, with the LLM call as an activity. It is the right Phase-2 conversation, the wrong 4-hour dependency.

**Infrastructure that is unnecessary now:** Redis, a broker, a vector DB, a separate worker fleet, an API gateway, Kubernetes, CDC, feature flags.

---

## 11. Evolving to multi-tenant SaaS without over-building

1. `merchant_id` on every table and **inside every unique key** from day one (cheap now, painful later).
2. Per-merchant config: interval, roster, tone, quiet hours, webhook secrets, LLM budget.
3. Postgres row-level security as a second isolation layer [K].
4. Partition jobs/outbox by merchant for fairness; per-tenant rate limits.
5. Extract `shipments` and a courier-adapter interface when a second courier appears.
6. Replace role tokens with SSO; map case ownership to the helpdesk's assignee where one exists (Sagepilot exposes ticket assignment [V: [MCP tools](https://docs.sagepilot.ai/mcp/tools.md)]).

---

## 12. Four-stage flow (overview)

```mermaid
sequenceDiagram
  autonumber
  participant C as Courier
  participant S as Supervisor
  participant L as LLM
  participant H as Humans
  Note over C,S: 09:20 delay
  C->>S: E-51 delayed (eta null)
  S->>S: verify, dedupe, store, reduce (order DELAYED)
  S->>S: policy: open case, assign Asha, schedule 10:20
  S->>L: facts packet (async job)
  L-->>S: assessment and draft
  S->>H: notify Asha, queue draft for Dev
  Note over C,S: 09:21 duplicate
  C->>S: E-51 again
  S->>S: receipt only (DUPLICATE), no effects
  Note over S,H: 10:20 silence
  S->>S: clock tick, job due, policy: remind
  S->>H: reminder with digest (Asha), nudge (Dev)
  Note over C,S: 11:00 delivered
  C->>S: E-52 delivered
  S->>S: reduce (DELIVERED), close case, cancel jobs, invalidate draft
  S->>H: closure notice
```

Per-stage tables with inputs, state changes and records: doc 08.

---

## 13. Architecture decision records (short)

| # | Decision | Reason | Revisit when |
|---|---|---|---|
| ADR-1 | Modular monolith, functional core | Testable, 4-hour friendly | Team/scale growth |
| ADR-2 | Event log + projections ("event-sourcing-lite") | Audit, replay, rebuild | Need full ES semantics |
| ADR-3 | DB-backed scheduler, injectable clock | Simulated time, durability, no new infra | Throughput > DB polling; Temporal adoption |
| ADR-4 | LLM outside transactions + version check on commit | Avoid long locks; correctness under change | — |
| ADR-5 | Outbox for every side effect | Atomicity of "decide" and "intend to act" | — |
| ADR-6 | SQLite→Postgres with portable constraints | Zero-setup MVP, real prod path | Immediately in Phase 2 |
| ADR-7 | Single supervisor workflow | Small, mostly deterministic problem | Genuinely independent subtasks emerge |

---

## References

- PostgreSQL docs, explicit locking — https://www.postgresql.org/docs/current/interactive/explicit-locking.html
- Kleppmann, *How to do distributed locking* — https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html
- Temporal SDK overview (timers, workflow-ID uniqueness, signals) — https://github.com/temporalio/sdk-go/blob/v1.21.1/temporal/doc.go
- Anthropic, *Building effective agents* — https://www.anthropic.com/research/building-effective-agents
- LangChain, *How and when to build multi-agent systems* — https://blog.langchain.com/how-and-when-to-build-multi-agent-systems
- Hookdeck, webhook duplicates/ordering guide — https://hookdeck.com/webhooks/stripe/guide-duplicates-ordering-retries-timeouts
- Microservices.io, transactional outbox — https://microservices.io/patterns/data/transactional-outbox · Azure, idempotent consumer (inbox) — https://learn.microsoft.com/en-us/azure/architecture/patterns/idempotent-consumer
- Sagepilot docs — https://docs.sagepilot.ai/api-reference/webhooks/overview.md · https://docs.sagepilot.ai/mcp/tools.md
