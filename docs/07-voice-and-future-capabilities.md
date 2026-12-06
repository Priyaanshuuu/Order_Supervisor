# 07 — Voice and Future Capabilities

> Evidence labels: **[V]** verified (linked, accessed 5 Dec 2026) · **[K]** known engineering knowledge, not re-fetched · **[R]** recommendation · **[A]** assumption · **[U]** unverified / unknown.
> Voice is a **future extension**. Nothing here is a dependency of the pilot.

---

## 1. What Sagepilot publicly shows about voice

**Verified from Sagepilot's own pages and docs**

| Finding | Source |
|---|---|
| Positioned as an "AI workforce for consumer brands" with customer, marketing, community and **operations** agents. Voice is **one channel** alongside WhatsApp, Instagram, Messenger, email and web chat — broader than "a voice-agent startup". | [V: [site](https://www.sagepilot.ai/), [FAQ](https://www.sagepilot.ai/faq)] |
| Platform sections show voice features: call queues, call flows (menus, hours, **transfers** to a person), recordings and transcripts, call outcomes (resolved / order placed / callback asked / voicemail), post-call briefs, and **scheduled calls — "callbacks and outbound calls on a timer"**. These appear as product UI illustrations. | [V: site — marketing mock-ups, not API specs] |
| The operations agent is shown handling carrier delays ("10 of 14 told") and holding an above-limit reship for a person's OK. | [V: site — illustrative] |
| Public docs index lists: Agent API, **Webhooks** (native integration, custom, and signed *event* webhooks), Tickets API (list, **assign**, update status), Customers API (incl. recent calls), WhatsApp template APIs, an **MCP server**, and a **Calls** section whose only listed endpoint is *export voice calls (CSV)*. | [V: [docs index](https://docs.sagepilot.ai/llms.txt)] |
| Event webhooks can deliver WhatsApp sent/delivered/read/failed, new customer message, new support-agent message, conversation status changed and **assignee changed** events, as signed requests. A ClickPost courier integration receives statuses such as picked up, in transit, out for delivery, delivered, failed delivery, **delayed**, return-to-origin. | [V: [webhooks](https://docs.sagepilot.ai/api-reference/webhooks/overview.md)] |
| MCP tools include read tools (tickets, customers, **voice-call search**) and write tools `support_assign_ticket` and `support_update_ticket_status`. No call-placing tool is listed. | [V: [MCP tools](https://docs.sagepilot.ai/mcp/tools.md)] |
| The site says connected agents can "place calls" through the MCP server/API, yet the public docs index shows no outbound-call endpoint. | [V: site text vs docs index] |
| The site says replies come in the customer's own language, listing a dozen (incl. Hindi) — described for conversations generally. | [V: site] |

**Not verified / unknown [U]:** whether a public outbound-call API exists; telephony and ASR/TTS vendors; voice language and accent coverage; consent/DND handling; recording retention; call-permission handling for WhatsApp calling; pricing. **Do not assume any of these.** Treat the design below as platform-neutral.

---

## 2. Practical use cases (ranked by value ÷ risk)

| # | Use case | Value | Approval | Main risk | Phase |
|---|---|---|---|---|---|
| 3 | **Voice alert to a support employee/lead** about a critical unresolved case | Directly attacks "nobody follows up"; internal only | None (internal) | Alert fatigue | **2–3 (best first)** |
| 7 | **Voice interactions → structured timeline events** | One trace for all channels | n/a | Extraction errors | 2 (seam), 3 (full) |
| 1 | **Call the courier** when ETA stays unknown | Gets the one fact we lack | Merchant opt-in (B2B, not customer-facing) | IVR navigation, unreliable answers → treat as a *claim* | 3 |
| 4 | **Staff asks the voice agent about an order** | Hands-free status | Read-only, RBAC | Misrecognised order ids | 3 |
| 6 | **Warm transfer to a human** with summary | Smooth escalation | n/a | Context loss | 3 |
| 2 | **Proactive call to the customer** | Reassurance on high-value orders | **Required** | Consent, regulation, tone | 3 |
| 5 | **Collect missing delivery info** | Fewer failed deliveries | **Required** (customer-facing) | Wrong-number/PII handling | 3 |

**Rule [R, from the brief]:** a phone call does **not** bypass the approval requirement. Anything said to a customer — by text or voice — is a customer-facing communication and needs merchant approval of *what will be said and when*.

---

## 3. Voice workflow architecture (platform-neutral)

```mermaid
sequenceDiagram
  participant S as Supervisor
  participant H as Approver
  participant V as Voice provider
  participant P as Party (courier or customer)
  S->>S: policy proposes CALL (reason, facts hash, script brief)
  S->>H: approval request (call intent + script)
  H->>S: approve (hash-bound)
  S->>V: create call (idempotency key: call, case, attempt)
  V->>P: dial
  V-->>S: status webhooks (ringing, answered, completed, failed, no-answer)
  V-->>S: end-of-call report (transcript ref, recording ref, extraction)
  S->>S: ingest as voice events (dedupe by call id + event type)
  S->>H: human verifies extracted claims before state changes
```

Webhook-driven orchestration, call-status tracking, structured extraction after the call, and human transfer are common features of voice-agent platforms [K — verify against whichever provider is chosen].

**Call state machine**

```mermaid
stateDiagram-v2
  [*] --> REQUESTED
  REQUESTED --> APPROVED: approver approves script + window
  REQUESTED --> CANCELLED: facts changed or case closed
  APPROVED --> DIALING: within calling hours
  DIALING --> ANSWERED: connected
  DIALING --> NO_ANSWER: no answer or busy
  NO_ANSWER --> DIALING: retry with backoff (max N)
  NO_ANSWER --> HUMAN_TASK: attempts exhausted
  ANSWERED --> COMPLETED: call ends
  ANSWERED --> TRANSFERRED: warm transfer
  COMPLETED --> [*]
  TRANSFERRED --> [*]
  CANCELLED --> [*]
  HUMAN_TASK --> [*]
```

Invariant parallels with messages: at most one active call per case (unique key), idempotent creation, send-time relevance check (cancel if delivered), and fencing by `case.version`.

---

## 4. Integration with order state and audit

- New inbox event kinds: `voice.call_requested/approved/started/completed/failed`. Same dedupe rules (`voice:{provider}:{call_id}:{type}`).
- **Extracted information is a claim, not a fact.** Output shape: `{field, value, source: "voice:courier|voice:customer", transcript_ref, confidence?, needs_verification: true}`. It reaches `orders` only through an explicit human "apply claim" action, which writes provenance (`source=courier_phone`, medium authority). This keeps the source-authority model intact (doc 04 §8).
- Transcripts and recordings are stored by reference; the audit row stores IDs and hashes, not raw audio.
- Calls appear on the case timeline exactly like messages, with outcome and who approved.

---

## 5. Approval, consent, privacy, retention

| Topic | Design stance |
|---|---|
| Approval gate | Approve **intent + script brief + facts hash + allowed time window**; any change in facts cancels the request. |
| Consent / permission | WhatsApp calling requires the user's call permission, which can itself be requested via a message sent inside a customer-service window [V: [Meta docs](https://developers.facebook.com/documentation/business-messaging/whatsapp/calling/user-call-permissions)]. Telecom rules for service vs promotional calls, DND lists and recording disclosure **must be checked with counsel** [U]. |
| Recordings | Record only if required and disclosed; short default retention; role-limited access; redact PII in transcripts [R]. |
| Voicemail | Script contains no order details beyond a callback request. |
| Multilingual | Detect language early; fall back to a human when confidence is low; Hindi/English code-switching matters for India [A]. Voice language support at Sagepilot is [U]. |
| Human escalation | "Talk to a person" at any time; warm transfer with a summary; abort the call on distress or anger. |
| Failure handling | Retries with backoff inside calling hours, max attempts, then a human task. |

---

## 6. Limitations and risks

Latency and barge-in handling; speech-recognition errors on names, numbers and addresses; couriers' staff may be unreliable or unavailable; LLM extraction can hallucinate; per-minute costs; regulatory exposure for outbound calls; PII in transcripts; alert fatigue from voice nudges; ambiguity about whether any call counts as "customer-facing" (this document says yes for customers).

---

## 7. Future product opportunities

1. **Courier chasing at scale** — structured outcomes feed a courier scorecard.
2. **Voice escalation ladder** — L4 in doc 05: voice alert to the lead when a case is overdue.
3. **Proactive calls for high-value or repeatedly delayed orders**, approval-gated.
4. **Delivery rescheduling by voice** — Sagepilot's own site illustrates "can my delivery come Saturday instead?" as a voice example [V: site, mock-up].
5. **Unified customer memory** across channels — Sagepilot describes "one memory of every customer" [V: [FAQ](https://www.sagepilot.ai/faq)]; the supervisor's timeline would be one more source.
6. **Ownership mirrored into the helpdesk** via ticket-assignment APIs/MCP tools [V: docs above].

---

## 8. Should voice be in the pilot? **No.**

1. The brief's three problems (duplicate work, no follow-up, duplicate courier events) are fully solvable with text + clock + approvals.
2. Voice adds consent, telephony, regulatory and latency work that would consume the 4 hours and create a second approval surface.
3. Public documentation does not confirm an outbound-call API [U], so any integration would be guesswork.
4. A reviewer rewards a clean, correct core with visible extension points more than a shallow voice demo.

**Cheap "voice-ready seams" worth keeping [R]:** `channel` field on contact attempts/messages; approval model phrased as "customer-facing communication"; inbox accepts `voice.*` event kinds (audit-only handler); `PLACE_CALL` defined as a disabled action; `claims` provenance structure; a Phase-3 diagram in the README. *Optional (≤ 15 min, only if ahead):* a fixture event showing a call summary landing on the timeline as an **unverified claim**.

---

## 9. Questions to put to Sagepilot

Is there an outbound-call API or MCP tool? Which telephony/ASR/TTS stack and languages? How are consent, DND and recording disclosure handled? Should courier calls require merchant approval? Is the support team's ownership expected to live in Sagepilot's ticket model?

---

## 10. Deferred documentation & demo enhancements (captured, not built now)

Two low-cost clarity improvements were identified while reviewing the docs and are **deliberately deferred** so the core material stays focused and we do not over-engineer before the pilot is proven. They are **documentation, not product capabilities**, and are recorded here only so they are not lost.

| # | Enhancement | What it would add | Why deferred | Revisit |
|---|---|---|---|---|
| D-1 | **Explicit ingress/egress callout** (doc 03 §2/§4) | A literal *"webhook enters here / message-or-handoff leaves here"* marker on the architecture, so the system boundary is unmistakable at a glance | No behaviour changes; the flow diagram and the endpoint table (doc 09 §4) already answer it for anyone reading closely | After the pilot review |
| D-2 | **Worked "changed input → changed decision" example** (doc 05 §10) | One side-by-side showing e.g. `revised_eta=null → eta_state UNKNOWN → draft says "no new date"` versus `revised_eta=<date> → eta_state KNOWN → draft may name the date` | The decision contract and prompt (doc 05 §4–5) already make this inspectable; a worked example is nice-to-have, not load-bearing | After the pilot review |

Keeping these out is the same trade-off as doc 10 §7: a small, correct, provable slice over a broad but shallow surface. If either becomes load-bearing later, promote it into docs 03/05 then.

---

## References

- Sagepilot site — https://www.sagepilot.ai/ · FAQ — https://www.sagepilot.ai/faq
- Sagepilot docs index — https://docs.sagepilot.ai/llms.txt · Webhooks — https://docs.sagepilot.ai/api-reference/webhooks/overview.md · MCP tools — https://docs.sagepilot.ai/mcp/tools.md
- Meta, WhatsApp calling — user call permissions — https://developers.facebook.com/documentation/business-messaging/whatsapp/calling/user-call-permissions
