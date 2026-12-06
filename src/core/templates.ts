import type { FactsPacketV1 } from "./facts";

/**
 * Deterministic fallbacks (doc 05 §11): when the LLM is unavailable, produces
 * invalid output, or fails a gate twice, we fall back to these templates.
 * They are always safe: no invented dates, no internal ids, no promises.
 */

function firstName(full: string | null): string | null {
  if (!full) return null;
  return full.split(/\s+/)[0];
}

export function templateCustomerUpdate(packet: FactsPacketV1): string {
  const owner = firstName(packet.ownership.owner_first_name);
  const order = packet.order.id;
  const unknownEta = packet.eta.state === "UNKNOWN";

  const etaLine = unknownEta
    ? "the courier hasn't given us a new delivery date yet, so we don't have one to share"
    : `the courier's revised delivery date is ${packet.eta.value}`;

  const signOff = owner
    ? `I'll message you as soon as we hear more. Thanks for your patience.`
    : `We'll message you as soon as we hear more. Thanks for your patience.`;

  const intro = packet.order.exception === "DELAYED" ? "it's running a bit late" : "there's a courier update";

  return `Hi there, a quick update on your order ${order}: ${intro}, and ${etaLine}. We're keeping a close eye on it — ${signOff}`;
}

/** Report narrative lines when the LLM is unavailable (doc 05 §11). */
export function templateAssessment(packet: FactsPacketV1): { summary: string; why: string; next_step: string } {
  const status = packet.order.exception === "DELAYED" ? "delayed" : packet.order.exception.toLowerCase();
  const etaLine = packet.eta.state === "UNKNOWN" ? "with no revised delivery date" : `with a revised date of ${packet.eta.value}`;
  const owner = firstName(packet.ownership.owner_first_name);

  return {
    summary: `Courier reports order ${packet.order.id} as ${status} ${etaLine}.`,
    why: `A ${status} shipment ${packet.eta.state === "UNKNOWN" ? "with an unknown ETA has no natural end point; " : ""}the case needs an accountable owner and a check-in time.`,
    next_step: owner
      ? `Check the tracking status on the courier portal and acknowledge the case.`
      : `Assign an owner and check the tracking status on the courier portal.`,
  };
}

export function templateDecision(packet: FactsPacketV1) {
  const a = templateAssessment(packet);
  const canDraft =
    packet.conflicts.length === 0 &&
    packet.allowed_actions.includes("DRAFT_CUSTOMER_UPDATE") &&
    packet.order.exception !== "NONE";

  return {
    schema: "supervisor_decision.v1" as const,
    assessment: {
      summary: a.summary,
      severity: packet.eta.state === "UNKNOWN" ? "MEDIUM" : "LOW",
      why: a.why,
      evidence: packet.timeline.map((t) => t.ref),
    },
    abstain: { value: !canDraft, reason: canDraft ? null : "conflicts present or no draft warranted" },
    recommended_action: canDraft ? "DRAFT_CUSTOMER_UPDATE" : "WAIT",
    next_step_for_owner: a.next_step,
    unknowns: packet.unknown,
    customer_message: canDraft
      ? {
          text: templateCustomerUpdate(packet),
          language: packet.constraints.language,
          claims: [
            { type: "order_id", value: packet.order.id },
            { type: "eta_state", value: packet.eta.state },
          ],
        }
      : null,
  };
}

/** Deterministic reminder digest (no LLM on timer ticks — doc 05 §9). */
export function reminderDigest(input: {
  caseId: string;
  externalOrderId: string;
  at: string;
  silenceMinutes: number;
  lastEvent: string | null;
  etaState: "UNKNOWN" | "KNOWN";
  pendingDraftAgeMinutes: number | null;
  missedAcks: number;
  nextCheckAt: string;
}): string {
  const lines = [
    `REMINDER · Case ${input.caseId} · ${input.externalOrderId} · ${input.at}`,
    `No courier update for ${input.silenceMinutes} min${input.lastEvent ? ` (last: ${input.lastEvent})` : ""}. Delivery date still ${input.etaState}.`,
    ``,
    `What has already happened`,
    `  • Case opened and owner assigned.`,
  ];
  if (input.pendingDraftAgeMinutes !== null) {
    lines.push(`  • Draft customer update prepared; waiting for approval (${input.pendingDraftAgeMinutes} min).`);
  }
  lines.push(
    `  • ${input.missedAcks} reminder(s) sent so far.`,
    `Not done yet: acknowledgement${input.pendingDraftAgeMinutes !== null ? " · approval of draft" : ""} · contact with the courier`,
    `Next automatic check: ${input.nextCheckAt}.`,
  );
  return lines.join("\n");
}