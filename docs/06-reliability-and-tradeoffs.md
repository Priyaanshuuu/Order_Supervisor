# 06 — Reliability, Concurrency and Trade-offs

> Evidence labels: **[V]** verified (linked) · **[K]** known engineering knowledge, not re-fetched · **[R]** recommendation · **[A]** assumption · **[U]** unverified.
> Each scenario below states: *problem and why it matters → options → recommended approach → MVP trade-off → production improvement.*

---

## 1. Invariants (what must always be true)

| # | Invariant | Enforced by |
|---|---|---|
| I1 | ≤ 1 active case per order | UNIQUE `active_key` |
| I2 | ≤ 1 owner per case at any instant | Single column + compare-and-swap |
| I3 | A customer message is sent only with an approval bound to its exact `content_hash`, and only if the case is open and facts are current at send time | Approval state machine + send-time check |
| I4 | An effect with a given idempotency key happens at most once | UNIQUE outbox key |
| I5 | A closed case has no pending/running jobs and no unsent drafts | Close command (+ handler re-checks) |
| I6 | Every state change and action has an audit row citing its cause | Executor writes audit in the same transaction |
| I7 | A `DELIVERED` order never regresses silently | Reducer rank rules, new case episode for disputes |
| I8 | Replaying duplicates or any event-log prefix reproduces the same projection | Pure reducer |
| I9 | LLM output reaches a customer only after gates **and** human approval | Gates + approval |
| I10 | A stale actor cannot write | `version` as fencing token |

---

## 2. Mechanisms: what the 4-hour prototype needs vs production

| Mechanism | Protects against | MVP | Production |
|---|---|---|---|
| Idempotency keys / event dedupe | Replays, retries | **Yes** — unique constraints | + `Idempotency-Key` on human APIs; retention policy |
| DB transactions | State/intent split (partial failure) | **Yes** | Same |
| Optimistic locking (`version` CAS) | Concurrent claims, stale writes | **Yes** | Same |
| Unique constraints | Duplicate cases/events/jobs/effects | **Yes** | Same (+ true partial indexes on Postgres) |
| Atomic ownership assignment | Two claimers | **Yes** (one `UPDATE … WHERE version`) | Same |
| Outbox | Lost or duplicated side effects | **Yes** (table + in-process dispatcher) | Worker pool with `SKIP LOCKED` |
| Inbox | Duplicate webhooks | **Yes** | Same |
| Leases + fencing | Zombie workers | Light (job `lease_until` + `attempt`) | Full |
| Pessimistic locks | Per-order event serialization | No — SQLite has one writer | Postgres row locks/advisory locks [V: [PostgreSQL docs](https://www.postgresql.org/docs/current/interactive/explicit-locking.html)] |
| Distributed locks (Redlock-style) | Cross-process exclusion | **No** | Avoid. A lease alone is unsafe for correctness without fencing tokens [V: [Kleppmann](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)] |

**One accountable owner without being restrictive [R].** (1) Ownership is a single nullable column changed by CAS, so "at most one" holds by construction. (2) It is **transferable by anyone with the role** (take-over with a reason), so an unavailable person never blocks the case — there are deliberately *no* human locks or leases. (3) Accountability comes from **deadlines** (acknowledge by T, next update by T), not from locking. Other teammates can read, annotate and take over; they just cannot do so *silently*.

---

## 3. "Why not…?" challenges

| Question | Answer | Trade-off / when it flips |
|---|---|---|
| **Why not build everything with an LLM?** | Idempotency, ownership, timers and audit need determinism; LLM calls are slow, costly, non-repeatable and injectable. | LLM is used where language is the problem (wording, explanation). |
| **Why not a fully deterministic rule engine?** | Rules handle state; they are poor at tone, summarising, and future unstructured inputs (replies, notes, call transcripts). Template fallback exists anyway. | If drafts are always templates, drop the LLM — the architecture still works. |
| **Why not multiple agents?** | One mostly-deterministic workflow; extra agents add coordination and shared-context risk (doc 05). | Flip when subtasks are independent with different tools (voice, courier investigation). |
| **Why not a real voice agent now?** | Telephony, consent, regulation and approval flows would eat the 4 hours and add a dependency the brief doesn't need (doc 07). | Phase 3, behind the same approval gate. |
| **Why an event log, not just latest status?** | Late/duplicate/contradictory events need history to resolve; audit needs "what did we know when". | More tables; mitigated by the projection. |
| **Why separate order state and case state?** | Different lifecycles, owners and cardinality (doc 04 §1). | — |
| **Approval before or after scheduling?** | Approval gates **sending**, not scheduling internal work. Reminders need no approval. A customer message is never sent before approval; approval of a *scheduled* send means "this text, under these facts" and **lapses** if facts change. | Re-approval cost is the price of safety. |

---

## 4. Edge cases — approval and messaging

| # | Problem and why it matters | Options | Recommended | MVP | Production |
|---|---|---|---|---|---|
| 8 | **Approved, then delivered a second later.** Customer gets "delayed" after parcel arrived. | Ignore · send-time check · undo window · compensating message | Transactional relevance check at `QUEUED→SENDING`; if delivery lands after that CAS, propose a *follow-up* draft (needs approval) | Check + race test | Optional 30–60 s undo window; copy that stays true if parcel just arrived |
| 13 | **LLM writes an unsupported delivery promise.** Legal and trust risk. | Prompt only · gates · human only | Deterministic claims gate + banned-phrase list + approval; template fallback (doc 05) | Gates + adversarial tests | Second-pass verifier; monitor edit/reject patterns |
| 15 | **DB updated but send fails.** Intent lost or never retried. | Send inline · outbox | Outbox row committed with approval; retry with exponential backoff + jitter [V: [Stripe](https://stripe.com/blog/idempotency)]; after N tries `SEND_FAILED` + human alert | Mock provider with failure injection | DLQ, alerting, runbook |
| 16 | **Send succeeded, response timed out.** Blind retry duplicates a customer message. | Retry · mark unknown + reconcile | State `SEND_UNKNOWN`; reconcile via provider message id / status webhook / correlation id **before** any retry; else human decides. Use provider idempotency if offered [U — verify per provider] | Simulated | Delivery receipts (Sagepilot documents sent/delivered/read/failed WhatsApp event webhooks [V: [docs](https://docs.sagepilot.ai/api-reference/webhooks/overview.md)]) |
| 24 | **Approval queue stalls** (approver away). Second "nobody follows up". | Auto-send (forbidden) · nudge · escalate | Nudge at the follow-up, escalate to lead/alternate approver after two misses; drafts expire at `valid_until` [A: end of business day]; never auto-send | Nudge + visible age | Delegates, business hours |
| 38 | **Crash between "approved" and "enqueued".** Approved but never sent. | Two steps · one transaction | Approval + outbox insert in one TX | Yes | Same |
| 40 | **Duplicate customer message after retry.** | Idempotency key · reconcile | Key `msg:{id}:v{seq}:send` + reconcile rule above | Yes | Same |
| 41 | **WhatsApp 24-hour rule.** Free-form messages are only allowed within 24 h of the customer's last message; otherwise an approved template is needed [V: [Meta docs](https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/send-messages)]. A proactive delay notice may fall outside the window. | Ignore · window check · template fallback | Record `window_open`; choose free-form vs approved utility template at approval time | Mock flag | Real window tracking + template management |

---

## 5. Edge cases — events and data

| # | Problem and why it matters | Options | Recommended | MVP | Production |
|---|---|---|---|---|---|
| 9 | **Delivered arrives before delayed.** A late "delayed" could reopen a delivered order. | Last-arrival wins · timestamp wins · rank rules | Rank rules R1/R2: delivered applies; late `delayed` stored as `LATE_STALE`; no case. (Pure "newest timestamp wins" still fails on late retries [V: [practitioner write-up](https://medium.com/@findutils/late-retries-and-out-of-order-webhooks-why-newest-timestamp-wins-still-loses-f33647bfe494)].) | Tested | Courier-specific status maps |
| 10 | **Two events, same timestamp.** Non-deterministic outcome. | Arrival order · rank | Tie-break by rank then arrival `seq` | Yes | Same |
| 11 | **ETA missing.** Tempting to invent a date. | Reuse old ETA · estimate · UNKNOWN | `eta_state=UNKNOWN`; copy says "no new date yet"; reminders continue | Yes | Internal-only historical estimate, never customer-facing |
| 12 | **Sources contradict** (OMS "delivered", courier "delayed"). Wrong customer message or wrong closure. | Pick latest · authority matrix · human | Field authority (doc 04 §8); newer-wins only inside the authoritative source; otherwise `CONFLICT` → abstain from customer wording, show both values to a human | Flag + fixture | Reconciliation jobs; when ambiguous, fetch current state from the source API — the standard webhook remedy [V: [Hookdeck guide](https://hookdeck.com/webhooks/stripe/guide-duplicates-ordering-retries-timeouts)] |
| 18 | **Webhook after case closed.** | Reopen · ignore · note | Store; if terminal state and event is older/regressive → `LATE_STALE`; if it contradicts delivery (e.g. `failed_delivery` after delivered) → audit + note to lead; **no silent reopen** | R3 | Dispute workflow (new episode) |
| 19 | **Same `event_id`, different payload.** Courier bug or tampering. | Last wins · first wins · quarantine | First wins; second → `DUPLICATE_CONFLICTING`, quarantined, alert | Receipt outcome | Courier escalation |
| 20 | **New id, same state** (semantic duplicate). | Process · no-op | Reducer `NOOP` (R6): no version bump, no policy run | Yes | Same |
| 21 | **Unknown tracking id** (order feed lagging). | Drop · guess · quarantine | Quarantine; re-match when order feed binds the id; alert if unmatched > 15 min [A] | Re-match on upsert | Sweeper job |
| 22 | **Tracking id changes** (reship). Events for old shipment cause noise. | — | Order feed rebinding supersedes; old-id events become `LATE_STALE`; new delay ⇒ new episode | Documented only | `shipments` table |
| 23 | **Order cancelled or payment not confirmed.** Chasing a non-shipment. | — | Open cases only when payment is CONFIRMED [A]; cancellation closes the case (`CANCELLED_ORDER`) | Payment check | Refund/return flows |
| 29 | **Delivered, but customer says "not received".** | — | New case episode; verify with courier POD | Out of scope | Dispute workflow |
| 39 | **Order feed lags courier** (OMS "shipped", courier "delivered"). | — | Courier authoritative for delivery; flag `SOURCE_LAG`; alert only if it persists | Flag | Sync checks |

---

## 6. Edge cases — ownership, concurrency, scheduling, recovery

| # | Problem and why it matters | Options | Recommended | MVP | Production |
|---|---|---|---|---|---|
| 14 | **Support employee unavailable.** Case stalls behind a person. | Locks/leases on people · deadlines | No human locks. Ack deadline → reminder → escalate to lead; lead reassigns; `on_duty` excluded from auto-assign | Manual reassign + escalation note | Shift calendar |
| 17 | **Agent crashes after assigning an owner.** Half-done state. | Multi-step in memory · atomic | Assignment commits inside TX-A; agent run is a separate durable job; restart resumes; UI shows "analysis pending" | Crash test | Same |
| 25 | **Reminder storm after downtime.** | Fire all · coalesce | One overdue reminder per case on recovery (dedupe key = case + interval index) | Yes | Backpressure, quiet hours |
| 26 | **Reminder fires while owner is working.** Noise. | — | Handler re-reads state; suppress if `last_human_activity_at` within the interval; owner resolved at fire time (late binding) | Yes | Per-person preferences |
| 27 | **Reassigned while old worker/agent still runs.** | Cancel in-process · fence | Capture `case.version`; every write conditional on it; stale writes affect 0 rows [V: [fencing tokens](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)] | Test | Same |
| 28 | **Two simultaneous claims.** | Last-write-wins · CAS | CAS `UPDATE … WHERE version`; loser gets 409 with current owner | Test (parallel) | Presence indicators |
| 30 | **Webhook signature failure / replay of a valid signed payload.** | — | HMAC over raw body; 401 and **no side effects** on failure; valid replays are absorbed by dedupe; timestamp tolerance in production | Yes (negative test) | Secret rotation |
| 33 | **LLM outage or schema failure.** | Fail case · fall back | Template draft flagged `TEMPLATE`; reminders unaffected | Yes | Circuit breaker, provider failover |
| 35 | **Human closes case manually with jobs/drafts pending.** | — | Same `close` command: cancel jobs, invalidate drafts | Yes | Same |
| 37 | **Poison event** (always fails). | Retry forever · dead-letter | Mark `FAILED` after N attempts; visible dead-letter list; manual replay | Status + log | DLQ + alert |
| 42 | **Clock/timezone.** Simulated vs real time; DST; quiet hours. | — | Core never calls `Date.now()`; injected `Clock`; store UTC offset; display merchant timezone | Yes | Business-hours calendar |

---

## 7. Edge cases — security and AI

| # | Problem and why it matters | Recommended | MVP | Production |
|---|---|---|---|---|
| 31 | **Prompt injection via external text** (courier remarks, customer text, notes). OWASP notes injection can ride in any external content the model ingests, incl. tool output and database rows [V: [OWASP LLM01:2026](https://genai.owasp.org/llm2026/llm012026-prompt-injection/)]. | Untrusted text excluded from prompts by default; if included, labelled as data in `untrusted_text`; no side-effecting tools; human approval; adversarial tests | Exclude free text; test with injected remark | Output filtering, red-team suite |
| 34 | **Human acted outside the system** (replied directly on WhatsApp). Duplicate customer contact. | "I contacted the customer" action that logs and cancels pending drafts | Action only | Conversation sync — Sagepilot documents events for new support-agent messages and assignee changes [V: [docs](https://docs.sagepilot.ai/api-reference/webhooks/overview.md)] |
| 36 | **Tenant bleed.** | `merchant_id` in every table, key and query; two-tenant test | Column + one test | Row-level security [K] + per-tenant secrets |

---

## 8. Security, privacy, observability, cost — what matters here

- **Webhook auth:** HMAC-SHA256, raw body, constant-time compare; separate secrets per feed. 
- **RBAC:** `SUPPORT` (claim/note), `LEAD` (reassign), `APPROVER` (approve/reject/edit), `ADMIN`. The approver must be able to differ from the claimer; claim and approve are separate permissions.
- **PII:** customer phone/address appear nowhere in prompts or logs; raw payloads in `events` are the only store, with retention limits; encryption at rest and field-level protection in production [K]. Legal basis, consent and retention duties under India's data-protection law and telecom rules **need legal review** [U — not verified in this pass].
- **Audit:** append-only; human actions attributed; export per case.
- **Observability:** structured logs with `correlation_id`; metrics for duplicates, job lag, pending-approval age, fallbacks, LLM cost, outbox failures; alerts on dead letters and stalled approvals.
- **Rate limits & cost:** per-merchant webhook and LLM budgets; LLM only on `facts_hash` change; reminders never call the LLM.

---

## 9. MVP vs production at a glance

| Area | MVP | Production |
|---|---|---|
| Store | SQLite, constraints + CAS | Postgres, row locks, RLS |
| Scheduler | Jobs table + tick, injected clock | pg-boss/Graphile or Temporal |
| Sends | Mock provider, outbox | Real BSP, receipts, templates, windows |
| Auth | HMAC + role tokens | SSO, secret rotation |
| Conflicts | Flag + abstain | Reconciliation jobs, source polling |
| Observability | Logs + audit | OTel, dashboards, alerts |
| AI safety | Gates + adversarial tests | Verifier model, red-team, shadow mode |

---

## 10. Verification backlog (claims marked [K]/[U] above)

1. BullMQ delay/dedup behaviour with a simulated clock.
2. Prisma specifics: unique-violation handling, `updateMany` row counts for CAS, JSON/enum support on SQLite, partial-index workaround.
3. SQLite concurrency: WAL mode, busy timeout, immediate transactions.
4. Structured-output feature set of the chosen LLM provider.
5. WhatsApp provider/BSP: idempotency or correlation fields on send, status-webhook shape.
6. Data-protection and telecom-consent obligations (legal review).
7. *Moffatt v. Air Canada* citation details.
8. Stripe's own docs wording (this pass relied on secondary guides for webhook ordering/duplication).

---

## References

- Stripe, idempotency — https://stripe.com/blog/idempotency
- Hookdeck, webhook duplicates/ordering — https://hookdeck.com/webhooks/stripe/guide-duplicates-ordering-retries-timeouts
- Late retries/out-of-order write-up — https://medium.com/@findutils/late-retries-and-out-of-order-webhooks-why-newest-timestamp-wins-still-loses-f33647bfe494
- PostgreSQL explicit locking — https://www.postgresql.org/docs/current/interactive/explicit-locking.html
- Kleppmann, distributed locking — https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html
- Meta, WhatsApp send messages / service windows — https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/send-messages
- OWASP LLM01 — https://genai.owasp.org/llm2026/llm012026-prompt-injection/
- Sagepilot webhook docs — https://docs.sagepilot.ai/api-reference/webhooks/overview.md
