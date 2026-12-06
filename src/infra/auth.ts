import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * HMAC webhook signature verification (doc 03 §4, doc 09 §4).
 * Header format: `X-Signature: t=<unix>,v1=<hex>` where
 *   v1 = HMAC_SHA256(secret, t + "." + rawBody)
 * The signature is computed over the *raw* body before JSON parsing.
 *
 * In simulation (replay) the timestamp tolerance is disabled, because replays
 * are intentional (doc 03 §4); in production it is enforced.
 */

export interface VerifyOptions {
  /** Reject signatures older than this many seconds. 0/undefined disables. */
  toleranceSeconds?: number;
  /** Current time (ms) — inject for deterministic tests. */
  nowMs?: number;
}

export interface VerifyResult {
  ok: boolean;
  reason?: string;
}

export function computeSignature(secret: string, timestamp: string, rawBody: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
}

export function signHeader(secret: string, timestamp: number, rawBody: string): string {
  return `t=${timestamp},v1=${computeSignature(secret, String(timestamp), rawBody)}`;
}

export function verifySignature(
  header: string | null | undefined,
  secret: string,
  rawBody: string,
  opts: VerifyOptions = {},
): VerifyResult {
  if (!header) return { ok: false, reason: "MISSING_SIGNATURE" };

  const parts = Object.fromEntries(
    header.split(",").map((kv) => {
      const idx = kv.indexOf("=");
      return [kv.slice(0, idx).trim(), kv.slice(idx + 1).trim()];
    }),
  );
  const t = parts["t"];
  const v1 = parts["v1"];
  if (!t || !v1) return { ok: false, reason: "MALFORMED_SIGNATURE" };

  const tolerance = opts.toleranceSeconds ?? 0;
  if (tolerance > 0) {
    const nowSec = Math.floor((opts.nowMs ?? Date.now()) / 1000);
    if (Math.abs(nowSec - Number(t)) > tolerance) {
      return { ok: false, reason: "TIMESTAMP_OUT_OF_TOLERANCE" };
    }
  }

  const expected = computeSignature(secret, t, rawBody);
  const a = Buffer.from(expected, "hex");
  const b = Buffer.from(v1, "hex");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, reason: "BAD_SIGNATURE" };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Role tokens (auth beyond stubs is out of pilot scope — doc 03 §10)
// ---------------------------------------------------------------------------

export type Role = "SUPPORT" | "LEAD" | "APPROVER" | "ADMIN";

export interface Principal {
  actorId: string;
  role: Role;
}

/** Parse ROLE_TOKENS (JSON map of actorId → token). */
export function parseRoleTokens(json: string | undefined): Map<string, string> {
  if (!json) return new Map();
  try {
    return new Map(Object.entries(JSON.parse(json) as Record<string, string>));
  } catch {
    return new Map();
  }
}

/** Resolve a bearer token to an actor id via the token map. */
export function resolveToken(token: string | null | undefined, tokens: Map<string, string>): string | null {
  if (!token) return null;
  for (const [actorId, tok] of tokens) {
    if (tok === token) return actorId;
  }
  return null;
}
