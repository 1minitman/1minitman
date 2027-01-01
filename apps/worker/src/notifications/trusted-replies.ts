import type { Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { trustedContactsChangedNow } from '../realtime/meetup-frames';
import type { MemberEvents } from '../realtime/member-events';
import { deliverTrustedContacts, type TrustedDeps } from './trusted-contacts';

// MOD-13-API-07 (P-0586; MOD-13 plan rules 14, 15, 28; TRX-371): a trusted contact's YES / STOP
// reply, stored by the API's `/webhooks/twilio-sms` as a `received` Twilio `sms.inbound` event
// (GAP-MOD00-29: the worker picks up received rows). `take_trusted_reply()` (migration 0180)
// claims one and applies it in one transaction: YES opts in where the opt-in was sent; STOP opts
// out every live contact with the number, revokes their shares and suppresses their queued
// messages; Twilio's Advanced Opt-Out sends the confirmation (GAP-MOD13-21). `notifications.deliver`
// runs this before its sender pass, so a STOP stops what was queued before it can go out.

export type TrustedReplyOutcome = 'opted_in' | 'opted_out' | 'noted' | 'no_contact' | 'unreadable';

export interface TrustedReplyStep {
  event: string;
  outcome: TrustedReplyOutcome;
  /** The sender's last four digits, or null for an unreadable event (rule 28). */
  last4: string | null;
}

type Run = <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;

/**
 * One stored reply applied, or null when none is waiting. P-1367: with `events`, each contact the
 * reply opted in or out hears `trusted_contact.updated` after the commit (to its member only); the
 * number of frames not published is added to `failed`.
 */
export const takeTrustedReply = async (
  run: Run,
  events?: MemberEvents | null,
  failed?: { frames: number },
): Promise<TrustedReplyStep | null> => {
  const { step, frames } = await run(async (tx) => {
    const rows = (await tx.execute(sql`SELECT take_trusted_reply() AS step`)) as unknown as {
      step: TrustedReplyStep | null;
    }[];
    const taken = rows[0]?.step ?? null;
    const changed =
      events && (taken?.outcome === 'opted_in' || taken?.outcome === 'opted_out')
        ? await trustedContactsChangedNow(tx)
        : [];
    return { step: taken, frames: changed };
  });
  if (events && frames.length > 0) {
    const missed = await events.publish(frames);
    if (failed) failed.frames += missed;
  }
  return step;
};

/** Every waiting reply, until none is left or `stop()`; the count per outcome. */
export const applyTrustedReplies = async (
  run: Run,
  stop: () => boolean,
  events?: MemberEvents | null,
): Promise<Partial<Record<TrustedReplyOutcome | 'frames_unpublished', number>>> => {
  const counts: Partial<Record<TrustedReplyOutcome | 'frames_unpublished', number>> = {};
  const failed = { frames: 0 };
  while (!stop()) {
    const step = await takeTrustedReply(run, events, failed);
    if (!step) break;
    counts[step.outcome] = (counts[step.outcome] ?? 0) + 1;
  }
  if (failed.frames > 0) counts.frames_unpublished = failed.frames;
  return counts;
};

/**
 * The trusted-contact pass of `notifications.deliver`: the stored replies first, then the sender,
 * so a STOP suppresses what was queued for the contact before it can go out.
 */
export const trustedContactsPass = async (
  run: Run,
  deps: TrustedDeps,
  stop: () => boolean,
): Promise<{
  replies: Partial<Record<TrustedReplyOutcome | 'frames_unpublished', number>>;
  messages: Record<string, number>;
}> => {
  const replies = await applyTrustedReplies(run, stop, deps.events);
  const messages = await deliverTrustedContacts(run, deps, stop);
  return { replies, messages };
};
