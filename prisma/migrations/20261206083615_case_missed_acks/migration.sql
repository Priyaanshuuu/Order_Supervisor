-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_support_cases" (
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
    "missed_acks" INTEGER NOT NULL DEFAULT 0,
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
INSERT INTO "new_support_cases" ("acked_at", "active_key", "close_reason", "episode", "escalation_level", "id", "merchant_id", "next_due_at", "opened_by_event_id", "order_id", "owner_id", "owner_since", "ownership", "status", "version", "wait_reason") SELECT "acked_at", "active_key", "close_reason", "episode", "escalation_level", "id", "merchant_id", "next_due_at", "opened_by_event_id", "order_id", "owner_id", "owner_since", "ownership", "status", "version", "wait_reason" FROM "support_cases";
DROP TABLE "support_cases";
ALTER TABLE "new_support_cases" RENAME TO "support_cases";
CREATE UNIQUE INDEX "support_cases_active_key_key" ON "support_cases"("active_key");
CREATE UNIQUE INDEX "support_cases_order_id_episode_key" ON "support_cases"("order_id", "episode");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
