import type { FactsPacketV1 } from "./facts";

/**
 * Report generation (doc 05 §9): DETERMINISTIC ReportData assembled from state,
 * with the LLM contributing only narrative lines (already in the decision).
 * Reminders use a deterministic digest — no LLM on timer ticks.
 */

export interface ReportData {
  order: string;
  current_status: string;
  latest_courier: string | null;
  timeline: { at: string; ref: string; source: string; text: string }[];
  sources: string[];
  known: string[];
  unknown: string[];
  conflicts: string[];
  conclusion: string;
  reasoning: string;
  owner: string | null;
  handoffs: number;
  actions_taken: string[];
  pending_actions: string[];
  recommended_next_action: string;
  next_follow_up_at: string | null;
  draft_awaiting_approval: boolean;
}

export interface ReportInput {
  packet: FactsPacketV1;
  /** Narrative contributed by the agent (deterministic if template). */
  narrative: { summary: string; why: string; next_step: string };
  owner: string | null;
  handoffs: number;
  actionsTaken: string[];
  pendingActions: string[];
  nextFollowUpAt: string | null;
  draftAwaitingApproval: boolean;
  generatedAt: string;
  trigger: string;
}

export function buildReportData(input: ReportInput): ReportData {
  const { packet } = input;
  const sources = [...new Set(packet.timeline.map((t) => t.source))];
  const latest = packet.timeline.length ? packet.timeline[packet.timeline.length - 1] : null;

  return {
    order: packet.order.id,
    current_status: `${packet.order.exception} · payment ${packet.order.payment_status} · ETA ${packet.eta.state}`,
    latest_courier: latest ? latest.text : null,
    timeline: packet.timeline.map((t) => ({ at: t.at, ref: t.ref, source: t.source, text: t.text })),
    sources,
    known: packet.known,
    unknown: packet.unknown,
    conflicts: packet.conflicts,
    conclusion: input.narrative.summary,
    reasoning: input.narrative.why,
    owner: input.owner,
    handoffs: input.handoffs,
    actions_taken: input.actionsTaken,
    pending_actions: input.pendingActions,
    recommended_next_action: input.narrative.next_step,
    next_follow_up_at: input.nextFollowUpAt,
    draft_awaiting_approval: input.draftAwaitingApproval,
  };
}

/** Render the deterministic report as Markdown (the human-readable artifact). */
export function renderMarkdown(data: ReportData, meta: { generatedAt: string; trigger: string; version: number }): string {
  const line = (label: string, value: string) => `${label.padEnd(16)}${value}`;
  const rows = [
    `ORDER EXCEPTION REPORT · ${data.order} · ${meta.version > 1 ? `v${meta.version} (FINAL)` : "v1"}`,
    `Generated ${meta.generatedAt} · trigger: ${meta.trigger}`,
    ``,
    line("STATUS", data.current_status),
    line("OWNER", data.owner ?? "unassigned"),
    line("HANDOFFS", String(data.handoffs)),
    line("NEXT FOLLOW-UP", data.next_follow_up_at ?? "none"),
    ``,
    `KNOWN`,
    ...data.known.map((k) => `  OK  ${k}`),
    `UNKNOWN`,
    ...data.unknown.map((u) => `  ??  ${u}`),
    data.conflicts.length ? [`CONFLICTS`, ...data.conflicts.map((c) => `  !!  ${c}`)] : [`CONFLICTS     none`],
    ``,
    `TIMELINE`,
    ...data.timeline.map((t) => `  ${t.at}  ${t.ref}  ${t.source}  ${t.text}`),
    ``,
    `ASSESSMENT  ${data.conclusion}`,
    `WHY         ${data.reasoning}`,
    `ACTIONS     ${data.actions_taken.join(" · ") || "none"}`,
    `PENDING     ${data.pending_actions.join(" · ") || "none"}`,
    `NEXT STEP   ${data.recommended_next_action}`,
    data.draft_awaiting_approval ? `DRAFT       awaiting approval` : `DRAFT       none`,
  ];
  return rows.join("\n");
}