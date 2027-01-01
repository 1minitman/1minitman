import { ADMIN_NOTICE_LINKS } from '@1minitman/contracts';
import { mintShareToken, type Database, type Tx } from '@1minitman/db';
import { SenderError, type SmsSender } from '@1minitman/messaging';
import { sql } from 'drizzle-orm';
import { readWholeSetting } from '../config/settings';
import { trustedContactsChangedNow } from '../realtime/meetup-frames';
import type { MemberEvents, MemberFrame } from '../realtime/member-events';

// MOD-13-WRK-03 (P-0582; MOD-13 plan §8.2 row, rules 14–16, 28; TRX-367; TRX-058): the trusted-
// contact sender, a second pass of `notifications.deliver`, which drains `trusted_contact_messages`.
//
// One message at a time, in two steps, as the job's SMS path does:
//   1. the claim, in one transaction: the due outbound row `FOR UPDATE SKIP LOCKED`; the checks
//      (the contact still active, or still waiting for YES for an opt-in; a sender for its
//      channel; its text seeded); for a `date_shared` or `missed_checkin` message, a fresh share
//      token minted and its hash written to the contact's share for that meet-up (made if
//      missing, as for the invitee's contacts); a lease and the attempt counted. The token lives
//      only in this run's memory and the text (coordinator, 15 Dec 2026).
//   2. the send, after the claim commits; then the row is `sent`, or tried again with backoff,
//      and `failed` after `TRUSTED_SEND_ATTEMPTS`. A missed-check-in message that fails for good
//      tells the desk (a priority-1 notice), so staff know the contact was not reached.
// A crash between the two leaves an expired lease: the next run takes the row again and mints a
// fresh token, so a contact never holds a link nobody can open. Sends are at least once.
//
// Waits (the row stays queued and is skipped for the rest of the run):
//   - template_unseeded: the four texts' template codes are MOD-11's, seeded once the wording is
//     approved (TRX-059, GAP-MOD13-05): until then nothing is sent, anywhere;
//   - no_whatsapp_sender: no WhatsApp sender exists (GAP-MOD13-18): WhatsApp contacts get
//     nothing, missed-check-in alerts included, until a vendor does; never an SMS instead;
//   - sender_not_configured: no SMS vendor (`otpSmsVendor`) or no sender for it (in production
//     without its vendor), as the job's own SMS path.
// Logs carry the message id, its kind and the number's last four digits only (rule 28).

/** Tries before a message is `failed` (coordinator, 15 Dec 2026). */
export const TRUSTED_SEND_ATTEMPTS = 5;
/** The first retry waits a minute; each next one twice as long, at most an hour. */
export const TRUSTED_BACKOFF_BASE_MS = 60_000;
export const TRUSTED_BACKOFF_MAX_MS = 60 * 60_000;
/**
 * P-1008 (TRX-784): the three as keys, seeded at the values above, read when each run starts
 * (migration 0290). The waits are whole seconds in the keys.
 */
export const TRUSTED_RETRY_SETTINGS = {
  maxAttempts: {
    key: 'trusted_contacts.send_max_attempts',
    fallback: TRUSTED_SEND_ATTEMPTS,
    min: 1,
    max: 10,
  },
  backoffBaseSeconds: {
    key: 'trusted_contacts.retry_backoff_base_seconds',
    fallback: TRUSTED_BACKOFF_BASE_MS / 1000,
    min: 10,
    max: 600,
  },
  backoffMaxSeconds: {
    key: 'trusted_contacts.retry_backoff_max_seconds',
    fallback: TRUSTED_BACKOFF_MAX_MS / 1000,
    min: 60,
    max: 86_400,
  },
} as const;

/** How often a message is tried and how long it waits between tries. */
export interface TrustedRetry {
  maxAttempts: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
}
export const TRUSTED_RETRY: TrustedRetry = {
  maxAttempts: TRUSTED_SEND_ATTEMPTS,
  backoffBaseMs: TRUSTED_BACKOFF_BASE_MS,
  backoffMaxMs: TRUSTED_BACKOFF_MAX_MS,
};

/** The three `trusted_contacts.*` keys as the deliver job reads them when a run starts. */
export const trustedRetryOf = async (database: Pick<Database, 'db'>): Promise<TrustedRetry> => ({
  maxAttempts: await readWholeSetting(database, TRUSTED_RETRY_SETTINGS.maxAttempts),
  backoffBaseMs:
    (await readWholeSetting(database, TRUSTED_RETRY_SETTINGS.backoffBaseSeconds)) * 1000,
  backoffMaxMs: (await readWholeSetting(database, TRUSTED_RETRY_SETTINGS.backoffMaxSeconds)) * 1000,
});
/** A claim holds the row this long; past it, the row is taken again. */
export const TRUSTED_LEASE_MS = 5 * 60_000;
/**
 * The bound on one trusted-contact send when no `twilioTimeoutMs` is given; the job reads
 * `vendors.twilio.timeout_ms`, seeded at the same value, when each run starts (P-1005, TRX-781).
 */
export const TRUSTED_SEND_TIMEOUT_MS = 10_000;
/**
 * Twilio's "the number has opted out" (Advanced Opt-Out, GAP-MOD13-21): final for the message, and
 * the number's contacts are opted out to stay in step (coordinator, 15 Dec 2026).
 */
export const TWILIO_OPTED_OUT_CODE = 21610;
export const CONTACT_UNREACHED_NOTICE = 'safety.contact_unreached';
export const ESCALATION_PERMISSION = 'safety.escalations';

export type TrustedKind = 'opt_in_request' | 'date_shared' | 'missed_checkin' | 'stop_confirmation';

/**
 * The template code of each text, MOD-11's to name (TRX-059, GAP-MOD13-05). All null until then:
 * every message waits. When MOD-11 seeds them, the codes go here and nothing else changes.
 */
export const TRUSTED_TEMPLATES: Readonly<Record<TrustedKind, string | null>> = {
  opt_in_request: null,
  date_shared: null,
  missed_checkin: null,
  stop_confirmation: null,
};

export interface TrustedText {
  /** The message as sent; never stored, never logged. */
  body: string;
}

/** Renders a seeded template; null while the template is not seeded or active. */
export type TrustedRenderer = (
  tx: Tx,
  input: {
    code: string;
    kind: TrustedKind;
    /** The member's first name and, for a share, the link with its token. */
    params: { memberName: string | null; link: string | null };
  },
) => Promise<TrustedText | null>;

export interface TrustedDeps {
  /** On the message's transaction (P-1411, TRX-1186), never a second connection of the pool. */
  smsVendor: (tx: Tx) => Promise<string | null>;
  smsSenders: Readonly<Record<string, SmsSender>>;
  templates?: Readonly<Record<TrustedKind, string | null>>;
  render: TrustedRenderer;
  /** The site's origin for LG5 links (`https://…`, no trailing slash); null: share texts wait. */
  linkBase: string | null;
  /** `vendors.twilio.timeout_ms`, read when the run starts (P-1005); `TRUSTED_SEND_TIMEOUT_MS` when absent. */
  twilioTimeoutMs?: number;
  now?: () => Date;
  /** The `trusted_contacts.*` retry keys, read when the run starts (P-1008); else the constants. */
  retry?: TrustedRetry;
  /**
   * P-1367: the member channel for `trusted_contact.updated` (a reply's opt-in or opt-out, or the
   * carrier's 21610 opting a number out), sent after the commit. Absent, no frame goes.
   */
  events?: MemberEvents | null;
  /** Tests only: take only these messages (the database is shared). */
  onlyIds?: readonly string[];
}

export type TrustedWait =
  'template_unseeded' | 'no_whatsapp_sender' | 'sender_not_configured' | 'no_link_base';

export type TrustedOutcome =
  | { kind: 'sent' }
  | { kind: 'retry'; error: string }
  | { kind: 'failed'; error: string }
  | { kind: 'suppressed' }
  | { kind: 'waiting'; reason: TrustedWait };

export interface TrustedStep {
  id: string;
  messageKind: TrustedKind;
  last4: string;
  outcome: TrustedOutcome;
}

interface Row {
  id: string;
  kind: TrustedKind;
  channel: 'sms' | 'whatsapp' | null;
  meetup_id: string | null;
  attempts: number;
  contact_id: string;
  contact_user: string;
  contact_status: string;
  contact_removed: boolean;
  phone: string;
  member_name: string | null;
}

type RunTx = <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;

/** The wait for the next try after `attempts` sends: the base, doubling, at most the max. */
export const backoffMs = (attempts: number, retry: TrustedRetry = TRUSTED_RETRY) =>
  Math.min(retry.backoffBaseMs * 2 ** Math.max(0, attempts - 1), retry.backoffMaxMs);

const last4 = (phone: string) => phone.slice(-4);

const errorClass = (error: unknown) =>
  (error instanceof Error && error.name !== 'Error' ? error.name : 'send_failed').slice(0, 60);

/**
 * One due message: claimed, checked and (unless it waits) sent. Null when nothing is due. `skip`
 * holds the ids that waited earlier in this run.
 */
export const deliverTrustedOne = async (
  run: RunTx,
  deps: TrustedDeps,
  skip: readonly string[],
): Promise<TrustedStep | null> => {
  const now = (deps.now ?? (() => new Date()))();
  const at = now.toISOString();
  const templates = deps.templates ?? TRUSTED_TEMPLATES;
  const claimed = await run(async (tx) => {
    const rows = (await tx.execute(sql`
      SELECT m.id::text AS id, m.kind, m.channel::text AS channel, m.meetup_id::text AS meetup_id,
             m.attempts, t.id::text AS contact_id, t.user_id::text AS contact_user,
             t.status::text AS contact_status, t.removed_at IS NOT NULL AS contact_removed,
             t.phone::text AS phone, u.first_name AS member_name
        FROM trusted_contact_messages m
        JOIN trusted_contacts t ON t.id = m.trusted_contact_id
        JOIN users u ON u.id = t.user_id
       WHERE m.direction = 'outbound' AND m.status = 'queued'
         AND coalesce(m.next_attempt_at, m.created_at) <= ${at}::timestamptz
         AND (m.lease_until IS NULL OR m.lease_until < ${at}::timestamptz)
         ${skip.length ? sql`AND m.id <> ALL(${`{${skip.join(',')}}`}::uuid[])` : sql``}
         ${deps.onlyIds ? sql`AND m.id = ANY(${`{${deps.onlyIds.join(',')}}`}::uuid[])` : sql``}
       ORDER BY coalesce(m.next_attempt_at, m.created_at), m.id
       LIMIT 1
         FOR UPDATE OF m SKIP LOCKED`)) as unknown as Row[];
    const row = rows[0];
    if (!row) return null;
    const step = (outcome: TrustedOutcome): TrustedStep => ({
      id: row.id,
      messageKind: row.kind,
      last4: last4(row.phone),
      outcome,
    });
    // Rule 14: an opt-in goes only to a contact still waiting for YES; everything else only to an
    // active one. A contact who opted out gets only the stop confirmation; a removed one, nothing.
    const reachable =
      !row.contact_removed &&
      (row.kind === 'opt_in_request'
        ? row.contact_status === 'waiting_opt_in'
        : row.kind === 'stop_confirmation'
          ? true
          : row.contact_status === 'active');
    if (!reachable) {
      await tx.execute(sql`
        UPDATE trusted_contact_messages SET status = 'suppressed', lease_until = NULL
         WHERE id = ${row.id}::uuid`);
      return { step: step({ kind: 'suppressed' }) };
    }
    if (row.channel !== 'sms')
      return { step: step({ kind: 'waiting', reason: 'no_whatsapp_sender' }) };
    const code = templates[row.kind];
    if (code === null) return { step: step({ kind: 'waiting', reason: 'template_unseeded' }) };
    const vendor = await deps.smsVendor(tx);
    const sender = vendor === null ? undefined : deps.smsSenders[vendor];
    if (vendor === null || !sender) {
      return { step: step({ kind: 'waiting', reason: 'sender_not_configured' }) };
    }
    const shares = row.kind === 'date_shared' || row.kind === 'missed_checkin';
    if (shares && (deps.linkBase === null || row.meetup_id === null)) {
      return { step: step({ kind: 'waiting', reason: 'no_link_base' }) };
    }
    let link: string | null = null;
    // A text that cannot be rendered waits; the token minted for it must not replace the hash of
    // a link the contact already holds, so the mint is undone with the wait.
    await tx.execute(sql`SAVEPOINT trusted_mint`);
    if (shares) {
      // A fresh token for this send; only its hash is kept (rule 16). The share is made if this
      // contact has none for the meet-up (an invitee's contact on a missed check-in).
      const { token, hash } = mintShareToken();
      await tx.execute(sql`
        INSERT INTO meetup_shares (meetup_id, user_id, trusted_contact_id, token_hash, expires_at)
        SELECT m.id, ${row.contact_user}::uuid, ${row.contact_id}::uuid,
               decode(${hash.toString('hex')}, 'hex'),
               m.ends_at + make_interval(hours => config_int('share_link.expiry_hours_after', 24))
          FROM meetups m WHERE m.id = ${row.meetup_id}::uuid
        ON CONFLICT (meetup_id, trusted_contact_id) DO UPDATE SET token_hash = EXCLUDED.token_hash`);
      link = `${deps.linkBase}/s/${token}`;
    }
    const text = await deps.render(tx, {
      code,
      kind: row.kind,
      params: { memberName: row.member_name, link },
    });
    if (!text) {
      await tx.execute(sql`ROLLBACK TO SAVEPOINT trusted_mint`);
      return { step: step({ kind: 'waiting', reason: 'template_unseeded' }) };
    }
    const marked = (await tx.execute(sql`
      UPDATE trusted_contact_messages
         SET provider = ${vendor}, attempts = attempts + 1,
             lease_until = ${at}::timestamptz + ${`${TRUSTED_LEASE_MS} milliseconds`}::interval
       WHERE id = ${row.id}::uuid
   RETURNING attempts`)) as unknown as { attempts: number }[];
    return {
      step: step({ kind: 'sent' }),
      send: { sender, to: row.phone, body: text.body, attempts: Number(marked[0]!.attempts) },
    };
  });
  if (!claimed) return null;
  if (!('send' in claimed) || !claimed.send) return claimed.step;

  const { send, step } = claimed;
  let outcome: TrustedOutcome;
  let providerId: string | null = null;
  let optedOut = false;
  try {
    const result = await send.sender.send(
      { to: send.to, body: send.body },
      { signal: AbortSignal.timeout(deps.twilioTimeoutMs ?? TRUSTED_SEND_TIMEOUT_MS) },
    );
    providerId = result.providerMessageId;
    outcome = { kind: 'sent' };
  } catch (error) {
    optedOut = error instanceof SenderError && error.details.vendorCode === TWILIO_OPTED_OUT_CODE;
    const reason = optedOut ? 'vendor_opted_out' : errorClass(error);
    outcome =
      optedOut || send.attempts >= (deps.retry ?? TRUSTED_RETRY).maxAttempts
        ? { kind: 'failed', error: reason }
        : { kind: 'retry', error: reason };
  }
  const frames = await run(async (tx): Promise<MemberFrame[]> => {
    if (outcome.kind === 'sent') {
      await tx.execute(sql`
        UPDATE trusted_contact_messages
           SET status = 'sent', provider_msg_id = ${providerId}, lease_until = NULL, last_error = NULL
         WHERE id = ${step.id}::uuid AND status = 'queued'`);
      return [];
    }
    const error = outcome.kind === 'retry' || outcome.kind === 'failed' ? outcome.error : null;
    if (outcome.kind === 'retry') {
      await tx.execute(sql`
        UPDATE trusted_contact_messages
           SET lease_until = NULL, last_error = ${error},
               next_attempt_at = ${at}::timestamptz + ${`${backoffMs(send.attempts, deps.retry)} milliseconds`}::interval
         WHERE id = ${step.id}::uuid AND status = 'queued'`);
      return [];
    }
    await tx.execute(sql`
      UPDATE trusted_contact_messages
         SET status = 'failed', lease_until = NULL, last_error = ${error}
       WHERE id = ${step.id}::uuid AND status = 'queued'`);
    if (optedOut) {
      // After the row is failed: the number's other queued messages are suppressed with it.
      await tx.execute(sql`SELECT opt_out_trusted_number(${send.to}::e164)`);
    }
    // P-1367: each contact the opt-out just changed, to its member (built here, sent below).
    const changed = optedOut && deps.events ? await trustedContactsChangedNow(tx) : [];
    if (step.messageKind === 'missed_checkin') {
      // The desk must know the contact was not reached (coordinator, 15 Dec 2026).
      await tx.execute(sql`
        INSERT INTO admin_notifications (admin_id, type, priority, title, link, dedupe_key)
        SELECT DISTINCT u.id, ${CONTACT_UNREACHED_NOTICE}, 1,
               ${`Trusted contact not reached (…${step.last4})`},
               ${ADMIN_NOTICE_LINKS.escalations()}, ${`${CONTACT_UNREACHED_NOTICE}:${step.id}`}
          FROM admin_users u
          JOIN admin_user_roles ur ON ur.admin_id = u.id AND ur.revoked_at IS NULL
                                  AND (ur.expires_at IS NULL OR ur.expires_at > now())
          JOIN admin_roles r ON r.id = ur.role_id AND r.archived_at IS NULL
          JOIN admin_role_permissions rp ON rp.role_id = r.id
                                        AND rp.permission_key = ${ESCALATION_PERMISSION}
         WHERE u.status = 'active'
        ON CONFLICT (admin_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING`);
    }
    return changed;
  });
  // After the commit; best effort (the contact's status is written; the app refetches).
  if (deps.events && frames.length > 0) await deps.events.publish(frames);
  return { ...step, outcome };
};

/** Every due message once, for one run; the counts by outcome and wait reason. */
export const deliverTrustedContacts = async (
  run: RunTx,
  deps: TrustedDeps,
  stop: () => boolean,
): Promise<Record<string, number>> => {
  const skip: string[] = [];
  const counts: Record<string, number> = {};
  while (!stop()) {
    const step = await deliverTrustedOne(run, deps, skip);
    if (!step) break;
    const key =
      step.outcome.kind === 'waiting' ? `waiting:${step.outcome.reason}` : step.outcome.kind;
    counts[key] = (counts[key] ?? 0) + 1;
    if (step.outcome.kind === 'waiting' || step.outcome.kind === 'retry') skip.push(step.id);
  }
  return counts;
};
