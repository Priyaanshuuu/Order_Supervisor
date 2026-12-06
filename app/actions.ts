"use server";

import { refresh } from "next/cache";
import { db, idGen, arrivedNow } from "./api/_lib/server";
import { approve, reject, claim, acknowledge } from "@supervisor/humanActions";
import { drainOutbox } from "@infra/outboxDispatch";
import type { Principal } from "@infra/auth";

/**
 * Server actions for the dashboard (doc 02 §9). The pilot is single-tenant and
 * uses static role stubs, so the acting principals are fixed here:
 *   - Dev  = APPROVER (approve / reject)
 *   - Asha = SUPPORT  (claim / acknowledge)
 * The REST API enforces the same role rules with real tokens.
 */
const DEV: Principal = { actorId: "act_dev", role: "APPROVER" };
const ASHA: Principal = { actorId: "act_asha", role: "SUPPORT" };

function deps() {
  return { client: db(), idGen: idGen() };
}

export async function approveMessage(formData: FormData): Promise<void> {
  const messageId = String(formData.get("messageId") ?? "");
  const contentHash = String(formData.get("contentHash") ?? "");
  if (!messageId) return;
  await approve(deps(), { messageId, principal: DEV, contentHash, nowIso: arrivedNow() });
  refresh();
}

export async function rejectMessage(formData: FormData): Promise<void> {
  const messageId = String(formData.get("messageId") ?? "");
  const reason = String(formData.get("reason") ?? "reviewed by approver");
  if (!messageId) return;
  await reject(deps(), { messageId, principal: DEV, reason, nowIso: arrivedNow() });
  refresh();
}

export async function claimCase(formData: FormData): Promise<void> {
  const caseId = String(formData.get("caseId") ?? "");
  const expectedVersion = Number(formData.get("expectedVersion") ?? 0);
  if (!caseId) return;
  await claim(deps(), { caseId, principal: ASHA, expectedVersion, reason: "claimed from dashboard", nowIso: arrivedNow() });
  refresh();
}

export async function acknowledgeCase(formData: FormData): Promise<void> {
  const caseId = String(formData.get("caseId") ?? "");
  if (!caseId) return;
  await acknowledge(deps(), { caseId, principal: ASHA, nowIso: arrivedNow() });
  refresh();
}

/** Dispatch the outbox: turns APPROVED drafts into SENT (mock WhatsApp). */
export async function dispatchMessages(): Promise<void> {
  await drainOutbox({ client: db() }, arrivedNow());
  refresh();
}
