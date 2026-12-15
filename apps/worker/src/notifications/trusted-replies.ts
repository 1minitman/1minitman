import type { Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { deliverTrustedContacts, type TrustedDeps } from './trusted-contacts';

// MOD-13-API-07 (P-0586; MOD-13 plan rules 14, 15, 28; TRX-371): a trusted contact's YES / STOP
// reply, stored by the API's `/webhooks/twilio-sms` as a `received` Twilio `sms.inbound` event
// (GAP-MOD00-29: the worker picks up received rows). `take_trusted_reply()` (migration 0180)
// claims one and applies it in one transaction: YES opts in where the opt-in was sent; STOP opts
// out every live contact with the number, revokes their shares, suppresses their queued messages
// and queues one confirmation. `notifications.deliver` runs this before its sender pass, so a STOP
// stops what was queued and its confirmation goes out in the same run.

export type TrustedReplyOutcome = 'opted_in' | 'opted_out' | 'noted' | 'no_contact' | 'unreadable';

export interface TrustedReplyStep {
  event: string;
  outcome: TrustedReplyOutcome;
  /** The sender's last four digits, or null for an unreadable event (rule 28). */
  last4: string | null;
}

type Run = <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;

/** One stored reply applied, or null when none is waiting. */
export const takeTrustedReply = (run: Run): Promise<TrustedReplyStep | null> =>
  run(async (tx) => {
    const rows = (await tx.execute(sql`SELECT take_trusted_reply() AS step`)) as unknown as {
      step: TrustedReplyStep | null;
    }[];
    return rows[0]?.step ?? null;
  });

/** Every waiting reply, until none is left or `stop()`; the count per outcome. */
export const applyTrustedReplies = async (
  run: Run,
  stop: () => boolean,
): Promise<Partial<Record<TrustedReplyOutcome, number>>> => {
  const counts: Partial<Record<TrustedReplyOutcome, number>> = {};
  while (!stop()) {
    const step = await takeTrustedReply(run);
    if (!step) break;
    counts[step.outcome] = (counts[step.outcome] ?? 0) + 1;
  }
  return counts;
};

/**
 * The trusted-contact pass of `notifications.deliver`: the stored replies first, then the sender,
 * so a STOP suppresses what was queued for the contact before it can go out, and its confirmation
 * goes out in the same pass.
 */
export const trustedContactsPass = async (
  run: Run,
  deps: TrustedDeps,
  stop: () => boolean,
): Promise<{
  replies: Partial<Record<TrustedReplyOutcome, number>>;
  messages: Record<string, number>;
}> => {
  const replies = await applyTrustedReplies(run, stop);
  const messages = await deliverTrustedContacts(run, deps, stop);
  return { replies, messages };
};
