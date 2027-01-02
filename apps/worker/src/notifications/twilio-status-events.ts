import { applyOtpReceipt, type Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';

// P-1490 (TRX-1265; GAP-MOD18-12): a Twilio status callback, stored by the API's
// `/webhooks/twilio-status` (signature checked, `received`, payload `{ sid, status, error_code }`
// and never a number), becomes a one-time code's delivery outcome (`applyOtpReceipt()`, migration
// 0278) for the launch measure "OTP delivery success". `notifications.deliver` runs this at the
// start of each run, next to the Resend events; a failure here is caught by the job and never
// stops the sends.
//
// `delivered` and WhatsApp's `read` are delivered; `undelivered` and `failed` are failed
// (api-coordinator, 2 Jan 2027). A receipt for a message that is no code (an admin's test SMS, a
// message sent before its id was stored) matches nothing and is marked ignored. Each event is one
// transaction, idempotent: a processed event is never claimed again, and a replayed one is refused
// by the intake. The `/webhooks/twilio-sms` rows (trusted-contact replies, MOD-13) are not touched:
// they are `sms.inbound`, taken by `take_trusted_reply()`.

type Run = <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;

export type TwilioStatusOutcome = 'delivered' | 'failed' | 'no_match' | 'unreadable' | 'error';

interface Stored {
  id: string;
  event_type: string;
  payload: unknown;
  received_at: Date | string;
}

const SID = /^(SM|MM)[0-9a-f]{32}$/;

/** What one stored event means for its code: the outcome and the message, or unreadable. */
export const decideTwilioStatus = (
  eventType: string,
  payload: unknown,
): { kind: 'apply'; outcome: 'delivered' | 'failed'; sid: string } | { kind: 'unreadable' } => {
  const sid = (payload as { sid?: unknown } | null)?.sid;
  if (typeof sid !== 'string' || !SID.test(sid)) return { kind: 'unreadable' };
  switch (eventType) {
    case 'sms.status.delivered':
    case 'sms.status.read':
      return { kind: 'apply', outcome: 'delivered', sid };
    case 'sms.status.undelivered':
    case 'sms.status.failed':
      return { kind: 'apply', outcome: 'failed', sid };
    default:
      return { kind: 'unreadable' };
  }
};

/** An error's kind for the event row: its SQLSTATE along the `cause` chain, else its name. */
const kindOf = (error: unknown): string => {
  for (let e: unknown = error; e; e = (e as { cause?: unknown }).cause) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return error instanceof Error ? error.name : 'unknown';
};

const finish = (tx: Tx, id: string, outcome: TwilioStatusOutcome, error: string | null) =>
  tx.execute(sql`
    UPDATE webhook_events
       SET status = ${error ? 'failed' : outcome === 'no_match' ? 'ignored' : 'processed'},
           processed_at = now(), attempts = attempts + 1, last_error = ${error},
           attempt_log = attempt_log || ${JSON.stringify([{ at: new Date().toISOString(), outcome }])}::jsonb
     WHERE id = ${id}::uuid`);

/**
 * One stored Twilio status event claimed and applied in its own transaction, or null when none
 * waits. The receipt is applied in a savepoint: if it throws, the event is marked failed with the
 * error's kind and the ones behind it still run.
 */
export const takeTwilioStatusEvent = (
  run: Run,
  onlyIds?: readonly string[],
): Promise<TwilioStatusOutcome | null> =>
  run(async (tx) => {
    const scope = onlyIds ? `{${onlyIds.join(',')}}` : null;
    const [row] = (await tx.execute(sql`
      SELECT id::text AS id, event_type, payload, received_at FROM webhook_events
       WHERE provider = 'twilio' AND status = 'received' AND signature_valid
         AND event_type LIKE 'sms.status.%'
         AND (${scope}::uuid[] IS NULL OR id = ANY (${scope}::uuid[]))
       ORDER BY received_at, id
       LIMIT 1
       FOR UPDATE SKIP LOCKED`)) as unknown as Stored[];
    if (!row) return null;
    const decision = decideTwilioStatus(row.event_type, row.payload);
    if (decision.kind === 'unreadable') {
      await finish(tx, row.id, 'unreadable', 'unreadable');
      return 'unreadable';
    }
    let matched: boolean;
    try {
      matched = await tx.transaction((inner) =>
        applyOtpReceipt(inner, {
          provider: 'twilio',
          providerMessageId: decision.sid,
          outcome: decision.outcome,
          at: new Date(row.received_at),
        }),
      );
    } catch (error) {
      await finish(tx, row.id, 'error', kindOf(error));
      return 'error';
    }
    const outcome = matched ? decision.outcome : 'no_match';
    await finish(tx, row.id, outcome, null);
    return outcome;
  });

/**
 * Every waiting Twilio status event, until none is left or `stop()`; the count per outcome.
 * `onlyIds` is for tests only: those events alone; absent, every one.
 */
export const processTwilioStatusEvents = async (
  run: Run,
  stop: () => boolean,
  onlyIds?: readonly string[],
): Promise<Partial<Record<TwilioStatusOutcome, number>>> => {
  const counts: Partial<Record<TwilioStatusOutcome, number>> = {};
  while (!stop()) {
    const outcome = await takeTwilioStatusEvent(run, onlyIds);
    if (!outcome) break;
    counts[outcome] = (counts[outcome] ?? 0) + 1;
  }
  return counts;
};
