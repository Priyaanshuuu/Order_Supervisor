/**
 * Mock WhatsApp provider (doc 09 §9). Writes to a `sent_messages` log and the
 * console; the brief forbids real customer sends. Returns a provider message id
 * (wamid) so the outbox can record a reference, and supports failure injection
 * for tests (doc 06 §4 #15, #16).
 */
export interface SendResult {
  providerRef: string;
}

export type SendBehavior = "ok" | "fail" | "timeout";

export interface WhatsAppProvider {
  send(input: { to: string; text: string; idempotencyKey: string }): Promise<SendResult>;
  sent(): { to: string; text: string; idempotencyKey: string; providerRef: string }[];
}

export class MockWhatsApp implements WhatsAppProvider {
  private log: { to: string; text: string; idempotencyKey: string; providerRef: string }[] = [];
  private counter = 0;

  constructor(private behavior: SendBehavior = "ok") {}

  setBehavior(b: SendBehavior): void {
    this.behavior = b;
  }

  async send(input: { to: string; text: string; idempotencyKey: string }): Promise<SendResult> {
    if (this.behavior === "fail") throw new Error("mock provider: definitive failure");
    if (this.behavior === "timeout") throw new TimeoutError("mock provider: response timed out");

    const providerRef = `wamid.mock.${++this.counter}`;
    this.log.push({ ...input, providerRef });
    console.log(`[whatsapp] → ${input.to}: ${input.text.slice(0, 60)}… (${providerRef})`);
    return { providerRef };
  }

  sent() {
    return [...this.log];
  }
}

/** Distinguishes "ambiguous" (timeout) from "definitive failure" (doc 06 #16). */
export class TimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TimeoutError";
  }
}