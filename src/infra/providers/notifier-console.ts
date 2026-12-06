/**
 * Console notifier (mock staff notification — doc 09 §9). In the pilot, staff
 * notifications are outbox rows dispatched to the console; no external channel.
 */
export interface Notification {
  to: string;
  template: string;
  body?: string;
  caseId?: string;
}

export interface Notifier {
  notify(n: Notification): Promise<void>;
}

export class ConsoleNotifier implements Notifier {
  private lines: string[] = [];

  async notify(n: Notification): Promise<void> {
    const line = `[notify] to=${n.to} template=${n.template}${n.caseId ? ` case=${n.caseId}` : ""}${
      n.body ? ` — ${n.body}` : ""
    }`;
    this.lines.push(line);
    console.log(line);
  }

  /** Captured notifications (used by tests to assert without stdout). */
  captured(): string[] {
    return [...this.lines];
  }
}

/** Collects notifications in memory only (deterministic tests / replay). */
export class RecordingNotifier implements Notifier {
  readonly notifications: Notification[] = [];
  async notify(n: Notification): Promise<void> {
    this.notifications.push(n);
  }
}
