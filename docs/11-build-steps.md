# 11 — Build Steps (reviewable, committable)

> Evidence labels: **[V]** verified (linked) · **[K]** known engineering knowledge, not re-fetched · **[R]** recommendation · **[A]** assumption · **[U]** unverified.
> This is the **execution checklist**. Each step is self-contained and ends at a commit boundary: build → user reviews code → approve → commit → next step.
> Locked decisions: framework-free `src/core`; SQLite + Prisma; fixture LLM by default (`--live` optional); spine + P0 tests only.
> Mirrors doc 09 §6, un-time-boxed and split into commit-sized units.

---

## Testing policy (avoid over-engineering)

- **Unit tests** only for the pure core (Steps 3–4).
- **Integration tests** only where correctness is the point: idempotency, concurrency, recovery (Steps 5–7, 9).
- **One** golden replay test (Step 11).
- **One** small LLM eval set (Step 8) — golden decisions + groundedness + injection, runnable via `npm run eval`.
- Not written: UI tests, P1/P2 cases, coverage theatre.

---

## Status: all 11 steps built 🎉

```
npm install && npm run setup && npm run replay   # → RESULT: PASS
npm test      # 93 passed
npm run eval  # 7/7 passed
npm run build # ✓ (dashboard is ◐ Partial Prerender)
```

## Checklist

### [ ] Step 1 — Scaffold & tooling
- **Deliverable:** project wired for TS + Prisma + Vitest + a replay runner.
- **Files:** `package.json` (scripts: `setup`, `dev`, `test`, `replay`, `eval`, `lint`, `typecheck`), `tsconfig.json` (`@/*` + `@core/*` paths), `vitest.config.ts`, `.env.example`, `.gitignore` (`dev.db`, `*.db`, `replay-output/`).
- **Deps:** `prisma @prisma/client zod vitest tsx` (+ `@types/node`).
- **Tests:** one trivial smoke test proving Vitest runs.
- **Done when:** `npm install`, `npm run typecheck`, `npm test` all pass.
- **Commit:** `chore: scaffold tooling (prisma, vitest, replay runner)`

### [ ] Step 2 — Data model
- **Deliverable:** the schema the replay asserts, migrated and seeded.
- **Files:** `prisma/schema.prisma` (merchants, actors, ingest_receipts, events, orders, support_cases, customer_messages, scheduled_jobs, outbox, agent_runs, case_notes, audit_log), `prisma/migrations/…`, `prisma/seed.ts` (merchant + Asha/Ravi/Meera/Dev).
- **Prisma notes:** JSON as text; enums as validated strings; nullable-unique `activeKey`/`pendingKey`; WAL + `busy_timeout` on connect.
- **Tests:** skip (schema verified by the migration applying).
- **Done when:** `npx prisma migrate dev` + seed produces `dev.db` with rows.
- **Commit:** `feat(db): prisma schema, migration and seed`

### [ ] Step 3 — Core: types, clock, reducer
- **Deliverable:** pure reducer implementing R1–R8 + injectable `SimClock`.
- **Files:** `src/core/types.ts` (enums, zod schemas, `Command` types), `src/infra/clock.ts`, `src/core/reducer.ts`.
- **Tests:** late event `LATE_STALE`; `DELIVERED` sticky; semantic-duplicate `NOOP`; ETA `null → UNKNOWN`; known→null `ETA_RETRACTED`; equal-timestamp tie-break.
- **Done when:** `npm test` green on the reducer suite.
- **Commit:** `feat(core): reducer (R1–R8) and injectable clock`

### [ ] Step 4 — Core: policy + assignment
- **Deliverable:** `decide()` → `Command[]`; `least_open_cases` assignment.
- **Files:** `src/core/policy.ts`, `src/core/assignment.ts`.
- **Tests:** open-case-on-delay decision; no case when payment not confirmed; close/cancel/invalidate on delivered; deterministic owner tie-break.
- **Done when:** policy suite green.
- **Commit:** `feat(core): policy engine and owner assignment`

### [ ] Step 5 — Infra: db, scheduler, outbox, audit
- **Deliverable:** CAS helpers, DB-backed `tick()` with lease + fencing, outbox, append-only audit.
- **Files:** `src/infra/db.ts`, `src/infra/scheduler.ts`, `src/infra/outbox.ts`, `src/infra/audit.ts`, `src/infra/providers/notifier-console.ts`.
- **Tests:** job claim `PENDING→RUNNING` + same-attempt completion; lease expiry re-queue; outbox idempotency-key uniqueness.
- **Done when:** infra suite green.
- **Commit:** `feat(infra): scheduler, outbox and audit`

### [ ] Step 6 — Ingest pipeline (TX-A)
- **Deliverable:** the boundary the brief asks for — *webhook enters here*.
- **Files:** `src/supervisor/ingest.ts`, `src/supervisor/execute.ts`, `src/infra/auth.ts` (HMAC).
- **Tests (integration):** T-02 duplicate (receipt only); T-03 parallel duplicates; T-05 semantic NOOP; T-23 delivered-before-delayed; T-33 bad signature → 401 + no side effects.
- **Done when:** ingest integration suite green.
- **Commit:** `feat(supervisor): HMAC ingest, dedupe and reducer wiring`

### [ ] Step 7 — Tick orchestration + close path
- **Deliverable:** the 10:20 silence and 11:00 delivery behaviours.
- **Files:** `src/supervisor/tick.ts`, close/cancel/invalidate handlers.
- **Tests:** reminder fires once at 10:20 with digest (no LLM); second follow-up scheduled then cancelled on delivered; delivered invalidates pending draft.
- **Done when:** tick integration suite green.
- **Commit:** `feat(supervisor): scheduled follow-ups and close/cancel/invalidate`

### [ ] Step 8 — Agent gateway + gates + report
- **Deliverable:** facts packet → fixture LLM → gates → template fallback; report builder.
- **Files:** `src/core/facts.ts`, `src/core/gates.ts`, `src/core/templates.ts`, `src/core/report.ts`, `src/infra/llm/*` (gateway, fixture, live), `src/supervisor/agentRun.ts`, `fixtures/sp-1042/llm/*.json`.
- **Tests + eval:** T-07 (no date when ETA unknown); T-10 (banned "by tomorrow" → repair → template); T-31 (LLM down → template); a small **eval fixture set** (golden decisions + groundedness + injection) runnable via `npm run eval`.
- **Done when:** agent + eval suites green.
- **Commit:** `feat(agent): facts packet, gates, fixture LLM and report builder`

### [ ] Step 9 — Human actions + approval + outbox dispatch
- **Deliverable:** claim/ack/reassign/approve/reject/edit; approval-bound outbox send (mock).
- **Files:** `src/supervisor/humanActions.ts`, `src/infra/outbox.ts` dispatch, `src/infra/providers/whatsapp-mock.ts`.
- **Tests:** T-15 claim race → one winner + 409; T-20 approve-after-invalidate → `409 MESSAGE_INVALIDATED`; T-36 support can't approve → 403; 0 unapproved sends.
- **Done when:** human-action suite green.
- **Commit:** `feat(supervisor): ownership actions and approval-bound outbox`

### [ ] Step 10 — API adapters (thin) + optional review page
- **Deliverable:** the *message/handoff leaves here* boundary; a local approval queue.
- **Files:** `src/app/api/webhooks/courier/route.ts`, `src/app/api/feeds/orders/route.ts`, `.../cases/*`, `.../approvals/*`, `.../messages/*`; optional thin `(ui)` page.
- **Note:** read `node_modules/next/dist/docs/` first (AGENTS.md rule) before writing any Next.js route/UI code.
- **Tests:** one route-level test for the 200/409/401 contract shapes from doc 09 §4.
- **Done when:** `npm run dev` serves the endpoints; contracts match the docs.
- **Commit:** `feat(api): thin Next.js adapters and approval queue`

### [ ] Step 11 — Replay, invariants, README, recap
- **Deliverable:** the graded artifact.
- **Files:** `scripts/replay.ts`, `scripts/invariants.ts` (I1–I10), `tests/replay.golden.test.ts`, `README.md`, `replay-output/` artifacts; wire `docs/10-merchant-recap.md` in.
- **Tests:** golden replay exits 0 and prints `RESULT: PASS` (AC-1…AC-9); determinism across runs.
- **Done when:** `npm run replay` passes on a clean checkout; README quick-start ≤ 3 commands.
- **Commit:** `feat: one-command replay, invariants and README`

---

## Progress log

| Step | Status | Commit | Notes |
|---|---|---|---|
| 1 · Scaffold | ✅ built (awaiting commit) | (pending) | typecheck/test/lint green; npm `allow-scripts` notice harmless |
| 2 · Data model | ✅ built (awaiting commit) | (pending) | 12 tables + audit triggers; seed OK; constraints verified |
| 3 · Reducer + clock | ✅ built (awaiting commit) | (pending) | R1–R8 implemented; 15 tests green; added `lastCourierRank/Seq` to orders |
| 4 · Policy + assignment | ✅ built (awaiting commit) | (pending) | 13 tests; open/close/tick paths; added `missed_acks`; CaseRef in commands |
| 5 · Infra | ✅ built (awaiting commit) | (pending) | db/audit/scheduler/outbox/notifier + temp-DB test helper; 11 new tests |
| 6 · Ingest (TX-A) | ✅ built (awaiting commit) | (pending) | HMAC+dedupe+match+reduce+policy+execute; T-02/03/05/23/33 green; 8 tests |
| 7 · Tick + close | ✅ built (awaiting commit) | (pending) | `onTick`/`drainTicks`; 10:20 reminder+nudge, 11:00 close/cancel/invalidate; 5 new tests |
| 8 · Agent + gates | ✅ built (awaiting commit) | (pending) | facts/gates/templates/report; fixture LLM w/ template fallback; `npm run eval` 7/7; T-07/10/31 green |
| 9 · Humans + approval | ✅ built (awaiting commit) | (pending) | claim/ack/reassign/note/approve/reject/edit + outbox dispatch w/ send-time relevance; T-15/20/36 green |
| 10 · API adapters + dashboard | ✅ built (awaiting commit) | (pending) | all routes + landing dashboard (approval queue + case board + proof-of-work report); build ✓; 7 route tests |
| 11 · Replay + README | ✅ built (awaiting commit) | (pending) | `npm run replay` PASS + invariants I1–I10 + artifacts; golden test; README + recap wired |
