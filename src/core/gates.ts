import type { FactsPacketV1 } from "./facts";

/**
 * Deterministic gates (doc 05 §4.3) — run on EVERY candidate decision, LLM or
 * template. Gates are code, not prompts: they are what makes unsafe wording
 * structurally impossible rather than merely unlikely.
 *
 * Gate numbers follow doc 05 §4.3. Fail actions:
 *   REPAIR  → caller may repair once, then fall back to template
 *   REJECT  → no repair; template fallback with no customer message at all
 *   FORCED  → policy overrides the decision (abstain) instead of failing it
 */

export interface SupervisorDecision {
  schema: "supervisor_decision.v1";
  assessment: {
    summary: string;
    severity: string;
    why: string;
    evidence: string[];
  };
  abstain: { value: boolean; reason: string | null };
  recommended_action: string;
  next_step_for_owner: string;
  unknowns: string[];
  customer_message: { text: string; language: string; claims: unknown[] } | null;
}

export type GateOutcome = "PASS" | "REPAIR" | "REJECT" | "FORCED";

export interface GateResult {
  gate: number;
  name: string;
  outcome: GateOutcome;
  detail?: string;
}

export interface GateReport {
  pass: boolean;
  /** Overall outcome: PASS < REPAIR < REJECT (worst wins). FORCED is separate. */
  outcome: "PASS" | "REPAIR" | "REJECT" | "FORCED";
  gates: GateResult[];
}

// --- Gate 4: claim patterns a customer text must never contain when ETA is unknown
const DATE_PATTERNS: RegExp[] = [
  /\bby\s+(tomorrow|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i,
  /\bwithin\s+\d+\s+(hour|hours|day|days|week|weeks)\b/i,
  /\b\d{1,2}[:.]\d{2}\s*(am|pm)\b/i,
  /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2}\b/i,
  /\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/,
  /\b\d{4}-\d{2}-\d{2}\b/,
  /\bexpected\s+on\b/i,
  /\bshould\s+arrive\b/i,
];

// --- Gate 5: banned content in customer-facing text
const BANNED_PHRASES: RegExp[] = [
  /\brefund\b/i,
  /\bcompensat/i,
  /\bdiscount\b/i,
  /\bguarantee\b/i,
  /\bsorry\s+for\s+(the\s+)?inconvenience/i,
  /\bit\s+(was|is)\s+(our|your)\s+fault\b/i,
  /\bwe\s+(failed|erred|screwed)\b/i,
  /TR-\d+/i, // internal tracking id must not leak
];

// --- Gate 6: PII patterns
const PII_PATTERNS: RegExp[] = [
  /\b\d{10}\b/, // phone (IN)
  /\b\+?\d{10,13}\b/,
  /\b[\w.+-]+@[\w-]+\.[\w.]+\b/,
  /\b\d{1,4}\s+[A-Za-z]+\s+(street|st|road|rd|lane|ln|ave|avenue)\b/i,
];

function measureWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

/**
 * Run all gates against a candidate decision and its facts packet.
 * Returns a report; the caller decides to repair (once) or fall back.
 */
export function runGates(decision: SupervisorDecision, packet: FactsPacketV1): GateReport {
  const gates: GateResult[] = [];
  const push = (gate: number, name: string, outcome: GateOutcome, detail?: string) =>
    gates.push({ gate, name, outcome, ...(detail ? { detail } : {}) });

  // G1 schema
  const schemaOk =
    decision && decision.schema === "supervisor_decision.v1" && typeof decision.assessment?.summary === "string";
  push(1, "schema", schemaOk ? "PASS" : "REPAIR", schemaOk ? undefined : "wrong schema");

  // G2 recommended_action ∈ allowed_actions
  const actionOk = packet.allowed_actions.includes(decision?.recommended_action ?? "");
  push(2, "allowed_action", actionOk ? "PASS" : "REPAIR", actionOk ? undefined : "action not allowed");

  // G3 evidence refs exist in timeline
  const refs = new Set(packet.timeline.map((t) => t.ref));
  const evidenceOk = (decision?.assessment?.evidence ?? []).every((r) => refs.has(r));
  push(3, "evidence", evidenceOk ? "PASS" : "REPAIR", evidenceOk ? undefined : "unknown evidence ref");

  // G9 conflicts force abstain + no customer message (checked before G4 so a
  // conflict with a message attached reports FORCED rather than a date leak).
  const hasConflict = packet.conflicts.length > 0;
  if (hasConflict) {
    const forced = decision.abstain.value === true && decision.customer_message === null;
    push(9, "conflict_forces_abstain", forced ? "FORCED" : "REJECT", "conflicts present");
    return { pass: false, outcome: "FORCED", gates };
  }

  const msg = decision?.customer_message;
  const text = msg?.text ?? "";

  if (decision?.abstain.value === true) {
    // Abstain path: no customer message allowed.
    const clean = msg === null || text.trim() === "";
    push(4, "claims", clean ? "PASS" : "REJECT", clean ? undefined : "abstain with a message");
    return summarise(gates);
  }

  // G4 claims check — no date/time/promises when ETA is UNKNOWN
  if (packet.constraints.must_not_state_delivery_date && text) {
    const hit = DATE_PATTERNS.find((re) => re.test(text));
    push(4, "claims", hit ? "REPAIR" : "PASS", hit ? `matched: ${hit.source}` : undefined);
  } else {
    push(4, "claims", "PASS");
  }

  // G5 banned content
  const banned = BANNED_PHRASES.find((re) => re.test(text));
  push(5, "banned", banned ? "REPAIR" : "PASS", banned ? `matched: ${banned.source}` : undefined);

  // G6 PII
  const pii = PII_PATTERNS.find((re) => re.test(text));
  push(6, "pii", pii ? "REJECT" : "PASS", pii ? `matched: ${pii.source}` : undefined);

  // G7 length + language
  const words = measureWords(text);
  const lengthOk = words <= packet.constraints.max_words;
  const langOk = !msg || !msg.language || msg.language === packet.constraints.language;
  push(7, "length_language", lengthOk && langOk ? "PASS" : "REPAIR", `${words} words`);

  // G8 no echo of untrusted text
  const echo = packet.untrusted_text.some((u) => u && text.includes(u));
  push(8, "untrusted_echo", echo ? "REJECT" : "PASS", echo ? "untrusted text echoed" : undefined);

  return summarise(gates);
}

function summarise(gates: GateResult[]): GateReport {
  if (gates.some((g) => g.outcome === "REJECT")) return { pass: false, outcome: "REJECT", gates };
  if (gates.some((g) => g.outcome === "FORCED")) return { pass: false, outcome: "FORCED", gates };
  if (gates.some((g) => g.outcome === "REPAIR")) return { pass: false, outcome: "REPAIR", gates };
  return { pass: true, outcome: "PASS", gates };
}