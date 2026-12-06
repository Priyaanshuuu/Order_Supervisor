import { Suspense } from "react";
import Link from "next/link";
import { connection } from "next/server";
import { listApprovals, listCases, reportForCase, type CaseRow } from "./_lib/queries";
import { approveMessage, rejectMessage, claimCase, acknowledgeCase, dispatchMessages } from "./actions";

export const metadata = {
  title: "Order Operations Supervisor",
  description: "Merchant control plane: approve customer messages, see the proof of work.",
};

/**
 * The dashboard landing page (doc 02 §9). Static shell (header + explanation)
 * with uncached, per-request sections streamed behind <Suspense> — required
 * because Cache Components is enabled (doc: caching.md).
 */
export default function Page() {
  return (
    <main className="mx-auto max-w-5xl px-6 py-10 font-sans">
      <Header />
      <Suspense fallback={<Section label="Approval queue" note="loading…" />}>
        <ApprovalQueue />
      </Suspense>
      <Suspense fallback={<Section label="Cases" note="loading…" />}>
        <CaseBoard />
      </Suspense>
      <Suspense fallback={<Section label="Report" note="loading…" />}>
        <ProofOfWork />
      </Suspense>
      <Footer />
    </main>
  );
}

function Header() {
  return (
    <header className="mb-8">
      <h1 className="text-2xl font-semibold tracking-tight">Order Operations Supervisor</h1>
      <p className="mt-1 text-sm text-zinc-500">
        Nobody has to chase. One owner per late order; every customer message needs approval.
      </p>
      <form action={dispatchMessages} className="mt-4">
        <button
          type="submit"
          className="rounded-full border border-zinc-300 px-4 py-1.5 text-sm hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-900"
        >
          Dispatch approved messages (mock WhatsApp)
        </button>
      </form>
    </header>
  );
}

function Section({ label, note, children }: { label: string; note?: string; children?: React.ReactNode }) {
  return (
    <section className="mb-10">
      <h2 className="mb-3 text-lg font-medium">{label}</h2>
      {note ? <p className="text-sm text-zinc-400">{note}</p> : null}
      {children}
    </section>
  );
}

async function ApprovalQueue() {
  await connection(); // per-request data: never prerendered
  const approvals = await listApprovals();

  return (
    <Section label="Approval queue" note={approvals.length ? undefined : "Nothing awaiting approval. 🎉"}>
      <ul className="space-y-4">
        {approvals.map((a) => (
          <li key={a.id} className="rounded-lg border border-zinc-200 p-4 dark:border-zinc-800">
            <div className="mb-2 flex items-center justify-between text-xs text-zinc-500">
              <span>
                Order <strong className="font-mono">{a.order}</strong> · case {a.caseId}
              </span>
              <span>
                {a.generatedBy} · facts {a.factsHash}
              </span>
            </div>
            <blockquote className="border-l-2 border-zinc-300 pl-3 text-sm leading-6 dark:border-zinc-700">
              {a.body}
            </blockquote>
            <div className="mt-3 flex gap-2">
              <form action={approveMessage}>
                <input type="hidden" name="messageId" value={a.id} />
                <input type="hidden" name="contentHash" value={a.contentHash} />
                <button className="rounded-md bg-emerald-600 px-3 py-1.5 text-sm text-white hover:bg-emerald-500">
                  Approve
                </button>
              </form>
              <form action={rejectMessage}>
                <input type="hidden" name="messageId" value={a.id} />
                <input type="hidden" name="reason" value="rejected from dashboard" />
                <button className="rounded-md border border-zinc-300 px-3 py-1.5 text-sm hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-900">
                  Reject
                </button>
              </form>
            </div>
          </li>
        ))}
      </ul>
    </Section>
  );
}

async function CaseBoard() {
  await connection();
  const cases = await listCases();

  if (cases.length === 0) {
    return <Section label="Cases" note="No cases yet. Post an order + a delay to the webhooks to open one." />;
  }

  return (
    <Section label="Cases">
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-sm">
          <thead>
            <tr className="border-b border-zinc-200 text-left text-xs uppercase tracking-wide text-zinc-500 dark:border-zinc-800">
              <th className="py-2 pr-4">Order</th>
              <th className="py-2 pr-4">Status</th>
              <th className="py-2 pr-4">Exception</th>
              <th className="py-2 pr-4">ETA</th>
              <th className="py-2 pr-4">Owner</th>
              <th className="py-2 pr-4">Handoffs</th>
              <th className="py-2 pr-4">Next follow-up</th>
              <th className="py-2" />
            </tr>
          </thead>
          <tbody>
            {cases.map((c) => (
              <CaseRowView key={c.id} c={c} />
            ))}
          </tbody>
        </table>
      </div>
    </Section>
  );
}

function CaseRowView({ c }: { c: CaseRow }) {
  const isOpen = c.status === "OPEN";
  return (
    <tr className="border-b border-zinc-100 align-top dark:border-zinc-900">
      <td className="py-2 pr-4 font-mono">{c.order}</td>
      <td className="py-2 pr-4">
        <span className={isOpen ? "text-amber-600" : "text-emerald-600"}>{c.status}</span>
      </td>
      <td className="py-2 pr-4">{c.exception}</td>
      <td className="py-2 pr-4">{c.etaState}</td>
      <td className="py-2 pr-4">{c.ownerName ?? <span className="text-zinc-400">unassigned</span>}</td>
      <td className="py-2 pr-4">{c.handoffs}</td>
      <td className="py-2 pr-4 text-xs text-zinc-500">{c.nextDueAt ? new Date(c.nextDueAt).toLocaleString() : "—"}</td>
      <td className="py-2">
        {isOpen ? (
          <div className="flex gap-2">
            <form action={acknowledgeCase}>
              <input type="hidden" name="caseId" value={c.id} />
              <button className="rounded-md border border-zinc-300 px-2 py-1 text-xs hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-900">
                Acknowledge
              </button>
            </form>
            <form action={claimCase}>
              <input type="hidden" name="caseId" value={c.id} />
              <input type="hidden" name="expectedVersion" value={c.version} />
              <button className="rounded-md border border-zinc-300 px-2 py-1 text-xs hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-900">
                Take over
              </button>
            </form>
          </div>
        ) : null}
      </td>
    </tr>
  );
}

async function ProofOfWork() {
  await connection();
  const cases = await listCases();
  const target = cases.find((c) => c.status === "OPEN") ?? cases[0];
  if (!target) {
    return <Section label="Report — proof of work" note="A report appears here once a case exists." />;
  }
  const report = await reportForCase(target.id);
  if (!report) return <Section label="Report — proof of work" note="No report." />;

  return (
    <Section label={`Report — proof of work · ${report.order}`}>
      <div className="grid gap-6 sm:grid-cols-2">
        <div className="rounded-lg border border-zinc-200 p-4 dark:border-zinc-800">
          <dl className="space-y-1 text-sm">
            <Row label="Status" value={report.status} />
            <Row label="Owner" value={report.owner ?? "unassigned"} />
            <Row label="Handoffs" value={String(report.handoffs)} />
            <Row label="Customer messages sent" value={String(report.customerMessagesSent)} />
          </dl>

          <h3 className="mt-4 text-xs font-semibold uppercase tracking-wide text-zinc-500">Known</h3>
          <ul className="mt-1 space-y-1 text-sm">
            {report.known.map((k) => (
              <li key={k}>✅ {k}</li>
            ))}
          </ul>
          <h3 className="mt-4 text-xs font-semibold uppercase tracking-wide text-zinc-500">Unknown</h3>
          <ul className="mt-1 space-y-1 text-sm">
            {report.unknown.map((u) => (
              <li key={u}>❓ {u}</li>
            ))}
          </ul>
        </div>

        <div className="rounded-lg border border-zinc-200 p-4 dark:border-zinc-800">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-zinc-500">Trace (inputs → decisions → actions)</h3>
          <ol className="mt-2 space-y-1 text-sm">
            {report.timeline.map((t) => (
              <li key={t.seq} className="flex gap-3">
                <span className="w-8 shrink-0 text-right font-mono text-xs text-zinc-400">{t.seq}</span>
                <span className="shrink-0 rounded bg-zinc-100 px-1.5 text-[10px] uppercase leading-5 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
                  {t.kind}
                </span>
                <span>{t.summary}</span>
              </li>
            ))}
          </ol>
        </div>
      </div>

      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        <div>
          <h3 className="text-xs font-semibold uppercase tracking-wide text-zinc-500">Drafts</h3>
          <ul className="mt-1 space-y-2 text-sm">
            {report.drafts.length === 0 ? <li className="text-zinc-400">none</li> : null}
            {report.drafts.map((d) => (
              <li key={d.id} className="rounded border border-zinc-200 p-2 dark:border-zinc-800">
                <span className="font-mono text-xs text-zinc-500">{d.id} · {d.status} · {d.generatedBy}</span>
                <p className="mt-1">{d.body}</p>
              </li>
            ))}
          </ul>
        </div>
        <div>
          <h3 className="text-xs font-semibold uppercase tracking-wide text-zinc-500">Notes &amp; reports</h3>
          <ul className="mt-1 space-y-2 text-sm">
            {report.notes.length === 0 ? <li className="text-zinc-400">none</li> : null}
            {report.notes.map((n, i) => (
              <li key={i} className="rounded border border-zinc-200 p-2 dark:border-zinc-800">
                <span className="text-xs uppercase text-zinc-500">{n.kind}</span>
                <pre className="mt-1 whitespace-pre-wrap font-sans text-xs">{n.body}</pre>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </Section>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-4">
      <dt className="text-zinc-500">{label}</dt>
      <dd className="text-right">{value}</dd>
    </div>
  );
}

function Footer() {
  return (
    <footer className="mt-12 border-t border-zinc-200 pt-4 text-xs text-zinc-500 dark:border-zinc-800">
      Pilot scope: one order feed, one courier feed, simulated clock, approval-gated messaging.{" "}
      <Link className="underline" href="/api/healthz">
        /api/healthz
      </Link>
    </footer>
  );
}
