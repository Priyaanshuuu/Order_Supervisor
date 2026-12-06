# 04 — Data Model and Event Lifecycle

> Evidence labels: **[V]** verified (linked) · **[K]** known engineering knowledge, not re-fetched · **[R]** recommendation · **[A]** assumption · **[U]** unverified.
> SQL/schema snippets are *design artifacts* (constraints and queries that matter for correctness), not application code.

---

## 1. Modelling stance

Three kinds of records, kept apart on purpose:

| Kind | Examples | Mutability | Why separate |
|---|---|---|---|
| **Inputs / facts** | `ingest_receipts`, `events` | Append-only | Replay, audit, rebuild |
| **Derived state** | `orders` (projection) | Rebuilt by the reducer | "What the world looks like" |
| **Commitments / work** | `support_cases`, `customer_messages`, `scheduled_jobs`, `outbox` | Mutable via state machines | "What we are doing about it" |

This is *event-sourcing-lite* [R]: the event log is the source for order state, but case/message state is ordinary mutable state with an audit trail. Full event sourcing (every aggregate rebuilt from events) is not justified for a pilot [K].

**Why order state and case state are separate:** different lifecycles (an order can be delayed with no case yet; a case can outlive delivery if the customer disputes it), different owners (world vs people), different cardinality (one order, several case "episodes" over time).

---

## 2. Entity catalogue

| Table | Purpose | Key columns | Constraints / indexes |
|---|---|---|---|
| `merchants` | Tenant | `id`, `name`, `timezone`, `config_json` (interval, thresholds, tone) | — |
| `actors` | Humans & system identities | `id`, `merchant_id`, `name`, `role` (SUPPORT/LEAD/APPROVER/ADMIN), `on_duty` | — |
| `ingest_receipts` | **Every** delivery attempt | `id`, `merchant_id`, `source`, `claimed_event_id`, `payload_hash`, `received_at`, `signature_ok`, `outcome`, `event_id?`, `http_status` | idx `(merchant_id, claimed_event_id)` |
| `events` | Immutable inputs | `id`, `merchant_id`, `seq` (autoinc), `source`, `kind`, `dedupe_key`, `entity_key`, `payload_json`, `payload_hash`, `occurred_at?`, `received_at`, `status`, `order_id?`, `applied_order_version?` | **UNIQUE `(merchant_id, dedupe_key)`** |
| `orders` | Canonical projection | `id`, `merchant_id`, `external_order_id`, `tracking_id?`, `payment_status`, `lifecycle`, `exception`, `eta_state`, `eta?`, `last_courier_event_id?`, `last_courier_at?`, `provenance_json`, `version`, `closed_at?` | UNIQUE `(merchant_id, external_order_id)`; UNIQUE `(merchant_id, tracking_id)` |
| `support_cases` | Work item with owner | `id`, `merchant_id`, `order_id`, `episode`, `active_key?`, `status`, `ownership`, `owner_id?`, `owner_since?`, `acked_at?`, `escalation_level`, `next_due_at?`, `wait_reason`, `opened_by_event_id`, `close_reason?`, `version` | **UNIQUE `active_key`** (nullable); UNIQUE `(order_id, episode)` |
| `customer_messages` | Drafts + approval record | `id`, `case_id`, `seq`, `status`, `body`, `generated_by`, `agent_run_id?`, `basis_order_version`, `facts_hash`, `content_hash`, `approved_by?`, `approved_at?`, `invalidated_reason?`, `supersedes_id?`, `provider_message_id?`, `pending_key?`, `version` | UNIQUE `(case_id, seq)`; **UNIQUE `pending_key`** (≤ 1 pending draft per case) |
| `scheduled_jobs` | Timers | `id`, `merchant_id`, `case_id`, `kind`, `run_at`, `dedupe_key`, `status`, `attempt`, `lease_until?`, `cancel_reason?` | **UNIQUE `dedupe_key`**; idx `(status, run_at)` |
| `outbox` | Side effects | `id`, `merchant_id`, `kind`, `idempotency_key`, `payload_json`, `status`, `attempts`, `next_attempt_at`, `provider_ref?`, `last_error?` | **UNIQUE `idempotency_key`** |
| `agent_runs` | LLM calls (cost + evidence) | `id`, `case_id`, `trigger_key`, `basis_order_version`, `facts_hash`, `model`, `prompt_version`, `tokens_in/out`, `latency_ms`, `output_json`, `gate_result`, `status` | UNIQUE `(case_id, trigger_key)` |
| `case_notes` | Internal notes & reminders | `id`, `case_id`, `kind` (REPORT/REMINDER/HUMAN/SYSTEM), `author`, `body`, `created_at` | — |
| `audit_log` | Trace | see §10 | append-only |

```mermaid
erDiagram
  MERCHANT ||--o{ ACTOR : employs
  MERCHANT ||--o{ ORDER : owns
  ORDER ||--o{ EVENT : "projected from"
  ORDER ||--o{ SUPPORT_CASE : "has episodes"
  SUPPORT_CASE }o--o| ACTOR : "owned by"
  SUPPORT_CASE ||--o{ CUSTOMER_MESSAGE : drafts
  SUPPORT_CASE ||--o{ SCHEDULED_JOB : schedules
  SUPPORT_CASE ||--o{ CASE_NOTE : records
  SUPPORT_CASE ||--o{ AGENT_RUN : triggers
  CUSTOMER_MESSAGE ||--o| OUTBOX : "sent via"
  INGEST_RECEIPT }o--o| EVENT : "may create"
  EVENT ||--o{ AUDIT_LOG : "cited by"
```

---

## 3. Event lifecycle (what happens to one delivery)

```mermaid
flowchart LR
  A["Delivery"] --> B{"Signature + schema ok?"}
  B -- no --> R1["Receipt REJECTED, 4xx"]
  B -- yes --> C{"dedupe_key seen?"}
  C -- same hash --> R2["Receipt DUPLICATE_IDENTICAL, 200"]
  C -- different hash --> R3["Receipt DUPLICATE_CONFLICTING, quarantine, alert, 200"]
  C -- new --> D{"Tracking id matches an order?"}
  D -- no --> R4["Event QUARANTINED (unmatched), 200"]
  D -- yes --> E["Reduce"]
  E --> F{"Material change?"}
  F -- no --> R5["Event NOOP, audit only"]
  F -- yes --> G["Policy, commands, commit"]
```

`dedupe_key` = `"{source}:{provider}:{event_id}"` (e.g. `courier:default:E-51`). If a feed has no ids [A-1 fails], fall back to `sha256(tracking_id|status|occurred_at|eta)`.

---

## 4. Order state machine

Two orthogonal fields: **lifecycle** (monotonic progress) and **exception** (overlay).

```mermaid
stateDiagram-v2
  [*] --> CREATED
  CREATED --> SHIPPED: tracking_id assigned
  SHIPPED --> IN_TRANSIT: in_transit
  IN_TRANSIT --> OUT_FOR_DELIVERY: out_for_delivery
  SHIPPED --> DELIVERED: delivered
  IN_TRANSIT --> DELIVERED: delivered
  OUT_FOR_DELIVERY --> DELIVERED: delivered
  SHIPPED --> RETURNED: return_to_origin
  IN_TRANSIT --> RETURNED: return_to_origin
  CREATED --> CANCELLED: order feed
  SHIPPED --> CANCELLED: order feed
  IN_TRANSIT --> CANCELLED: order feed
  DELIVERED --> [*]
  RETURNED --> [*]
  CANCELLED --> [*]
```

| Field | Values | Set by | Cleared by |
|---|---|---|---|
| `lifecycle` rank | CREATED 0 · SHIPPED 1 · IN_TRANSIT 2 · OUT_FOR_DELIVERY 3 · RETURNED 8 · DELIVERED/CANCELLED 9 | Order feed (CREATED/SHIPPED/CANCELLED), courier (rest) | never regresses |
| `exception` | NONE · DELAYED · FAILED_DELIVERY | Courier `delayed` / `failed_delivery` | Later normal-progress or terminal event |
| `eta_state` | UNKNOWN · KNOWN | Courier `revised_eta` null/absent → UNKNOWN; valid date → KNOWN | New event |

The status vocabulary mirrors what Sagepilot's docs list for its ClickPost courier integration (picked up, in transit, out for delivery, delivered, failed delivery, delayed, return-to-origin…) [V: [docs](https://docs.sagepilot.ai/api-reference/webhooks/overview.md)], so the mapping table is realistic.

**Reducer rules (deterministic, pure):**

| # | Rule | Effect |
|---|---|---|
| R1 | Sort key = `(occurred_at ?? received_at, rank, seq)`. An event with a key **lower** than the current `last_courier_key` is *late*: recorded, audited `LATE_STALE`, does not regress state. | Out-of-order safety |
| R2 | A late event with a strictly higher lifecycle rank still applies (e.g. `delivered` arriving before an older `delayed`). | Delivered-before-delayed handled |
| R3 | `DELIVERED` is sticky. Only an explicit correction (human "customer disputes delivery", or courier reversal) opens a **new case episode**; it does not rewrite history. | No zombie reopen |
| R4 | Equal timestamps: tie-break by rank, then arrival `seq`. | Deterministic |
| R5 | `revised_eta` null ⇒ `UNKNOWN`. A newer null after a known ETA ⇒ ETA retracted: keep old value in provenance, flag `ETA_RETRACTED`. Never fabricate or reuse an old ETA silently. | Missing-ETA safety |
| R6 | If `(lifecycle, exception, eta_state, eta)` is unchanged ⇒ event is `NOOP`: no version bump, no policy run. | Semantic-duplicate protection |
| R7 | Unknown `tracking_id` ⇒ `QUARANTINED`; re-evaluated when an order-feed event binds that id. | Orphan handling |
| R8 | Commercial fields (`payment_status`, cancellation) come only from the order feed with their own sort key. | Source authority (§8) |

---

## 5. Support-case state machine

```mermaid
stateDiagram-v2
  [*] --> OPEN_UNASSIGNED: opened by policy
  OPEN_UNASSIGNED --> OPEN_ASSIGNED: assign (roster policy or claim)
  OPEN_ASSIGNED --> OPEN_ACKNOWLEDGED: owner acknowledges or acts
  OPEN_ASSIGNED --> OPEN_ASSIGNED: reassign or escalate
  OPEN_ACKNOWLEDGED --> OPEN_ASSIGNED: reassign (new owner must ack)
  OPEN_ACKNOWLEDGED --> OPEN_ACKNOWLEDGED: reminder or note
  OPEN_UNASSIGNED --> CLOSED: delivered or cancelled
  OPEN_ASSIGNED --> CLOSED: delivered, cancelled or manual
  OPEN_ACKNOWLEDGED --> CLOSED: delivered, cancelled or manual
  CLOSED --> [*]
```

`CLOSED` is terminal. A dispute after delivery creates **episode 2** (`previous_case_id`), preserving history and satisfying the one-active-case constraint.

**Handoff definition [R].** A **handoff** is any change of owner while the case is **open** — a claim, a take-over, or a reassign, i.e. every ownership transition that occurs *after* the initial policy assignment. The initial assignment made when the case opens (`OPEN_UNASSIGNED → OPEN_ASSIGNED`) is **not** a handoff. Escalations (lead notified, `escalation_level++`) are tracked separately and do **not** count as handoffs, because the owner does not change. The replay reports a single **handoff count** per case; the base SP-1042 flow is expected to be **0** (one owner throughout), and the take-over test T-16 is expected to raise it to **1** (doc 08).

| Transition | Guard (checked in the same UPDATE) | Actor | Side effects |
|---|---|---|---|
| open | no row with same `active_key` | policy | audit, assign, schedule `FOLLOW_UP`, request agent run |
| assign/claim | `status='OPEN' AND version=:v` | policy / human | notify old & new owner; reminders late-bind to current owner |
| acknowledge | caller is current owner | owner | `acked_at`, resets escalation clock |
| escalate | missed-reminder count ≥ threshold | scheduler | notify lead; `escalation_level++`; owner unchanged |
| close | `status='OPEN'` | policy/human | cancel jobs, invalidate unsent drafts, final report |

---

## 6. Message and approval lifecycle

```mermaid
stateDiagram-v2
  [*] --> PENDING_APPROVAL: draft passes gate
  PENDING_APPROVAL --> APPROVED: approver approves (hash + facts match)
  PENDING_APPROVAL --> REJECTED: approver rejects
  PENDING_APPROVAL --> SUPERSEDED: edited or newer facts
  PENDING_APPROVAL --> INVALIDATED: case closed or facts changed
  APPROVED --> QUEUED: outbox row inserted (same transaction)
  QUEUED --> INVALIDATED: relevance check fails before send
  QUEUED --> SENDING: dispatcher claims
  SENDING --> SENT: provider accepts
  SENDING --> SEND_UNKNOWN: timeout or ambiguous
  SENDING --> SEND_FAILED: definitive failure
  SEND_UNKNOWN --> SENT: reconciled by receipt
  SEND_UNKNOWN --> SEND_FAILED: not found, human decides
  REJECTED --> [*]
  SUPERSEDED --> [*]
  INVALIDATED --> [*]
  SENT --> [*]
  SEND_FAILED --> [*]
```

Binding fields: `content_hash` (exact text) and `facts_hash` (canonical JSON of facts the text depends on: lifecycle, exception, eta_state/eta, payment, tracking presence — **not** timestamps or duplicates). Edits create a new `seq` (old one `SUPERSEDED`). Approval writes `approved_by/at` plus an audit entry; it never edits text in place.

---

## 7. Job / reminder lifecycle

```mermaid
stateDiagram-v2
  [*] --> PENDING: scheduled (dedupe_key)
  PENDING --> RUNNING: tick claims, attempt++
  RUNNING --> DONE: handler completes with same attempt
  RUNNING --> PENDING: lease expired or retry with backoff
  RUNNING --> FAILED: max attempts
  PENDING --> CANCELLED: case closed or superseded
  DONE --> [*]
  FAILED --> [*]
  CANCELLED --> [*]
```

Job kinds: `AGENT_RUN`, `FOLLOW_UP`, `ESCALATE_CHECK`. `dedupe_key` examples: `followup:C-0001:1`, `agentrun:C-0001:ordv2`. A job handler **re-reads** case/order state; it never trusts the state at schedule time.

**Reminder & approval timeline (defaults [A]):** draft created at T0 → follow-up at T0+60 min reminds the *owner* (if unacknowledged or idle) and nudges the *approver* (if the draft is still pending) → second miss at T0+120 min escalates to the lead → each reminder schedules the next only if the case is still open. Delivered/closed ⇒ all cancelled.

---

## 8. Source provenance and authority

### 8.1 Field-level authority matrix

| Field | Authoritative source | Other sources | On disagreement |
|---|---|---|---|
| `payment_status` | Order feed | — | Courier ignored |
| Order identity, customer contact | Order feed | — | Quarantine + alert |
| `tracking_id` binding | Order feed (which AWB belongs to this order) | Courier (confirms it exists) | Unknown id ⇒ quarantine; never auto-bind by guess |
| Shipment movement, delivery | **Courier** | OMS mirror (may lag) | Courier wins if newer; OMS-newer-and-contradictory ⇒ `CONFLICT` flag |
| Revised ETA | **Courier only** | Historical patterns (Phase 3, advisory, never customer-facing) | LLM never supplies a date |
| Cancellation / refund | Order feed | — | Close/re-route case |
| Case ownership | Case table (this system) | Helpdesk assignee (future mirror) | Ours wins, sync outward |
| Customer-reported facts | Lowest authority — treated as **claims** | — | Create verification task; do not change shipment state |

### 8.2 Provenance on the projection

```json
{
  "lifecycle":      {"value": "SHIPPED", "source": "order_feed", "event_id": "O-1", "occurred_at": null, "received_at": "2026-01-12T09:00:00+05:30"},
  "exception":      {"value": "DELAYED",  "source": "courier",    "event_id": "E-51", "occurred_at": null, "received_at": "2026-01-12T09:20:00+05:30", "timestamp_basis": "received"},
  "eta":            {"state": "UNKNOWN",  "value": null, "source": "courier", "event_id": "E-51"},
  "payment_status": {"value": "CONFIRMED","source": "order_feed", "event_id": "O-1"}
}
```

### 8.3 Times, staleness and conflict

- Store **`occurred_at`** (source clock, nullable) and **`received_at`** (our clock; the simulated clock in replay) plus `applied_at`. The brief's payload has no source timestamp, so `timestamp_basis: "received"` is recorded explicitly.
- **Staleness is computed, not stored as a fact:** `now − last_courier_at` vs thresholds → `data_freshness: FRESH | AGING | STALE`. STALE triggers a *verification action* ("check tracking / contact courier"), never a state change.
- **Conflict** = two authoritative-for-the-same-field sources disagree and neither is demonstrably newer. Output: `conflicts[]` with both values and times; the agent **abstains** from customer-facing wording that depends on the field and recommends human investigation (doc 05).
- **Confidence scores** are useful only for fuzzy inputs (free-text classification, future fuzzy matching); never for dedupe, state transitions or gating on an LLM's self-rating (doc 05).

---

## 9. Idempotency strategy — four layers

| Layer | Question answered | Mechanism | Key |
|---|---|---|---|
| 1. Delivery / inbox | Have we seen this event? | UNIQUE constraint on insert | `(merchant_id, dedupe_key)` |
| 2. State change | Did it change anything? | Pure reducer + `NOOP` detection + CAS on `orders.version` | `(lifecycle, exception, eta)` |
| 3. Decision | Has this decision already produced its commands? | Case `active_key`, job `dedupe_key`, `agent_runs(case_id, trigger_key)` | natural keys |
| 4. Side effect | Has this effect already happened? | Outbox row per effect | `idempotency_key` (e.g. `msg:{id}:v{seq}:send`) |

The inbox/outbox idempotent-consumer pairing is the standard pattern for at-least-once delivery [V: [Azure idempotent consumer](https://learn.microsoft.com/en-us/azure/architecture/patterns/idempotent-consumer), [transactional outbox](https://microservices.io/patterns/data/transactional-outbox)]; Stripe's account of idempotency keys explains why retries then become safe [V: [Stripe](https://stripe.com/blog/idempotency)].

```sql
-- L1: duplicate delivery -> unique violation -> record receipt only
INSERT INTO events (merchant_id, dedupe_key, source, kind, payload_json, payload_hash, received_at, ...)
VALUES (:m, 'courier:default:E-51', 'COURIER', 'courier.status', :json, :hash, :now, ...);

-- L2: optimistic concurrency on the projection (0 rows => re-read, re-reduce)
UPDATE orders SET lifecycle=:l, exception=:e, eta_state=:s, eta=:eta,
       provenance_json=:p, version=version+1
 WHERE id=:id AND version=:expected;

-- L3: one active case per order. active_key = 'm_demo:SP-1042' while OPEN, NULL once CLOSED.
-- NULLs are distinct in unique indexes (Postgres, SQLite), so closed cases never collide. [K]
INSERT INTO support_cases (..., active_key) VALUES (..., 'm_demo:SP-1042');

-- Atomic claim / take-over (CAS). rows=1 -> you own it. rows=0 -> 409 with current owner.
UPDATE support_cases
   SET owner_id=:me, owner_since=:now, ownership='ACKNOWLEDGED', version=version+1
 WHERE id=:case AND status='OPEN' AND version=:expected_version;

-- L4: one outbox row per effect
INSERT INTO outbox (idempotency_key, kind, payload_json, status) VALUES ('msg:m1:v1:send', 'SEND_CUSTOMER_MESSAGE', :json, 'PENDING');
```

`case.version` doubles as a **fencing token**: an agent run, job or human UI captures it when it starts, and any write it later makes is conditional on it — a stale actor's write affects 0 rows [V: [Kleppmann on fencing tokens](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)].

---

## 10. Audit history

One append-only table; every row answers *who/what did what, why, caused by which input, against which state version*.

```json
{
  "seq": 14,
  "at": "2026-01-12T09:20:00+05:30",
  "merchant_id": "m_demo",
  "kind": "DECISION",
  "actor": {"type": "SYSTEM", "id": "policy:v1"},
  "subject": {"order": "SP-1042", "case": "C-0001"},
  "summary": "Open case: courier delay, ETA unknown",
  "details": {"rule": "R-OPEN-01", "basis_order_version": 2},
  "caused_by": {"event_id": "ev_2"},
  "correlation_id": "corr_ev_2"
}
```

| `kind` | Examples |
|---|---|
| `INPUT` | delivery received; duplicate ignored; event quarantined |
| `STATE_CHANGE` | order DELAYED→DELIVERED; case OPEN→CLOSED |
| `DECISION` | policy rule fired; agent recommendation + gate result; abstention |
| `ACTION` | case opened; owner assigned; job scheduled/cancelled; message queued/sent/invalidated |
| `HUMAN` | claim, acknowledge, reassign, note, approve, reject, edit |

Immutability: no UPDATE/DELETE (a trigger enforces it [K]); hash-chaining is a Phase-2 tamper-evidence option. Raw payloads in `events` may contain PII: redact in logs, apply retention (doc 06).

---

## References

- Azure Architecture Center, Idempotent Consumer — https://learn.microsoft.com/en-us/azure/architecture/patterns/idempotent-consumer
- Microservices.io, Transactional outbox — https://microservices.io/patterns/data/transactional-outbox
- Stripe, idempotency — https://stripe.com/blog/idempotency
- Kleppmann, distributed locking and fencing — https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html
- Sagepilot docs (courier status vocabulary via ClickPost) — https://docs.sagepilot.ai/api-reference/webhooks/overview.md
