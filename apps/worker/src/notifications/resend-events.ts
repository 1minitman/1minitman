import type { Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';

// P-0828 (TRX-602; MOD-11 rule 13): a Resend `email.bounced` or `email.complained` event, stored
// by the API's `/webhooks/resend` (verified with Svix, `received`), becomes an `email_suppressions`
// row: a hard bounce (`hard_bounce`) or a complaint (`complaint`). `notifications.deliver` runs this
// at the start of each run, before it sends, so a bounced address is not mailed again; a failure
// here is caught by the job and never stops the mail (coordinator, 22 Dec 2026).
//
// Which bounces suppress (coordinator, 22 Dec 2026, from Resend's documentation:
// resend.com/docs/webhooks/emails/bounced, /docs/dashboard/webhooks/event-types and
// /docs/dashboard/emails/email-bounces). `email.bounced` "occurs whenever the recipient's mail
// server permanently rejected the email", with `data.bounce.type`: `Permanent` (a hard bounce),
// `Transient` or `Temporary` (a soft one), or `Undetermined`. Soft failures have their own event,
// `email.delivery_delayed`, which is not subscribed. So a bounce suppresses when its type is
// `Permanent` or absent; `Transient`, `Temporary` and `Undetermined` are marked processed and
// counted, never suppressed: a real hard bounce comes again as `Permanent`.
//
// The address is stored as the unsubscribe path stores it (migration 0192: `users.email`, which is
// lower-cased and trimmed by its CHECK; the column is citext), so lookups match. An existing
// `unsubscribe_marketing` row is raised to the bounce or complaint, because transactional mail must
// stop too; `hard_bounce`, `complaint` and `manual` rows are kept as they are. The row is written
// only through the SECURITY DEFINER record_email_suppression() (P-1354, TRX-1129, migration 0362):
// app_worker holds no INSERT on `email_suppressions`. Each event is one transaction, idempotent: a
// processed event is never claimed again, and a replayed one is refused by the intake. Nothing here
// logs an address: only event ids, outcomes and counts (rule 23).

type Run = <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;

export type ResendEventOutcome =
  'suppressed' | 'soft_bounce' | 'not_handled' | 'unreadable' | 'failed';

/** The bounce types that suppress, as Resend names them; an absent type counts as permanent. */
const PERMANENT = 'Permanent';

interface Stored {
  id: string;
  event_type: string;
  payload: unknown;
}

const recipientsOf = (payload: unknown): string[] | null => {
  const data = (payload as { data?: { to?: unknown } } | null)?.data;
  const to = data?.to;
  const list = typeof to === 'string' ? [to] : Array.isArray(to) ? to : null;
  if (!list) return null;
  const addresses = list
    .filter((a): a is string => typeof a === 'string')
    .map((a) => a.trim().toLowerCase())
    .filter((a) => a.includes('@'));
  return addresses.length > 0 ? addresses : null;
};

const bounceTypeOf = (payload: unknown): string | null => {
  const type = (payload as { data?: { bounce?: { type?: unknown } } } | null)?.data?.bounce?.type;
  return typeof type === 'string' ? type : null;
};

/** What one stored event does: the suppression reason, or why it suppresses nothing. */
export const decideResendEvent = (
  eventType: string,
  payload: unknown,
):
  | { kind: 'suppress'; reason: 'hard_bounce' | 'complaint'; addresses: string[] }
  | { kind: Exclude<ResendEventOutcome, 'suppressed' | 'failed'> } => {
  if (eventType !== 'email.bounced' && eventType !== 'email.complained') {
    return { kind: 'not_handled' };
  }
  const addresses = recipientsOf(payload);
  if (!addresses) return { kind: 'unreadable' };
  if (eventType === 'email.complained') return { kind: 'suppress', reason: 'complaint', addresses };
  const type = bounceTypeOf(payload);
  if (type !== null && type !== PERMANENT) return { kind: 'soft_bounce' };
  return { kind: 'suppress', reason: 'hard_bounce', addresses };
};

/** An error's kind for the event row: its SQLSTATE along the `cause` chain, else its name. */
const kindOf = (error: unknown): string => {
  for (let e: unknown = error; e; e = (e as { cause?: unknown }).cause) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return error instanceof Error ? error.name : 'unknown';
};

/** Marks the claimed event done: its status, the attempt, and an `attempt_log` entry. */
const finish = (tx: Tx, id: string, outcome: ResendEventOutcome, error: string | null) =>
  tx.execute(sql`
    UPDATE webhook_events
       SET status = ${error ? 'failed' : outcome === 'not_handled' ? 'ignored' : 'processed'},
           processed_at = now(), attempts = attempts + 1, last_error = ${error},
           attempt_log = attempt_log || ${JSON.stringify([{ at: new Date().toISOString(), outcome }])}::jsonb
     WHERE id = ${id}::uuid`);

/**
 * One stored Resend event claimed and applied in its own transaction, or null when none waits. The
 * suppressions are written in a savepoint: if they throw, only they are undone and the event is
 * marked failed with the error's kind, so one bad event never holds back the ones behind it
 * (reviewer, #801).
 */
export const takeResendEvent = (
  run: Run,
  onlyIds?: readonly string[],
): Promise<ResendEventOutcome | null> =>
  run(async (tx) => {
    const scope = onlyIds ? `{${onlyIds.join(',')}}` : null;
    const [row] = (await tx.execute(sql`
      SELECT id::text AS id, event_type, payload FROM webhook_events
       WHERE provider = 'resend' AND status = 'received' AND signature_valid
         AND (${scope}::uuid[] IS NULL OR id = ANY (${scope}::uuid[]))
       ORDER BY received_at, id
       LIMIT 1
       FOR UPDATE SKIP LOCKED`)) as unknown as Stored[];
    if (!row) return null;
    const decision = decideResendEvent(row.event_type, row.payload);
    if (decision.kind !== 'suppress') {
      await finish(tx, row.id, decision.kind, decision.kind === 'unreadable' ? 'unreadable' : null);
      return decision.kind;
    }
    try {
      await tx.transaction(async (inner) => {
        for (const address of decision.addresses) {
          await inner.execute(sql`
            SELECT record_email_suppression(${address}::citext, ${decision.reason}::text)`);
        }
      });
    } catch (error) {
      await finish(tx, row.id, 'failed', kindOf(error));
      return 'failed';
    }
    await finish(tx, row.id, 'suppressed', null);
    return 'suppressed';
  });

/**
 * Every waiting Resend event, until none is left or `stop()`; the count per outcome. `onlyIds` is
 * for tests only (P-1461): those events alone; absent, every one.
 */
export const processResendEvents = async (
  run: Run,
  stop: () => boolean,
  onlyIds?: readonly string[],
): Promise<Partial<Record<ResendEventOutcome, number>>> => {
  const counts: Partial<Record<ResendEventOutcome, number>> = {};
  while (!stop()) {
    const outcome = await takeResendEvent(run, onlyIds);
    if (!outcome) break;
    counts[outcome] = (counts[outcome] ?? 0) + 1;
  }
  return counts;
};
