import { execSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";

/**
 * One fresh SQLite database per test file (doc 09 §5). Migrations are applied
 * with `prisma migrate deploy`, then a client is returned bound to that file.
 */
export interface TestDb {
  client: PrismaClient;
  url: string;
  dir: string;
  close: () => Promise<void>;
}

export async function createTestDb(): Promise<TestDb> {
  const dir = mkdtempSync(join(tmpdir(), "supervisor-test-"));
  const file = join(dir, `${randomUUID()}.db`);
  const url = `file:${file}`;

  execSync("npx prisma migrate deploy", {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_URL: url },
    stdio: "pipe",
  });

  const client = new PrismaClient({ datasources: { db: { url } } });

  return {
    client,
    url,
    dir,
    close: async () => {
      await client.$disconnect();
      // On Windows the SQLite file can stay briefly locked after disconnect;
      // retry the cleanup rather than failing the test run.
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
