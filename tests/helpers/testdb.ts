import { execSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";

/**
 * One fresh SQLite database per test file (doc 09 §5).
 *
 * Running `prisma migrate deploy` per test is slow on Windows and contends for
 * file locks. Instead we migrate a single **template** database once, cache it
 * for the process, and copy the file for each test. A copy is ~instant.
 */
export interface TestDb {
  client: PrismaClient;
  url: string;
  dir: string;
  close: () => Promise<void>;
}

let templatePath: string | null = null;

/**
 * Migrate a template DB once (in default rollback-journal mode, so the whole
 * schema lives in the single .db file — a plain file copy is then a valid DB).
 */
async function ensureTemplate(): Promise<string> {
  if (templatePath && existsSync(templatePath)) return templatePath;
  const dir = mkdtempSync(join(tmpdir(), "supervisor-template-"));
  const file = join(dir, "template.db");
  const url = `file:${file}`;
  execSync("npx prisma migrate deploy", {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_URL: url, PRISMA_MIGRATE_SKIP_GENERATE: "1" },
    stdio: "pipe",
  });
  // Fold any WAL back into the main file and switch to rollback-journal mode, so
  // a plain file copy yields a complete database.
  const checkpoint = new PrismaClient({ datasources: { db: { url } } });
  await checkpoint.$queryRawUnsafe("PRAGMA wal_checkpoint(TRUNCATE)");
  await checkpoint.$queryRawUnsafe("PRAGMA journal_mode=DELETE");
  await checkpoint.$disconnect();
  templatePath = file;
  return file;
}

export async function createTestDb(): Promise<TestDb> {
  const template = await ensureTemplate();
  const dir = mkdtempSync(join(tmpdir(), "supervisor-test-"));
  const file = join(dir, `${randomUUID()}.db`);
  copyFileSync(template, file);
  const url = `file:${file}`;

  const client = new PrismaClient({ datasources: { db: { url } } });

  return {
    client,
    url,
    dir,
    close: async () => {
      await client.$disconnect();
      // Windows can keep the file briefly locked after disconnect; retry.
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

/** Seed the demo merchant + roster into a test DB. */
export async function seedRoster(client: PrismaClient): Promise<void> {
  await client.merchant.create({
    data: {
      id: "m_demo",
      name: "Demo Retail",
      timezone: "Asia/Kolkata",
      configJson: JSON.stringify({ follow_up_minutes: 60, escalate_after_misses: 2 }),
    },
  });
  const actors = [
    { id: "act_asha", name: "Asha", role: "SUPPORT", onDuty: true },
    { id: "act_ravi", name: "Ravi", role: "SUPPORT", onDuty: true },
    { id: "act_meera", name: "Meera", role: "LEAD", onDuty: true },
    { id: "act_dev", name: "Dev", role: "APPROVER", onDuty: true },
  ];
  for (const a of actors) {
    await client.actor.create({ data: { merchantId: "m_demo", ...a } });
  }
}


