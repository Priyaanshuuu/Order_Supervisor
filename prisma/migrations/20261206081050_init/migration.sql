-- CreateTable
CREATE TABLE "merchants" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "timezone" TEXT NOT NULL,
    "config_json" TEXT NOT NULL
);

-- CreateTable
CREATE TABLE "actors" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "merchant_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "on_duty" BOOLEAN NOT NULL DEFAULT true,
    CONSTRAINT "actors_merchant_id_fkey" FOREIGN KEY ("merchant_id") REFERENCES "merchants" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "ingest_receipts" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "merchant_id" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "claimed_event_id" TEXT,
    "payload_hash" TEXT NOT NULL,
    "received_at" DATETIME NOT NULL,
    "signature_ok" BOOLEAN NOT NULL,
    "outcome" TEXT NOT NULL,
    "event_id" TEXT,
    "http_status" INTEGER NOT NULL,
    CONSTRAINT "ingest_receipts_merchant_id_fkey" FOREIGN KEY ("merchant_id") REFERENCES "merchants" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "events" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "merchant_id" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "source" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "dedupe_key" TEXT NOT NULL,
    "entity_key" TEXT NOT NULL,
    "payload_json" TEXT NOT NULL,
    "payload_hash" TEXT NOT NULL,
    "occurred_at" DATETIME,
    "received_at" DATETIME NOT NULL,
    "status" TEXT NOT NULL,
    "order_id" TEXT,
    "applied_order_version" INTEGER,
    CONSTRAINT "events_merchant_id_fkey" FOREIGN KEY ("merchant_id") REFERENCES "merchants" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "events_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "orders" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "merchant_id" TEXT NOT NULL,
    "external_order_id" TEXT NOT NULL,
    "tracking_id" TEXT,
    "payment_status" TEXT NOT NULL,
    "lifecycle" TEXT NOT NULL,
    "exception" TEXT NOT NULL,
    "eta_state" TEXT NOT NULL,
    "eta" DATETIME,
    "last_courier_event_id" TEXT,
    "last_courier_at" DATETIME,
    "provenance_json" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "closed_at" DATETIME,
    CONSTRAINT "orders_merchant_id_fkey" FOREIGN KEY ("merchant_id") REFERENCES "merchants" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "support_cases" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "merchant_id" TEXT NOT NULL,
    "order_id" TEXT NOT NULL,
    "episode" INTEGER NOT NULL DEFAULT 1,
    "active_key" TEXT,
    "status" TEXT NOT NULL,
    "ownership" TEXT NOT NULL,
    "owner_id" TEXT,
    "owner_since" DATETIME,
    "acked_at" DATETIME,
    "escalation_level" INTEGER NOT NULL DEFAULT 0,
    "next_due_at" DATETIME,
    "wait_reason" TEXT NOT NULL DEFAULT 'NONE',
    "opened_by_event_id" TEXT,
    "close_reason" TEXT,
    "version" INTEGER NOT NULL DEFAULT 1,
    CONSTRAINT "support_cases_merchant_id_fkey" FOREIGN KEY ("merchant_id") REFERENCES "merchants" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "support_cases_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "support_cases_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "actors" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "customer_messages" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "case_id" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "status" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "generated_by" TEXT NOT NULL,
    "agent_run_id" TEXT,
    "basis_order_version" INTEGER NOT NULL,
    "facts_hash" TEXT NOT NULL,
    "content_hash" TEXT NOT NULL,
    "approved_by" TEXT,
    "approved_at" DATETIME,
    "invalidated_reason" TEXT,
    "supersedes_id" TEXT,
    "provider_message_id" TEXT,
    "pending_key" TEXT,
    "version" INTEGER NOT NULL DEFAULT 1,
    CONSTRAINT "customer_messages_case_id_fkey" FOREIGN KEY ("case_id") REFERENCES "support_cases" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "scheduled_jobs" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "merchant_id" TEXT NOT NULL,
    "case_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "run_at" DATETIME NOT NULL,
    "dedupe_key" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "attempt" INTEGER NOT NULL DEFAULT 0,
    "lease_until" DATETIME,
    "cancel_reason" TEXT,
    CONSTRAINT "scheduled_jobs_merchant_id_fkey" FOREIGN KEY ("merchant_id") REFERENCES "merchants" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "scheduled_jobs_case_id_fkey" FOREIGN KEY ("case_id") REFERENCES "support_cases" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "outbox" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "merchant_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "payload_json" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" DATETIME,
    "provider_ref" TEXT,
    "last_error" TEXT,
    CONSTRAINT "outbox_merchant_id_fkey" FOREIGN KEY ("merchant_id") REFERENCES "merchants" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "agent_runs" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "case_id" TEXT NOT NULL,
    "trigger_key" TEXT NOT NULL,
    "basis_order_version" INTEGER NOT NULL,
    "facts_hash" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "prompt_version" TEXT NOT NULL,
    "tokens_in" INTEGER NOT NULL DEFAULT 0,
    "tokens_out" INTEGER NOT NULL DEFAULT 0,
    "latency_ms" INTEGER NOT NULL DEFAULT 0,
    "output_json" TEXT NOT NULL,
    "gate_result" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    CONSTRAINT "agent_runs_case_id_fkey" FOREIGN KEY ("case_id") REFERENCES "support_cases" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "case_notes" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "case_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "author" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "created_at" DATETIME NOT NULL,
    CONSTRAINT "case_notes_case_id_fkey" FOREIGN KEY ("case_id") REFERENCES "support_cases" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "audit_log" (
    "seq" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "at" DATETIME NOT NULL,
    "merchant_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "actor_type" TEXT NOT NULL,
    "actor_id" TEXT NOT NULL,
    "subject_order" TEXT,
    "subject_case" TEXT,
    "summary" TEXT NOT NULL,
    "details_json" TEXT NOT NULL,
    "caused_by_event_id" TEXT,
    "correlation_id" TEXT,
    CONSTRAINT "audit_log_merchant_id_fkey" FOREIGN KEY ("merchant_id") REFERENCES "merchants" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "ingest_receipts_merchant_id_claimed_event_id_idx" ON "ingest_receipts"("merchant_id", "claimed_event_id");

-- CreateIndex
CREATE UNIQUE INDEX "events_merchant_id_dedupe_key_key" ON "events"("merchant_id", "dedupe_key");

-- CreateIndex
CREATE UNIQUE INDEX "orders_merchant_id_external_order_id_key" ON "orders"("merchant_id", "external_order_id");

-- CreateIndex
CREATE UNIQUE INDEX "orders_merchant_id_tracking_id_key" ON "orders"("merchant_id", "tracking_id");

-- CreateIndex
CREATE UNIQUE INDEX "support_cases_active_key_key" ON "support_cases"("active_key");

-- CreateIndex
CREATE UNIQUE INDEX "support_cases_order_id_episode_key" ON "support_cases"("order_id", "episode");

-- CreateIndex
CREATE UNIQUE INDEX "customer_messages_pending_key_key" ON "customer_messages"("pending_key");

-- CreateIndex
CREATE UNIQUE INDEX "customer_messages_case_id_seq_key" ON "customer_messages"("case_id", "seq");

-- CreateIndex
CREATE UNIQUE INDEX "scheduled_jobs_dedupe_key_key" ON "scheduled_jobs"("dedupe_key");

-- CreateIndex
CREATE INDEX "scheduled_jobs_status_run_at_idx" ON "scheduled_jobs"("status", "run_at");

-- CreateIndex
CREATE UNIQUE INDEX "outbox_idempotency_key_key" ON "outbox"("idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "agent_runs_case_id_trigger_key_key" ON "agent_runs"("case_id", "trigger_key");
