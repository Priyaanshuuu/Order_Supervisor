# 02 — Product Approach: the Order Operations Supervisor

> Evidence labels: **[V]** verified (linked) · **[K]** known engineering knowledge, not re-fetched · **[R]** recommendation · **[A]** assumption · **[U]** unverified.

---

## 1. Vision

An **Order Operations Supervisor** sits between the merchant's order feed, the courier feed and the support team. It does not wait to be asked. It watches events and the clock, keeps one reliable picture of each order, makes sure exactly one human is accountable for each problem, and prepares everything a human needs to act: a report, a reminder, and a draft message. The merchant keeps the last word on anything a customer sees.

A chatbot answers questions. A supervisor **notices things and makes sure someone deals with them**.

---

## 2. Three layers, and who wins a disagreement

```mermaid
flowchart LR
  subgraph H["Human control layer"]
    H1["Approve / edit / reject message"]
    H2["Claim / take over / reassign"]
    H3["Override recommendation"]
  end
  subgraph O["Operations layer (deterministic, authoritative)"]
    O1["Inbox + dedupe"]
    O2["Order state + case state + ownership"]
    O3["Timers, outbox, audit"]
  end
  subgraph I["Intelligence layer (advisory)"]
    I1["Facts packet"]
    I2["Assessment, draft, narrative"]
  end
  O1 --> O2
  O2 --> I1 --> I2 --> O2
  O2 --> H1
  H1 --> O3
  H2 --> O2
  H3 --> O2
```

| Layer | Owns | Never does |
|---|---|---|
| **Intelligence** | Interpreting context, spotting missing/conflicting info, recommending next action, drafting wording, writing the narrative of a report | Changes state, sends anything, assigns owners, invents facts |
| **Operations** | Order/case state, matching, dedupe, ownership, timers, approval state machine, outbox, audit | Decide wording; guess missing data |
| **Human control** | Approval of customer-facing text, claiming/reassigning, overrides | — (final authority) |

**Precedence rules [R]**

1. **Backend invariants beat the LLM.** The model cannot open a second case, skip approval, send, or reassign. These are enforced by constraints and state machines, not prompts.
2. **Humans beat the agent.** An override is recorded; the agent does not re-propose the same thing unless the facts change.
3. **Newer facts beat older drafts.** Drafts carry the fact snapshot they were written from and die when it changes.
4. **When unsure, abstain and say so.** "Known / unknown / conflicting" is a first-class output (doc 05).

---

## 3. Product principles

- **Facts before language.** Build a facts packet deterministically; the LLM only phrases and explains.
- **Events are immutable; state is derived.** Rebuildable, auditable, replayable.
- **One case, one owner.** Ownership is a visible property, not a convention.
- **Silence is a signal.** Absence of a courier update is itself an event the clock turns into attention.
- **Approval binds to content and facts**, not to "a message in general".
- **Minimal notifications.** One reminder per interval per case, addressed to a named person.
- **Every action has a reason, a cause and a way to be invalidated.**

---

## 4. User journeys

| Journey | Trigger | Steps | What they see |
|---|---|---|---|
| **Support teammate (Asha)** | Case assigned | Gets a notification with the report → sees *owner = Asha, ETA unknown, draft awaiting approval* → acknowledges → optionally edits the draft or adds a note → later gets a 10:20 reminder with a digest of what has happened → case auto-closes at delivery | One screen: status, timeline, what is known/unknown, what the system already did |
| **Second teammate (Ravi)** | Opens the same order | Sees banner *"Owned by Asha since 09:20"* → either leaves it or **takes over** with a reason → Asha is told | No silent duplicate work; take-over is cheap but attributed |
| **Merchant approver (Dev)** | Draft created | Opens approval queue → reads draft, facts and "why" → approves, edits or rejects → if nobody acts, is nudged at 10:20 | A queue sorted by age, each item showing the facts it is bound to |
| **Support lead (Meera)** | Escalation or daily check | Sees unowned/overdue cases and stale drafts → reassigns or pushes | A short exceptions list, not a firehose |
| **Customer** | Approved message sent | Receives an honest update ("delayed, no new date yet") | Never a promise the courier has not made |

---

## 5. Core capabilities

1. Reliable ingestion with duplicate protection (FR-1–3)
2. Canonical order state with provenance (FR-4, FR-13)
3. Delay/exception detection with explicit "unknown" (FR-5)
4. Case lifecycle and atomic ownership (FR-6)
5. Clock-driven follow-ups and escalation (FR-7–8)
6. Operational reports (FR-9)
7. Grounded draft messages with approval gate (FR-10–11)
8. Auto-close and invalidation on delivery (FR-12)
9. Full audit trail (FR-14)

---

## 6. What the agent does and does not do

| Does | Does not (in the pilot) |
|---|---|
| Ingest, match, dedupe, reconcile | Send any customer message |
| Open a case and assign an owner **by policy** | Re-assign a human-claimed case |
| Schedule and cancel follow-ups | Call anyone |
| Recommend next action from an allowed list | Promise a delivery date the courier did not give |
| Draft messages; write report narrative | Issue refunds, reships or discounts |
| Invalidate stale drafts; close cases | Edit the merchant's order data |

---

## 7. Human-in-the-loop design

| Action class | Autonomy in MVP | Who decides | Notes |
|---|---|---|---|
| Record event, update state | Automatic | — | Deterministic |
| Open case, assign owner | Automatic (policy) | Human can override | Roster policy, attributed |
| Internal note / reminder | Automatic | — | Rate-limited |
| **Customer message** | **Draft only** | **Merchant approver** | Hard rule from the brief |
| Invalidate obsolete draft | Automatic | — | Notifies approver |
| Close case on delivery | Automatic | Human can reopen | Courier-reported delivery |
| Voice call (future) | Not in pilot | Approver | Same approval rule (doc 07) |
| Refund / reship | Out of scope | Merchant | Future "limits" model |

Sagepilot's public material describes the same shape for its operations agent: actions above a configured limit wait for a person's approval, and roles/limits are set per action [V: [sagepilot.ai](https://www.sagepilot.ai/)]. That is marketing-page UI, not documented API behaviour; treat it as positioning, not a spec.

---

## 8. Three different artifacts (do not conflate them)

| | **Operational report** | **Internal note** | **Customer message** |
|---|---|---|---|
| Audience | Support lead / owner | Team | Shopper |
| Purpose | Explain state, reasoning, next step | Record an action or nudge | Inform, reassure |
| Written by | System (facts) + LLM (narrative) | System or human | LLM draft → human approval |
| Trigger | Exception opened, material change, closure | Reminder, claim, hand-off | Case needs customer update |
| Tone | Precise, evidence-linked, shows uncertainty | Short | Warm, plain, no jargon, no promises |
| Approval | None (internal) | None | **Required, bound to text + facts** |
| Contains tracking ids / internals | Yes | Yes | **No** |

---

## 9. Merchant experience

- **Approval queue:** each draft shows the text, the facts it relies on, what the agent is unsure about, age, and a one-click approve / edit / reject. Withdrawn drafts show *why*.
- **Case board:** owner, next-update-due, last courier event, escalation level.
- **Controls (config, Phase 2 UI):** follow-up interval, escalation threshold, tone, quiet hours.
- **Daily digest (Phase 2):** counts, overdue approvals, cases closed automatically.

---

## 10. Why this beats a chatbot

| Concern | Chatbot pattern | Supervisor |
|---|---|---|
| Trigger | A user asks | Events and the clock |
| Duplicates | Each ask re-runs | Idempotent at 3 layers |
| Ownership | None | One accountable owner per case |
| Follow-up | Only if asked again | Timers and escalation |
| Memory | Chat history | Event log + derived state |
| Customer text | Sent or not, ad hoc | Grounded draft, approval-bound |
| Explainability | "The model said so" | Report with evidence links and audit |
| Failure mode | Confident wrong answer | Abstains and surfaces uncertainty |

---

## 11. Fit with Sagepilot's public positioning

- Sagepilot presents itself as an "AI workforce" for consumer brands with customer, marketing, community and **operations** agents; voice is one channel among WhatsApp, Instagram, email, web chat and others [V: [site](https://www.sagepilot.ai/), [FAQ](https://www.sagepilot.ai/faq)].
- The operations agent is described as watching orders and deliveries, correcting problems and telling the customer first, within set limits [V: site]. This assignment is a deliberately small slice of that idea.
- Public docs expose webhooks, a ticket-assignment API/MCP tool, and signed event webhooks including *conversation assignee changed* [V: [webhooks](https://docs.sagepilot.ai/api-reference/webhooks/overview.md), [MCP tools](https://docs.sagepilot.ai/mcp/tools.md)]. In production, case ownership could mirror ticket assignment rather than live in a parallel store [R, **not** a pilot dependency].

---

## 12. Product risks

| Risk | Mitigation |
|---|---|
| Notification fatigue | One reminder/interval/case; escalate instead of repeating; digest later |
| Approval fatigue / stalled queue | Approval has an SLA, an owner and its own nudge |
| A wrong message erodes trust | Grounded facts, claim checks, approval, invalidation on change |
| Work happening outside the system | "I contacted the customer" action; Phase 2 conversation sync |
| Merchants distrust opaque AI | Every item shows facts, unknowns and reasoning |

Risks above describe what can go wrong and how the design absorbs it. The separate, concrete conditions under which the pilot is **paused** (not merely tuned) are listed in doc 08 §5.1.

---

## References

- Sagepilot site and FAQ — https://www.sagepilot.ai/ · https://www.sagepilot.ai/faq
- Sagepilot docs: webhooks — https://docs.sagepilot.ai/api-reference/webhooks/overview.md · MCP tools — https://docs.sagepilot.ai/mcp/tools.md
