# 10 — Merchant Recap

> Evidence labels: **[V]** verified (linked) · **[K]** known engineering knowledge, not re-fetched · **[R]** recommendation · **[A]** assumption · **[U]** unverified.
> This is the **short, non-technical recap for the support lead** (FR-16, AC-10). It is written to be read on its own. Technical detail lives in docs 01–09; this file is the plain-language companion.

---

## To: the support lead — what we built, and how I'd pilot it

**In one line.** When a parcel is late, this watches the order and the courier for you, makes sure **one named person** owns each late order, and has a **ready-to-review update for the customer** waiting for your team's approval — so the customer hears from us before they have to chase.

---

## 1. The problem I picked first

**The problem:** late parcels are handled by whoever happens to open the WhatsApp thread first. Two teammates can reply to the same order, or each assume the other is on it, and the customer ends up chasing us.

There are really three failures behind the complaint:

1. **Two people, one order** — nobody can see at a glance that it is already being handled.
2. **"I thought you had it"** — there is no clock and no owner, so silence goes unnoticed.
3. **Messy courier updates** — the same update arrives twice, and often without a new delivery date.

**Why I picked this one first.** It is the merchant's own stated pain, it is bounded (one order feed, one courier feed, one support team), and the fix is a *process* fix rather than a heavy integration — a single owner, a clock that nudges, and a draft the merchant approves. It also proves the safest possible version of an AI helper: the assistant does the noticing and the drafting, and **a person still approves everything a customer sees**.

**What I would ask you (the support lead) before starting** [R]:

- Who should be able to take over a case, and should they need a reason?
- How long should we wait before reminding the owner, and after how many misses should it escalate?
- Who approves customer messages, and what happens when they are away?
- Is a late order always your problem, or only above some value / some courier?

**The assumption I used to proceed** [A]. One tracking id maps to one order in the pilot, and the courier's `event_id` is unique and stable across retries — the sample replays `E-51` unchanged, so I treat its `event_id` as the duplicate key. If a feed ever sends no id, we fall back to a fingerprint of `(tracking_id, status, occurred_at, eta)`. You can change this later; it only affects how we detect duplicates.

**One item I would defer.** **Voice calls.** A phone call would not bypass the approval rule anyway (anything a customer hears still needs your sign-off), and telephony, consent and recording rules would add days of work and a second approval surface for no gain in this pilot. [R] We keep the door open for it later (doc 07).

**One metric I would track — and how I would baseline it.** [R] **Customer chasers per late order**: how often a shopper messages *before* we send the first update. **Baseline:** take about two weeks of past WhatsApp threads about delayed parcels, and label each one — did the customer chase first? was more than one teammate involved without a recorded hand-off? Then measure the same way during the pilot. **No baseline numbers are claimed here — they must be measured, not assumed** (doc 08 §5).

---

## 2. What the working flow actually does

For order `SP-1042` / tracking `TR-77`:

| Time | What arrives | What the supervisor does |
|---|---|---|
| **09:20** | Courier says `delayed`, no revised date | Opens **one** case, assigns **one owner**, schedules a follow-up, and prepares a **draft** for approval. Says plainly that the delivery date is **unknown** — it never invents one. |
| **09:21** | The *same* update again | Records it as a duplicate and does **nothing else** — no second case, no second message, no second hand-off. |
| **10:20** | Silence (no new update) | The clock notices the quiet. The owner gets a reminder **with a digest of what already happened**; the approver gets a nudge if the draft is still waiting. |
| **11:00** | Courier says `delivered` | Closes the case, cancels the pending reminder, and **withdraws the unsent draft** (with the reason). **Nothing is sent to the customer.** |

Every step is written to a trace that records the **inputs, the decision and the action** — so you can always see what we knew, when, and what was done. The replay prints a **handoff count of 0**: one owner throughout, exactly the outcome the pilot is trying to prove (doc 04 §5).

---

## 3. Who owns the next update

- **Owner of this case:** the named support teammate (in the sample replay, *Asha*). Ownership is visible and **transferable** — anyone on the team can take over *with a reason*, and that change is recorded as a **handoff**. There are no hidden locks on people.
- **Approver:** who signs off customer messages (in the sample, *Dev*).
- **The next update** is owned by the **assigned teammate**: they acknowledge the case, check the courier, and drive it. The system's job is to make sure that never goes unnoticed — reminders go to the owner, and if they stay silent the case escalates to the lead.

---

## 4. The exact shopper message I would submit for approval

**Not sent automatically. This goes into the approval queue as a draft:**

> Hi there, a quick update on your order SP-1042: it is running late, and the courier hasn't given us a new delivery date yet. We're keeping a close eye on it, and Asha from our team will message you as soon as we hear more. Sorry for the wait, and thanks for your patience.

Why it is worded this way [R]: it is honest (no date is promised because the courier gave none), it names the person who will follow up, it carries no internal ids or jargon, and it stays true even if the parcel arrives moments later. The draft is **bound to the facts it was written from** — if the facts change, it is withdrawn rather than sent stale.

---

## 5. How we would measure success

| Signal | What it tells us | Target |
|---|---|---|
| Customer chasers per late order | Did we beat the customer to it? | Down vs baseline |
| Time to first owner | Was someone made responsible, fast? | Near-instant (automatic) |
| Duplicate side effects | Did a replay ever create a second case/message/send? | **0 (hard)** |
| Unapproved sends | Did anything reach a customer without sign-off? | **0 (hard)** |
| Draft acceptance (approved / edited / rejected) | Is the wording trusted as-is? | Track; investigate rejections |
| Overdue, unacknowledged cases | Is anything silently rotting? | Trending to zero |

---

## 6. What would make me pause the pilot

If any of the following happens, I would **pause** (stop new customer-facing drafts, keep the safe operational core running, and tell you) rather than quietly tune in production (doc 08 §5.1):

- Any customer message sent **without approval**.
- **Any** duplicate side effect from a replay.
- Draft **edit/reject rate** climbing above the level we agree after week one.
- The **fallback rate** spiking — meaning drafts stop reflecting the real facts.
- **Conflicts or "unknown" rate** spiking — usually a feed problem, not a wording one.
- The **"where is my order" rate** going *up*, not down.

We restart when the cause is understood and the matching test is green.

---

## 7. What is unfinished, and the trade-off I chose

Being explicit about the gaps (as the brief asks):

| Not done yet | Why / the trade-off |
|---|---|
| **No polished UI** | A thin review page is a bonus; I spent the time on a **correct, testable core** instead. The approval queue and case state are reachable via API/CLI in the meantime. |
| **No live LLM by default** | Drafts come from a **recorded fixture** so the replay is deterministic; a live model is a flag, not a dependency. The prompt and the decision contract are inspectable, so you can see exactly how a changed input changes the result. |
| **No automatic conflict reconciliation** | When two sources disagree, the system **abstains and shows a human both values** — safer, and cheaper, than auto-resolving in a pilot. |
| **No voice, no real WhatsApp** | Deliberately out of scope (docs 01 §10, 07 §8); sending is mocked and every message still waits for approval. |

**The single trade-off underneath all of these:** I chose a small, honest, **provable** slice — dedupe, one owner, the clock, approval and the audit trail — over a broad but shallow demo. Everything customer-facing still goes through you. [R]

---

## 8. Where this goes next

If the pilot holds: (1) real courier/OMS adapters and delivery receipts, (2) conflict reconciliation jobs, (3) ownership mirrored into your helpdesk, (4) an approved-template path for the WhatsApp 24-hour window, and only then (5) voice, behind the same approval gate. Full roadmap: docs 01 §10, 07 §7, 09 §7.
