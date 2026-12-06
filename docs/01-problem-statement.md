# 01 — Problem Statement

> **Evidence labels used in every file:** **[V]** verified in this research pass (source linked) · **[K]** established engineering knowledge, *not* re-fetched in this pass (verify before quoting) · **[R]** my recommendation · **[A]** assumption · **[U]** unverified / unknown.
> Research date: 5 Dec 2026. Source list for this file is at the bottom.

---

## 1. The merchant problem (as given)

A retail merchant gets WhatsApp complaints when parcels are late. Three things go wrong:

1. Two support teammates unknowingly investigate or reply to the **same order**.
2. Both assume the other is handling it, so **nobody follows up**.
3. Courier updates arrive **duplicated** and often **without a revised delivery date**.

Constraints: one order feed, one courier feed, support can take over, the merchant **approves every customer-facing message**, and everything must leave a **trace of inputs, decisions and actions**. The merchant wants this handled *before customers have to chase*.

Supplied test (order `SP-1042`, tracking `TR-77`, payment confirmed):

| Sim. time | Input | Required outcome |
|---|---|---|
| 09:20 | `E-51` delayed, `revised_eta: null` | Case opened, one owner, draft prepared for approval |
| 09:21 | `E-51` replayed | No duplicate action, message or handoff |
| 10:20 | silence (clock advance only) | Unresolved order gets attention; team can see what already happened |
| 11:00 | `E-52` delivered | Order/case closed, reminders cancelled, stale unsent message invalidated |

Deliverable: runnable repo, setup steps, one-command replay, short merchant recap (≤ 4 h of build time).

---

## 2. Root causes

| Symptom | Root cause | Design consequence |
|---|---|---|
| Duplicate investigation | Ownership is *implicit* (whoever opens the WhatsApp thread first). No shared object says "this is being handled", and nothing is visible at pick-up time. | One **support case** per order exception with a single, visible, atomically assigned owner. |
| "I thought you had it" | Diffusion of responsibility + **no clock**: humans are the timer. | The *system* owns deadlines: a "next update due" on the case and reminders addressed to the **named** owner; escalation if the owner is silent. |
| Duplicate courier events | Webhooks are at-least-once; retries and replays are normal operation [V: [Stripe idempotency](https://stripe.com/blog/idempotency), [webhook guide](https://hookdeck.com/webhooks/stripe/guide-duplicates-ordering-retries-timeouts)]. | Idempotency at three layers: delivery/inbox, state change, side effect (→ doc 04). |
| No revised ETA | The courier may genuinely not know. `null` means *unknown*, not *on time*. | Model "unknown" explicitly. Never invent a date. Message copy must be able to say "no new date yet". |
| Customers chase | No proactive update; approval adds latency of its own. | Draft is prepared at detection time; the **approval queue has its own owner and reminder** (approval is a second "nobody follows up" trap). |
| Weak trace | Facts live in WhatsApp, a courier portal and people's heads. | Append-only audit of inputs, decisions and actions. |

---

## 3. Business impact

Qualitative (no invented figures): wasted duplicate effort; silent failures where nobody acted; customer anxiety and repeat contacts; delayed-order visibility depends on individual diligence; no evidence for disputes. Sagepilot's own marketing frames the target outcome as problems "fixed before customers ask" with late shipments chased and customers told first [V: [sagepilot.ai](https://www.sagepilot.ai/)] — a useful benchmark for tone and ambition. **Baselines must be measured, not assumed** (§9).

---

## 4. Functional requirements

Priority: **M** = must (assignment), **S** = should, **C** = could.

| ID | Requirement | Pri |
|---|---|---|
| FR-1 | Ingest order feed and courier webhooks; authenticate; validate; persist raw payload **before** acknowledging. | M |
| FR-2 | Match courier events to orders by `tracking_id`; unmatched events are quarantined and re-matched when the order feed catches up. | M |
| FR-3 | Deduplicate by source event id. Every delivery attempt is recorded; only the first creates domain effects. | M |
| FR-4 | Maintain canonical order state as a projection of events, with per-field provenance. | M |
| FR-5 | Detect delay exceptions; treat missing/`null` ETA as **UNKNOWN**. | M |
| FR-6 | At most one active case per order; atomic single owner; claim / take over / reassign with attribution and reason. | M |
| FR-7 | Scheduled follow-ups driven by a **simulated clock**, independent of new webhooks. | M |
| FR-8 | Reminders go to the named owner (and to the approver when a draft awaits approval) with a digest of prior activity; never duplicated. | M |
| FR-9 | Operational report per exception (order, status, courier info, timeline, sources, known/unknown/conflicting, conclusion + reasoning, owner, actions taken/pending, next action, next follow-up, draft awaiting approval). | M |
| FR-10 | Customer message drafts grounded in facts; **never auto-sent**; approve / reject / edit by merchant approver. | M |
| FR-11 | Approval binds to exact text + fact snapshot; stale drafts are invalidated; sends re-check relevance. | M |
| FR-12 | Delivered event closes the case, cancels pending jobs, invalidates unsent drafts. | M |
| FR-13 | Out-of-order / late events resolved deterministically (e.g. delivered is sticky). | M |
| FR-14 | Audit trail of inputs, decisions, actions and human operations, queryable by case/order. | M |
| FR-15 | One-command, self-checking replay of SP-1042. | M |
| FR-16 | Short non-technical merchant recap. | M |
| FR-17 | Minimal UI: case list/detail + approval queue (otherwise REST + CLI). | S |
| FR-18 | Surface source conflicts to humans with both values and timestamps. | S |

---

## 5. Non-functional requirements

| Area | Requirement |
|---|---|
| Correctness | No duplicate *effects* (cases, owners, messages, sends) under replay, concurrency and crash/restart. "Exactly-once effects" is achieved by at-least-once delivery + idempotent handling [R]. |
| Durability | State and pending jobs survive process restart; no in-memory-only timers. |
| Latency | Webhook ack after durable write, no LLM in the request path [A: < 1 s]. |
| Determinism | Replay produces identical state and audit (LLM output pinned/fixture-able for tests). |
| Auditability | Append-only trace; each decision links to its input event and basis state version. |
| Security | Signed webhooks, role-based actions, tenant column on every table, untrusted-text handling for LLM prompts (→ doc 06). |
| Privacy | Minimise PII in prompts/logs; retention policy; legal review of consent and data-protection duties before production [U]. |
| Cost | LLM calls only when the fact snapshot changes; template fallback; per-merchant budget (→ doc 05). |
| Portability | Domain core independent of framework/DB so it can move SQLite→Postgres and single→multi-tenant. |
| Testability | Pure policy functions, injectable clock, golden replay. |

---

## 6. Stakeholders

| Stakeholder | Interest | Role in system |
|---|---|---|
| Merchant owner / ops lead | Fewer chasers, no embarrassing messages | **Approver**; sets policy (intervals, tone) |
| Support teammates | Know what is mine and what is done | **Case owners**; can take over |
| Support lead | Nothing falls through | Receives escalations; reassigns |
| Customer | Honest, timely update | Recipient of approved messages only |
| Courier | — | Source of shipment events |
| Sagepilot implementer/operator | Debuggable, safe pilot | Audit/trace consumer |
| Assignment reviewers | Sound engineering within 4 h | Judge correctness, clarity, judgment on scope |

---

## 7. Pilot scope

**In:** single merchant (tenant column kept), one order feed, one courier feed, simulated clock, owner assignment/claim/take-over, scheduled follow-ups, deterministic reducer + policy, LLM for message draft and report narrative (with template fallback), approval workflow with mock WhatsApp sender, audit log, replay + tests, recap.
**Out:** any automatic customer send, real WhatsApp/telephony, multi-courier, voice, refunds/reships, auth beyond role stubs, analytics dashboards.

---

## 8. Assumptions (to state in the README)

| # | Assumption | How it could be wrong |
|---|---|---|
| A-1 | Courier `event_id` is unique per courier and stable across retries (the brief replays `E-51`). | Some couriers omit ids; fall back to a hash of `(tracking_id, status, occurred_at, eta)`. |
| A-2 | Payload has no source timestamp (none in the brief) → `occurred_at` is null and the simulated clock supplies `received_at`. | Real feeds usually carry one; reducer already prefers it. |
| A-3 | One tracking id ↔ one order in the pilot. | Split shipments/reships need a `shipments` table (Phase 2). |
| A-4 | Merchant timezone Asia/Kolkata; displayed times are IST. | Configurable per merchant. |
| A-5 | A roster of ≥ 2 support teammates and one approver exists (seed data: Asha, Ravi, Dev, Meera). | Real roster from merchant. |
| A-6 | Follow-up interval 60 min; escalate after two unanswered reminders. | Merchant policy. |
| A-7 | "Delayed" from the courier is sufficient to open a case; ETA null is allowed. | Merchant may want a grace period. |
| A-8 | Customer already messaged the merchant on WhatsApp or will be messaged inside a valid service window; template rules matter in production [V: [Meta docs](https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/send-messages)]. | See doc 06. |

Questions worth asking Sagepilot before building (low cost, high signal): *Is a UI expected or are API + CLI enough? Is the LLM provider prescribed? Should the support team be simulated or is there a roster file? Is the 10:20 check expected to be a reminder, an escalation, or both?*

---

## 9. Success metrics

| Metric | Definition | Baseline method | Pilot target [A] |
|---|---|---|---|
| Customer chasers per delayed order | Inbound "where is my order" messages before first merchant update | Count in 2 weeks of historical WhatsApp threads | Down vs baseline |
| Time to first owner | Delay detected → named owner | Case timestamps | < 1 min (automatic) |
| Time to first approved customer update | Delay detected → message sent | Approval + send timestamps | Track; set target after baseline |
| Duplicate-handling incidents | Orders touched by ≥ 2 humans without a recorded handover | Audit + support review | 0 |
| Unowned/overdue cases | Cases with no ack by deadline | Case table | Trending to 0 |
| Duplicate side effects | Extra cases/messages/sends from replays | Invariant checks | **0 (hard)** |
| Unapproved sends | Customer messages without approval record | Outbox vs approvals | **0 (hard)** |
| Draft acceptance | Approved unchanged / edited / rejected | Approval records | Track; investigate rejections |
| LLM cost per case | Tokens × price per case | `agent_runs` | Under merchant budget |

---

## 10. Deferred features

Voice calls (courier/customer/staff), real WhatsApp/BSP integration and delivery receipts, multi-courier normalisation, multi-shipment orders, historical delay prediction, refunds/reships, merchant UI polish, SSO, per-merchant policy editor, analytics, auto-send for low-risk templates *after* merchant opt-in.

---

## 11. Quick acceptance snapshot (full detail: doc 08)

After replay: 4 delivery receipts (3 accepted, 1 duplicate) · 1 case, 1 owner assignment · **0 handoffs** · 1 draft, **0 sent**, final state `INVALIDATED` · follow-up job #1 done, #2 cancelled · order `DELIVERED`, case `CLOSED` · audit contains input → decision → action for each stage.

The plain-language merchant recap that accompanies the submission is doc 10 (FR-16).

---

## References

- Sagepilot public site — https://www.sagepilot.ai/ (accessed 5 Dec 2026)
- Stripe, *Designing robust and predictable APIs with idempotency* — https://stripe.com/blog/idempotency
- Hookdeck, *Stripe webhooks: duplicates, ordering, retries, timeouts* — https://hookdeck.com/webhooks/stripe/guide-duplicates-ordering-retries-timeouts
- Meta, WhatsApp Business Platform — send messages / service windows — https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/send-messages
