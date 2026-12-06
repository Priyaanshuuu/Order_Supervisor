import { PrismaClient, Prisma } from "@prisma/client";

export { Prisma };
export type PrismaClientType = PrismaClient;

/** Anything that can run queries: the client, or a transaction client. */
export type Db = PrismaClient | Prisma.TransactionClient;

/**
 * Create a Prisma client, optionally against a specific SQLite URL
 * (tests pass a temp file; the app uses DATABASE_URL).
 */
export function createPrisma(url?: string): PrismaClient {
  const client = new PrismaClient(
    url ? { datasources: { db: { url } } } : undefined,
  );
  return client;
}

/** True when an error is a Prisma unique-constraint violation (P2002). */
export function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: string }).code === "P2002"
  );
}

/** SQLite can raise "database is locked"; retry briefly (doc 09 §5). */
export function isBusyError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /database is locked|SQLITE_BUSY|busy_timeout/i.test(msg);
}

/**
 * Run an operation, retrying on transient SQLite busy/lock errors with a short
 * backoff. Writes are serialized; this smooths contention.
 */
export async function busyRetry<T>(
  op: () => Promise<T>,
  attempts = 5,
  baseDelayMs = 20,
): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await op();
    } catch (err) {
      lastErr = err;
      if (!isBusyError(err)) throw err;
      await delay(baseDelayMs * 2 ** i);
    }
  }
  throw lastErr;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Run `fn` inside an interactive transaction with busy retry.
 * Bodies must stay short — no LLM or network calls inside (doc 03 §6).
 */
export async function inTransaction<T>(
  client: PrismaClient,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return busyRetry(() => client.$transaction(fn, { timeout: 10_000 }));
}
