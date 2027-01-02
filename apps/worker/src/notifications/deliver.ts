import { createHash, randomBytes } from 'node:crypto';
import { pushBadgeCount, type Tx } from '@1minitman/db';
import {
  argumentsOf,
  buildLink,
  chooseEmailCopy,
  DEFAULT_SEND_TIMEOUT_MS,
  emailCopyKeys,
  plainValues,
  renderCopy,
  renderEmailLayout,
  SenderError,
  type Copy,
  type EmailSender,
  type PushMessage,
  type PushSender,
  type PushTicket,
  type SmsSender,
} from '@1minitman/messaging';
import { DISCREET_COPY } from '@1minitman/i18n';
import { pushInterruptionLevel, type BroadcastContent } from '@1minitman/contracts';
import { FieldEncryptionUnavailableError, type FieldCipher } from '@1minitman/storage';
import { sql } from 'drizzle-orm';
import { BROADCAST_CANCELLED } from './broadcasts';
import {
  ANDROID_CHANNELS_FROM_APP_VERSION,
  androidChannelFor,
  pushDataOf,
  pushIsSilent,
  screenCodeOrEmpty,
  ticketsOutcome,
} from './push';
import { decide, groupKeyOf, nowOf, type Throttle } from './throttle';

// One row of `notifications.deliver` v1: e-mail (MOD-11-WRK-01a, TRX-149), SMS and in-app
// (MOD-11-WRK-01b, TRX-151), push (MOD-11-WRK-02a, TRX-191). Broadcast rows (MOD-11-API-05b, TRX-167) are
// delivered as their template's rows are, or, for content written for the broadcast, as that
// content: an e-mail as written in the member's locale, else English (GAP-MOD11-54); an in-app row
// as an inbox row holding that copy (P-1416, TRX-1191, migration 0377; GAP-MOD11-53). A row of a
// cancelled broadcast ends
// `suppressed` (GAP-MOD11-50); the broadcast's row is held shared while its row is delivered, so a
// cancel comes before the send or after it. Every step runs in the
// transaction that holds the row (`FOR UPDATE SKIP LOCKED`), so two runs never take the same row.
// An e-mail is sent inside it with the row's id as the idempotency key: a run that dies after the
// send and before the commit leaves the row queued, and the next run's send of the same key is not
// delivered twice (MOD-11 rule 2).
//
// SMS vendors take no such key, so an SMS is sent at most once (TRX-158, replacing TRX-151's "can
// be sent again"). The row's transaction commits a marker first: the vendor that will send
// (`provider`), one more attempt, and a lease (`scheduled_for`, SMS_LEASE_MS ahead) that keeps
// other runs off the row. The vendor is called after that commit, and a second transaction writes
// the result. A queued SMS row that already has a vendor and no message id never reaches a vendor
// again, whichever vendor is active by then: it ends `failed` with `send_outcome_unknown`. That
// covers a run that died after the send, a timeout after the vendor accepted, and a failover in
// between. The member's resend, after the cool-down, is a new row.
//
// Push (TRX-191) goes to every active token of the member whose phone allows it, in one vendor
// call, at most once like SMS: the marker commits first, and a marked row is never sent again. The
// vendor's ticket for each device is kept in `notification_push_tickets` for the receipts job
// (MOD-11-WRK-02c); a device the vendor reports as gone is deactivated at once (rule 12). Inside
// the member's quiet hours a push goes silently (rule 7), and in discreet mode its words are the
// fixed discreet text (rule 9).
//
// Nothing about the message reaches a log or the `error` column: no address, body, code or token
// (rule 23). `error` holds a reason word, or the vendor's failure kind and HTTP status.

/** The column an address is sealed for (`recipient_enc`), bound to `recipient_ref_id` (TRX-120). */
export const RECIPIENT_COLUMN = 'notifications.recipient_enc';
/** The column a sealed param is bound to: `notifications.params.<name>_enc` (GAP-MOD11-13). */
export const paramColumn = (name: string) => `notifications.params.${name}`;

/** Tells a member's open clients that their inbox changed, after the commit (GAP-MOD11-16). */
export interface InboxSignal {
  /** Clears `badge:{user_id}`, then publishes `inbox.changed` on `ch:user:{user_id}`. */
  changed(userId: string): Promise<void>;
  close(): void;
}

/**
 * The bound on one SMS send when no `sendTimeoutMs` is given; the senders get it too
 * (`timeoutMs`). The job reads `vendors.default.timeout_ms`, seeded at the same value, when each
 * run starts (P-1005, TRX-781).
 */
export const SMS_SEND_TIMEOUT_MS = DEFAULT_SEND_TIMEOUT_MS;
/**
 * How long a marked SMS row is kept from other runs: longer than a send can take, with the
 * commit of its result, so a row is never judged unknown while its send is still running.
 */
export const SMS_LEASE_MS = 5 * 60_000;
/** The end of an SMS row whose send may or may not have reached the member: never sent again. */
export const SEND_OUTCOME_UNKNOWN = 'send_outcome_unknown';
/** The bound on one push call, and its lease, as for SMS (TRX-191 (6); P-1005 as for SMS). */
export const PUSH_SEND_TIMEOUT_MS = DEFAULT_SEND_TIMEOUT_MS;
export const PUSH_LEASE_MS = SMS_LEASE_MS;
/** A member with no token that may be sent to (TRX-191 (1)). */
export const NO_PUSH_TOKEN = 'no_push_token';
/** Expo's batch size: the newest tokens of a member, at most this many, get the push. */
export const PUSH_TOKENS_MAX = 100;

export interface DeliveryDeps {
  sender: EmailSender;
  /** The SMS sender of each vendor code this worker can send through. */
  smsSenders: Readonly<Record<string, SmsSender>>;
  /** Expo (TRX-191); null or absent: push rows wait (`sender_not_configured`). */
  push?: PushSender | null;
  /**
   * The first app version that creates the Android channels (TRX-1175); absent:
   * `ANDROID_CHANNELS_FROM_APP_VERSION`. Tests name one to prove the gate.
   */
  androidChannelsFromAppVersion?: string | null;
  /**
   * The vendor code that sends one-time codes now (`otpSmsVendor`, GAP-MOD02-33), or null: read
   * on the row's transaction (P-1411, TRX-1186), never on a second connection of the pool.
   */
  smsVendor: (tx: Tx) => Promise<string | null>;
  /**
   * The bound on one SMS or push send: `vendors.default.timeout_ms`, read when the run starts
   * (P-1005, TRX-781); `SMS_SEND_TIMEOUT_MS` when absent.
   */
  sendTimeoutMs?: number;
  /** Null without REDIS_URL: the inbox row is still written; the badge rebuilds on read. */
  inbox?: InboxSignal | null;
  /** Null when this environment has no field key: rows that need one wait (TRX-149 (c)). */
  cipher: FieldCipher | null;
  /** `ADMIN_CONSOLE_ORIGIN`: the base of staff links (GAP-MOD11-14). */
  consoleOrigin?: string;
  /** `PUBLIC_SITE_URL`: the base of every other web link (GAP-MOD11-14). */
  siteUrl?: string;
  /**
   * `PUBLIC_API_URL`: the base of the `List-Unsubscribe` link (P-0612, GAP-MOD11-07). Absent, member
   * marketing and optional e-mail goes without the header and `unsubscribeBaseMissing` is called.
   */
  apiUrl?: string;
  /** Called for each e-mail that would carry `List-Unsubscribe` but has no `apiUrl`. */
  unsubscribeBaseMissing?: () => void;
  /** "Now" for claims and throttles; the database's when absent (tests move it, TRX-192 (8)). */
  clock?: () => Date;
  /** The bound on waiting for a recipient's throttle lock; RECIPIENT_LOCK_TIMEOUT_MS when absent. */
  lockTimeoutMs?: number;
  /**
   * Tests only: claim only these rows, so a test takes its own rows and never another suite's
   * (P-0495). Absent (always, in the job): every due row, oldest first.
   */
  onlyNotificationIds?: readonly string[];
}

/** What the process settings give; the job adds `smsVendor`, read from the database. */
export type DeliverySettings = Omit<DeliveryDeps, 'smsVendor'> &
  Partial<Pick<DeliveryDeps, 'smsVendor'>>;

/** Runs one transaction (`withWorkerTx` on the worker's pool). */
export type RunTx = <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;

/** Why a row was left queued for a later run. */
export type WaitReason =
  | 'copy_missing'
  | 'copy_unrenderable'
  | 'link_base_missing'
  | 'field_key_missing'
  | 'sender_not_configured'
  | 'marketing_not_in_v1'
  /** No template sends SMS to a member, and v1 reads no member's number (TRX-151). */
  | 'member_sms_not_in_v1'
  /** Another run held the recipient's throttle lock past its bound (TRX-192 (7)). */
  | 'recipient_busy';

export type Outcome =
  | { kind: 'sent' }
  /** A suppression or the member's preference: not sent, by rule. */
  | { kind: 'suppressed'; reason: string }
  | { kind: 'failed'; error: string }
  | { kind: 'waiting'; reason: WaitReason }
  /** Held by its template's throttle (rule 10, TRX-192): `batched` or `throttled` until a time. */
  | { kind: 'held'; status: 'batched' | 'throttled'; until: string };

export interface Delivered {
  id: string;
  /** The template, or `broadcast:{id}` for content written for a broadcast. */
  templateCode: string;
  channel: Channel;
  outcome: Outcome;
  /** The member whose inbox gained a row: signal them once the transaction has committed. */
  inboxOf?: string;
}

export type Channel = 'email' | 'sms' | 'in_app' | 'push';

interface Row {
  id: string;
  channel: Channel;
  user_id: string | null;
  /** Null for content written for a broadcast (`ck_notifications_source`). */
  template_code: string | null;
  broadcast_id: string | null;
  locale: string;
  params: Record<string, unknown>;
  recipient_kind: string;
  recipient_enc: Uint8Array | null;
  recipient_ref_id: string | null;
  category_key: string;
  title_key: string | null;
  body_key: string | null;
  deep_link: string;
  required: string[];
  default_email: boolean;
  default_push: boolean;
  bypass_quiet_hours: boolean;
  is_marketing: boolean;
  /**
   * The member may switch this category's e-mail off (P-0612): not transactional, and no active
   * template of the category requires e-mail, as `issue_email_unsubscribe_token` decides (0192).
   */
  unsubscribable: boolean;
  /** Set on a queued SMS row once its send was marked (TRX-158). */
  provider: string | null;
  status: 'queued' | 'batched' | 'throttled';
  created_at: string;
  recipient_hash: Uint8Array | null;
  collapse_key: string | null;
  /** The member the row is about (P-1033, migration 0300), copied to the inbox row. */
  actor_user_id: string | null;
  dedupe_key: string | null;
  /** The template's throttle (GAP-MOD11-01); null for content written for a broadcast. */
  throttle: Throttle | null;
}

/** A broadcast row with the broadcast's content, once its status was checked. */
type Content = BroadcastContent | null;

const FALLBACK_LOCALE = 'en';
const decoder = new TextDecoder();

const one = async <T>(tx: Tx, query: ReturnType<typeof sql>) =>
  ((await tx.execute(query)) as unknown as T[])[0];

/** The oldest due e-mail, SMS, in-app or push row not in `skip`, locked; undefined when none is. */
const claim = (
  tx: Tx,
  skip: readonly string[],
  now: ReturnType<typeof sql>,
  onlyNotificationIds?: readonly string[],
) =>
  one<Row>(
    tx,
    sql`SELECT n.id, n.channel::text AS channel, n.user_id, n.template_code, n.broadcast_id,
               n.locale::text AS locale, n.params,
               n.recipient_kind, n.recipient_enc, n.recipient_ref_id,
               c.key AS category_key, t.title_key, t.body_key,
               coalesce(b.deep_link, t.deep_link, '') AS deep_link,
               coalesce(t.required_channels::text[], '{}') AS required, c.default_email,
               c.default_push, coalesce(t.bypass_quiet_hours, false) AS bypass_quiet_hours,
               c.is_marketing,
               (NOT c.is_transactional AND NOT EXISTS (
                  SELECT 1 FROM notification_templates rt
                   WHERE rt.category_key = c.key AND rt.is_active
                     AND 'email'::notif_channel_t = ANY (rt.required_channels))) AS unsubscribable,
               n.provider, n.status::text AS status, n.created_at::text AS created_at,
               n.recipient_hash, n.collapse_key, n.dedupe_key, n.actor_user_id::text AS actor_user_id, t.throttle
          FROM notifications n
          LEFT JOIN notification_templates t ON t.code = n.template_code
          LEFT JOIN broadcast_campaigns b ON b.id = n.broadcast_id
          JOIN notification_categories c ON c.key = coalesce(t.category_key, b.category_key)
         WHERE n.channel IN ('email', 'sms', 'in_app', 'push')
           AND n.status IN ('queued', 'batched', 'throttled')
           AND n.scheduled_for <= ${now}
           AND NOT (n.id = ANY(${`{${skip.join(',')}}`}::uuid[]))
           ${onlyNotificationIds ? sql`AND n.id = ANY(${`{${onlyNotificationIds.join(',')}}`}::uuid[])` : sql``}
         ORDER BY n.scheduled_for, n.id
         LIMIT 1
           FOR UPDATE OF n SKIP LOCKED`,
  );

/** The secrets a row carries: each `<name>_enc` param, opened (GAP-MOD11-13). */
const sealedNames = (params: Record<string, unknown>) =>
  Object.keys(params).filter((name) => name.endsWith('_enc'));

/** Writes the row's end state; the sealed params are removed whatever the end (TRX-147). */
const finish = async (
  tx: Tx,
  row: Row,
  set: {
    status: 'sent' | 'suppressed' | 'failed';
    error: string | null;
    /** In-app rows are sent with no provider: the inbox row is the delivery. */
    sent?: { provider: string | null; id: string | null };
    /** A marked SMS row (TRX-158): its attempt is counted already and its vendor is kept. */
    marked?: boolean;
  },
) => {
  const sealed = sealedNames(row.params);
  const counted = set.status !== 'suppressed' && !set.marked;
  const provider = set.marked ? sql`provider` : sql`${set.sent?.provider ?? null}`;
  await tx.execute(sql`
    UPDATE notifications
       SET status = ${set.status}::delivery_status_t,
           error = ${set.error},
           attempts = attempts + ${counted ? 1 : 0},
           provider = ${provider},
           provider_msg_id = ${set.sent?.id ?? null},
           sent_at = ${set.sent ? sql`now()` : sql`NULL`},
           params = params - ${`{${sealed.join(',')}}`}::text[]
     WHERE id = ${row.id}`);
};

type Step<T> = { ok: true; value: T } | { ok: false; outcome: Outcome };
const wait = (reason: WaitReason): { ok: false; outcome: Outcome } => ({
  ok: false,
  outcome: { kind: 'waiting', reason },
});
const fail = (error: string): { ok: false; outcome: Outcome } => ({
  ok: false,
  outcome: { kind: 'failed', error },
});

const open = async (
  deps: DeliveryDeps,
  column: string,
  rowId: string | null,
  sealed: Uint8Array,
  unreadable: string,
): Promise<Step<string>> => {
  if (!deps.cipher) return wait('field_key_missing');
  if (rowId === null) return fail(unreadable);
  try {
    return { ok: true, value: decoder.decode(await deps.cipher.decrypt(column, rowId, sealed)) };
  } catch (error) {
    if (error instanceof FieldEncryptionUnavailableError) return wait('field_key_missing');
    return fail(unreadable);
  }
};

/** The address: a member's own, or the one sealed in the row (rule 22). */
const addressOf = async (tx: Tx, deps: DeliveryDeps, row: Row): Promise<Step<string>> => {
  if (row.user_id !== null) {
    const user = await one<{ email: string }>(
      tx,
      sql`SELECT email FROM users WHERE id = ${row.user_id}`,
    );
    return user ? { ok: true, value: user.email } : fail('recipient_unreadable');
  }
  if (!row.recipient_enc) return fail('recipient_unreadable');
  const opened = await open(
    deps,
    RECIPIENT_COLUMN,
    row.recipient_ref_id,
    row.recipient_enc,
    'recipient_unreadable',
  );
  return opened.ok ? { ok: true, value: opened.value.trim().toLowerCase() } : opened;
};

const E164 = /^\+[1-9]\d{6,14}$/;

/** The number of an SMS: only the one sealed in a non-member row (W01, W02) in v1. */
const numberOf = async (deps: DeliveryDeps, row: Row): Promise<Step<string>> => {
  if (row.user_id !== null) return wait('member_sms_not_in_v1');
  if (!row.recipient_enc) return fail('recipient_unreadable');
  const opened = await open(
    deps,
    RECIPIENT_COLUMN,
    row.recipient_ref_id,
    row.recipient_enc,
    'recipient_unreadable',
  );
  if (!opened.ok) return opened;
  const number = opened.value.trim();
  return E164.test(number) ? { ok: true, value: number } : fail('recipient_invalid');
};

/** Rule 13: a hard bounce, complaint or manual entry stops every e-mail; an unsubscribe only marketing. */
const suppression = async (tx: Tx, row: Row, address: string) => {
  const found = await one<{ reason: string }>(
    tx,
    sql`SELECT reason FROM email_suppressions WHERE email = ${address}`,
  );
  if (!found) return null;
  return found.reason === 'unsubscribe_marketing' && !row.is_marketing ? null : found.reason;
};

/** P-1487 (TRX-1262): a marketing row whose member's newest marketing consent is not a grant. */
export const MARKETING_CONSENT_WITHDRAWN = 'consent_withdrawn';

/**
 * P-1487 (TRX-1262; MOD-11 rule 6): why a member's marketing row may not go out, or null. On every
 * channel, the member's newest marketing `consent_records` row must be a grant, as the broadcast
 * fan-out reads it (`broadcast-audience.ts`), so a withdrawal after the fan-out still stops the
 * send. An e-mail row also stops on its address's suppression (an unsubscribe link puts the
 * address on the list as `unsubscribe_marketing`) or its switch turned off, the reasons
 * `deliverEmail` gives, so it never waits past an unsubscribe either.
 */
const marketingStop = async (
  tx: Tx,
  deps: DeliveryDeps,
  row: Row & { user_id: string },
): Promise<string | null> => {
  const consent = await one<{ action: string }>(
    tx,
    sql`SELECT action::text AS action FROM consent_records
         WHERE user_id = ${row.user_id} AND kind = 'marketing'
         ORDER BY created_at DESC, id DESC LIMIT 1`,
  );
  if (consent?.action !== 'granted') return MARKETING_CONSENT_WITHDRAWN;
  if (row.channel !== 'email') return null;
  const address = await addressOf(tx, deps, row);
  // An address that cannot be read is settled where it is sent, as for any e-mail.
  if (!address.ok) return null;
  const suppressed = await suppression(tx, row, address.value);
  if (suppressed !== null) return `suppressed:${suppressed}`;
  return (await wanted(tx, row)) ? null : 'preference_off';
};

/** The reason a waitlist e-mail ends `suppressed` once its entry left the list (P-1178). */
export const WAITLIST_UNSUBSCRIBED = 'waitlist_unsubscribed';
/** W01, the double opt-in: the one waitlist e-mail that never carries the unsubscribe link. */
export const WAITLIST_CONFIRM_TEMPLATE = 'W01';

/**
 * P-1178 (TRX-952; GAP-MOD15-24; coordinators, 28 Dec 2026): an entry that left the waitlist by its
 * link gets no further waitlist mail (W02, W09, anything sent to the list). W01 still goes: it is
 * queued only by a join the person made, and a rejoin is a fresh double opt-in whose W01 must
 * arrive while the entry is still marked; confirming it clears the mark.
 */
const leftWaitlist = async (tx: Tx, row: Row) => {
  if (row.recipient_kind !== 'waitlist' || row.recipient_ref_id === null) return false;
  if (row.template_code === WAITLIST_CONFIRM_TEMPLATE) return false;
  const found = await one<{ left: boolean }>(
    tx,
    sql`SELECT unsubscribed_at IS NOT NULL AS left FROM waitlist_entries
         WHERE id = ${row.recipient_ref_id}::uuid`,
  );
  return found?.left === true;
};

/**
 * Rules 4 and 5 for e-mail: a required channel is always sent; otherwise the member's switch or
 * the category default. SMS goes to non-members only, who have no switches. In-app rows are not
 * switched: a category has no in-app default, and the inbox holds a row for every push (rule 3,
 * TRX-151).
 */
const wanted = async (tx: Tx, row: Row) => {
  if (row.required.includes('email') || row.user_id === null) return true;
  const preference = await one<{ enabled: boolean }>(
    tx,
    sql`SELECT enabled FROM notification_preferences
         WHERE user_id = ${row.user_id} AND category_key = ${row.category_key} AND channel = 'email'`,
  );
  return preference?.enabled ?? row.default_email;
};

/**
 * The published title and body in the row's locale, each falling back to English (rule 14). An
 * e-mail of a template is rendered from the template's own e-mail subject and body when both are
 * published, else from its title and body (`chooseEmailCopy`, shared with the A25 preview, P-0285).
 */
const copyOf = async (
  tx: Tx,
  row: Row & { title_key: string; body_key: string },
): Promise<{ title: Copy | undefined; body: Copy | undefined }> => {
  const template =
    row.channel === 'email' && row.template_code !== null
      ? { code: row.template_code, titleKey: row.title_key, bodyKey: row.body_key }
      : null;
  const email = template && emailCopyKeys(template.code);
  const keys = [row.title_key, row.body_key, ...(email ? [email.subject, email.body] : [])];
  const strings = (await tx.execute(sql`
    SELECT key, locale::text AS locale, value, is_icu FROM i18n_strings
     WHERE key IN (${sql.join(
       keys.map((key) => sql`${key}`),
       sql`, `,
     )}) AND status = 'published'
       AND locale::text IN (${row.locale}, ${FALLBACK_LOCALE})`)) as unknown as {
    key: string;
    locale: string;
    value: string;
    is_icu: boolean;
  }[];
  const pick = (key: string): Copy | undefined => {
    const found =
      strings.find((s) => s.key === key && s.locale === row.locale) ??
      strings.find((s) => s.key === key && s.locale === FALLBACK_LOCALE);
    return found && { value: found.value, isIcu: found.is_icu, locale: found.locale };
  };
  if (!template) return { title: pick(row.title_key), body: pick(row.body_key) };
  const chosen = chooseEmailCopy(template, (key) => pick(key) !== undefined);
  return { title: pick(chosen.subjectKey), body: pick(chosen.bodyKey) };
};

/** Content written for a broadcast: plain text, the member's locale, else English (rule 14). */
/** A rendered e-mail: its subject and text, and the web link the copy was given, if any. */
interface RenderedMessage {
  subject: string;
  text: string;
  link?: string;
  /** The locale the copy was written in: the member's, or `en` when any part fell back (rule 14). */
  copyLocale: string;
}

const contentOf = (row: Row, content: Content): Step<RenderedMessage> => {
  if (row.channel === 'push') {
    const byLocale = content?.push as Record<string, { title: string; body: string }> | undefined;
    const own = byLocale?.[row.locale];
    const push = own ?? byLocale?.[FALLBACK_LOCALE];
    return push
      ? {
          ok: true,
          value: {
            subject: push.title,
            text: push.body,
            copyLocale: own ? row.locale : FALLBACK_LOCALE,
          },
        }
      : wait('copy_missing');
  }
  const byLocale = content?.email as Record<string, { subject: string; body: string }> | undefined;
  const own = byLocale?.[row.locale];
  const message = own ?? byLocale?.[FALLBACK_LOCALE];
  return message
    ? {
        ok: true,
        value: {
          subject: message.subject,
          text: message.body,
          copyLocale: own ? row.locale : FALLBACK_LOCALE,
        },
      }
    : wait('copy_missing');
};

/**
 * Renders the row and records the copy's locale on it (P-1420, TRX-1195; GAP-MOD11-15; rule 14's
 * "marked" half): `copy_locale` is `en` while the row's `locale` is not when any part fell back.
 * Written in the delivery's own transaction, so it stands with the row's end state.
 */
const render = async (
  tx: Tx,
  deps: DeliveryDeps,
  row: Row,
  content: Content = null,
): Promise<Step<RenderedMessage>> => {
  const rendered = await renderRow(tx, deps, row, content);
  if (rendered.ok) await markCopyLocale(tx, row, rendered.value.copyLocale);
  return rendered;
};

/** `copy_locale` on the row (P-1420): the locale its delivered copy was written in. */
const markCopyLocale = (tx: Tx, row: Row, copyLocale: string) =>
  tx.execute(sql`
    UPDATE notifications SET copy_locale = ${copyLocale}::app_locale WHERE id = ${row.id}`);

/** The member's locale, or `en` when any part of the copy fell back (rule 14). */
const localeOfCopy = (row: Row, parts: readonly Copy[]) =>
  parts.some((part) => part.locale !== undefined && part.locale !== row.locale)
    ? FALLBACK_LOCALE
    : row.locale;

const renderRow = async (
  tx: Tx,
  deps: DeliveryDeps,
  row: Row,
  content: Content = null,
): Promise<Step<RenderedMessage>> => {
  if (row.title_key === null || row.body_key === null) return contentOf(row, content);
  const copy = await copyOf(tx, { ...row, title_key: row.title_key, body_key: row.body_key });
  // An SMS is its body alone; an e-mail needs both.
  const title = row.channel === 'sms' ? { value: '', isIcu: false } : copy.title;
  const body = copy.body;
  if (!title || !body) return wait('copy_missing');
  // The SMS's empty title has no locale; every other part says which locale it came from.
  const copyLocale = localeOfCopy(row, [title, body]);
  const values = plainValues(row.params);
  for (const name of sealedNames(row.params)) {
    const sealed = row.params[name];
    if (typeof sealed !== 'string') return fail('params_unreadable');
    const opened = await open(
      deps,
      paramColumn(name),
      row.recipient_ref_id,
      Buffer.from(sealed, 'base64'),
      'params_unreadable',
    );
    if (!opened.ok) return opened;
    values[name.slice(0, -'_enc'.length)] = opened.value;
  }
  if ([...argumentsOf(title), ...argumentsOf(body)].includes('link')) {
    const base = row.recipient_kind === 'admin' ? deps.consoleOrigin : deps.siteUrl;
    const link = buildLink(row.deep_link, base, values);
    if (link.kind === 'no_base') return wait('link_base_missing');
    if (link.kind === 'missing_value') return fail(`render_failed:${link.name}`);
    if (link.kind === 'link') values.link = link.url;
  }
  const subject = renderCopy(title, values);
  const text = renderCopy(body, values);
  for (const part of [subject, text]) {
    if (!part.ok) {
      return part.reason === 'unrenderable'
        ? wait('copy_unrenderable')
        : fail(`render_failed:${part.name}`);
    }
  }
  return {
    ok: true,
    value: {
      subject: (subject as { text: string }).text,
      text: (text as { text: string }).text,
      ...(values.link === undefined ? {} : { link: values.link }),
      copyLocale,
    },
  };
};

type Done = (outcome: Outcome, inboxOf?: string) => Delivered;

/** Writes a failed end state for a failed step; a waiting step leaves the row as it is. */
const settle = async (tx: Tx, row: Row, done: Done, outcome: Outcome) => {
  if (outcome.kind === 'failed') await finish(tx, row, { status: 'failed', error: outcome.error });
  return done(outcome);
};

/** One attempt with the vendor; `not_configured` leaves the row queued (decision (c)). */
const attempt = async (
  tx: Tx,
  row: Row,
  done: Done,
  send: () => Promise<{ provider: string; providerMessageId: string }>,
) => {
  try {
    const sent = await send();
    await finish(tx, row, {
      status: 'sent',
      error: null,
      sent: { provider: sent.provider, id: sent.providerMessageId },
    });
    return done({ kind: 'sent' });
  } catch (error) {
    if (error instanceof SenderError && error.failure === 'not_configured') {
      return done({ kind: 'waiting', reason: 'sender_not_configured' });
    }
    // One attempt, no retry, until the retry keys exist (GAP-MOD11-08, interim).
    const reason = failureOf(error);
    await finish(tx, row, { status: 'failed', error: reason });
    return done({ kind: 'failed', error: reason });
  }
};

/**
 * Rule 10 (TRX-192), after the member's switch: null to go on and send, else the row's end or its
 * hold. A held row that comes due is queued again before its send, so the SMS and push result
 * writes (which expect `queued`) still match.
 */
const throttled = async (
  tx: Tx,
  deps: DeliveryDeps,
  row: Row,
  done: Done,
): Promise<Delivered | null> => {
  const decision = await decide(tx, row, deps.clock, deps.lockTimeoutMs);
  if (decision.kind === 'busy') return done({ kind: 'waiting', reason: 'recipient_busy' });
  if (decision.kind === 'suppress') {
    await finish(tx, row, { status: 'suppressed', error: decision.reason });
    return done({ kind: 'suppressed', reason: decision.reason });
  }
  if (decision.kind === 'hold') {
    await tx.execute(sql`
      UPDATE notifications
         SET status = ${decision.status}::delivery_status_t, scheduled_for = ${decision.until}::timestamptz
       WHERE id = ${row.id}`);
    return done({ kind: 'held', status: decision.status, until: decision.until });
  }
  if (row.status !== 'queued') {
    await tx.execute(sql`UPDATE notifications SET status = 'queued' WHERE id = ${row.id}`);
  }
  return null;
};

/**
 * The NT3 layout of an e-mail (P-0339): the rendered title as the heading, the rendered body, the
 * button when the copy was given a web link, and the footer from config and the catalogue
 * (`email.*`, migration 0043), in the member's locale, else English. The text part is sent as
 * it always was; this is its HTML twin. A piece whose value is not set is left out.
 */
const htmlOf = async (tx: Tx, row: Row, message: RenderedMessage): Promise<string> => {
  const copy = (key: string) => sql`
    (SELECT value FROM i18n_strings
      WHERE key = ${key} AND status = 'published' AND locale::text IN (${row.locale}, ${FALLBACK_LOCALE})
      ORDER BY locale::text = ${row.locale} DESC LIMIT 1)`;
  const setting = (key: string) =>
    sql`(SELECT value #>> '{}' FROM remote_config WHERE key = ${key})`;
  const [found] = (await tx.execute(sql`
    SELECT ${setting('email.footer.legal_name')} AS legal_name,
           ${setting('email.footer.registration')} AS registration,
           ${setting('email.footer.address')} AS address,
           ${setting('email.logo_url')} AS logo_url,
           ${copy('email.safety_line')} AS safety_line,
           ${copy('email.cta.open')} AS cta_open`)) as unknown as {
    legal_name: string | null;
    registration: string | null;
    address: string | null;
    logo_url: string | null;
    safety_line: string | null;
    cta_open: string | null;
  }[];
  return renderEmailLayout({
    lang: row.locale,
    subject: message.subject,
    heading: message.subject,
    paragraphs: [message.text],
    ...(message.link && found?.cta_open
      ? { cta: { label: found.cta_open, url: message.link } }
      : {}),
    ...(found?.safety_line ? { safetyLine: found.safety_line } : {}),
    legal: {
      name: found?.legal_name ?? '',
      registration: found?.registration ?? '',
      address: found?.address ?? '',
    },
    ...(found?.logo_url ? { logoUrl: found.logo_url } : {}),
  });
};

const deliverEmail = async (
  tx: Tx,
  deps: DeliveryDeps,
  row: Row,
  done: Done,
  content: Content = null,
) => {
  if (await leftWaitlist(tx, row)) {
    await finish(tx, row, { status: 'suppressed', error: WAITLIST_UNSUBSCRIBED });
    return done({ kind: 'suppressed', reason: WAITLIST_UNSUBSCRIBED });
  }
  const address = await addressOf(tx, deps, row);
  if (!address.ok) return settle(tx, row, done, address.outcome);
  const suppressed = await suppression(tx, row, address.value);
  if (suppressed !== null || !(await wanted(tx, row))) {
    const reason = suppressed === null ? 'preference_off' : `suppressed:${suppressed}`;
    await finish(tx, row, { status: 'suppressed', error: reason });
    return done({ kind: 'suppressed', reason });
  }
  const held = await throttled(tx, deps, row, done);
  if (held) return held;
  const message = await render(tx, deps, row, content);
  if (!message.ok) return settle(tx, row, done, message.outcome);
  const html = await htmlOf(tx, row, message.value);
  const headers = await unsubscribeHeaders(tx, deps, row);
  return attempt(tx, row, done, () =>
    deps.sender.send({
      to: address.value,
      subject: message.value.subject,
      text: message.value.text,
      html,
      ...(headers ? { headers } : {}),
      idempotencyKey: `notification:${row.id}`,
    }),
  );
};

/**
 * RFC 2369 and RFC 8058 headers for a member's marketing or optional e-mail (MOD-11 rule 21;
 * P-0612, GAP-MOD11-07, TRX-397): a link with a fresh token for this member and category, one per
 * e-mail, issued in this transaction (only its SHA-256 is stored, 0192). The token is in the header
 * and nowhere else: never logged, never stored. Transactional, security and safety mail, a required
 * e-mail, and mail to non-members or staff carry no header and get no token. Without `apiUrl` the
 * mail goes without the header.
 */
const unsubscribeHeaders = async (tx: Tx, deps: DeliveryDeps, row: Row) => {
  if (row.recipient_kind === 'waitlist') return waitlistUnsubscribeHeaders(tx, deps, row);
  // A member row is exactly one with a `user_id` (`ck_notifications_recipient`): staff and other
  // non-member mail has none, so it never gets the header.
  if (row.user_id === null || !row.unsubscribable) {
    return undefined;
  }
  if (!deps.apiUrl) {
    deps.unsubscribeBaseMissing?.();
    return undefined;
  }
  const token = randomBytes(32).toString('base64url');
  const hash = createHash('sha256').update(token).digest();
  await tx.execute(
    sql`SELECT issue_email_unsubscribe_token(${row.user_id}::uuid, ${row.category_key},
                                             ${hash}::sha256_hash)`,
  );
  const link = new URL('/public/v1/email/unsubscribe', deps.apiUrl);
  link.searchParams.set('token', token);
  return {
    'List-Unsubscribe': `<${link.toString()}>`,
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  };
};

/**
 * The same headers for a waitlist e-mail (P-1178; TRX-952; GAP-MOD15-24; coordinator, 28 Dec 2026):
 * every one but W01, the double opt-in itself, carries a link to leave the list, with a fresh token
 * for the entry, issued in this transaction (only its SHA-256 is stored, 0342). The category stays
 * `account`: this is the waitlist's own rule, not MOD-11's category rule.
 */
const waitlistUnsubscribeHeaders = async (tx: Tx, deps: DeliveryDeps, row: Row) => {
  if (row.template_code === WAITLIST_CONFIRM_TEMPLATE || row.recipient_ref_id === null) {
    return undefined;
  }
  if (!deps.apiUrl) {
    deps.unsubscribeBaseMissing?.();
    return undefined;
  }
  const token = randomBytes(32).toString('base64url');
  const hash = createHash('sha256').update(token).digest();
  await tx.execute(
    sql`SELECT issue_waitlist_unsubscribe_token(${row.recipient_ref_id}::uuid, ${hash}::sha256_hash)`,
  );
  const link = new URL('/public/v1/waitlist/unsubscribe', deps.apiUrl);
  link.searchParams.set('token', token);
  return {
    'List-Unsubscribe': `<${link.toString()}>`,
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  };
};

/** The second step of an SMS or a push: the send, after the marker committed (TRX-158, TRX-191). */
export interface PendingSms {
  id: string;
  send(run: RunTx): Promise<Delivered>;
}

const failureOf = (error: unknown) =>
  error instanceof SenderError ? error.message : 'send_failed';

/**
 * SMS (W01, W02): no suppression list exists for numbers; the body is the whole message. A row
 * marked by an earlier run is never sent again. Otherwise the marker is written in this
 * transaction and the send waits for its commit (`PendingSms`).
 */
const deliverSms = async (
  tx: Tx,
  deps: DeliveryDeps,
  row: Row,
  done: Done,
): Promise<Delivered | PendingSms> => {
  if (row.provider !== null) {
    await finish(tx, row, { status: 'failed', error: SEND_OUTCOME_UNKNOWN, marked: true });
    return done({ kind: 'failed', error: SEND_OUTCOME_UNKNOWN });
  }
  const held = await throttled(tx, deps, row, done);
  if (held) return held;
  const number = await numberOf(deps, row);
  if (!number.ok) return settle(tx, row, done, number.outcome);
  const message = await render(tx, deps, row);
  if (!message.ok) return settle(tx, row, done, message.outcome);
  const vendor = await deps.smsVendor(tx);
  const sender = vendor === null ? undefined : deps.smsSenders[vendor];
  if (vendor === null || !sender) return done({ kind: 'waiting', reason: 'sender_not_configured' });
  const marked = await one<{ attempts: number }>(
    tx,
    sql`UPDATE notifications
           SET provider = ${vendor}, attempts = attempts + 1,
               scheduled_for = now() + ${`${SMS_LEASE_MS} milliseconds`}::interval
         WHERE id = ${row.id}
     RETURNING attempts`,
  );
  const attempts = marked?.attempts ?? 0;
  const sealed = sealedNames(row.params);
  // The result, unless the row moved on meanwhile (only possible past the lease).
  const result = (
    run: RunTx,
    set: {
      status: 'sent' | 'failed';
      error: string | null;
      sent?: { provider: string; id: string };
    },
  ) =>
    run((next) =>
      next.execute(sql`
        UPDATE notifications
           SET status = ${set.status}::delivery_status_t,
               error = ${set.error},
               provider = ${set.sent?.provider ?? vendor},
               provider_msg_id = ${set.sent?.id ?? null},
               sent_at = ${set.sent ? sql`now()` : sql`NULL`},
               params = params - ${`{${sealed.join(',')}}`}::text[]
         WHERE id = ${row.id} AND attempts = ${attempts} AND provider_msg_id IS NULL
           AND (status = 'queued' OR error = ${SEND_OUTCOME_UNKNOWN})`),
    );
  return {
    id: row.id,
    send: async (run) => {
      // Only the send is caught: a failed write of an accepted send leaves the row marked, and it
      // ends `send_outcome_unknown` later, never recorded as a send that failed.
      let sent: Awaited<ReturnType<SmsSender['send']>>;
      try {
        sent = await sender.send(
          { to: number.value, body: message.value.text },
          { signal: AbortSignal.timeout(deps.sendTimeoutMs ?? SMS_SEND_TIMEOUT_MS) },
        );
      } catch (error) {
        // One attempt, no retry (GAP-MOD11-08, interim); never another vendor for this row.
        const reason = failureOf(error);
        await result(run, { status: 'failed', error: reason });
        return done({ kind: 'failed', error: reason });
      }
      await result(run, {
        status: 'sent',
        error: null,
        sent: { provider: sent.provider, id: sent.providerMessageId },
      });
      return done({ kind: 'sent' });
    },
  };
};

/** The member's tokens a push may go to: active, not invalidated, allowed by the phone. */
const pushTargets = (tx: Tx, userId: string) =>
  tx.execute(sql`
    SELECT p.id, p.token, p.platform::text AS platform, d.app_version
      FROM push_tokens p
      LEFT JOIN devices d ON d.id = p.device_id
     WHERE p.user_id = ${userId} AND p.is_active AND p.invalidated_at IS NULL
       AND p.os_permission IN ('granted', 'provisional')
     ORDER BY p.created_at DESC, p.id DESC
     LIMIT ${PUSH_TOKENS_MAX}`) as unknown as Promise<
    { id: string; token: string; platform: string; app_version: string | null }[]
  >;

/**
 * Quiet hours and discreet mode (rules 7, 9; TRX-191 (3), (4)): the member's settings, else the
 * column defaults; the local time in the member's own time zone (`profiles.timezone`), else their
 * market's (`countries.timezone_default` for `users.country`); null when neither names a zone
 * PostgreSQL knows.
 */
const pushSettings = async (tx: Tx, userId: string) => {
  const found = await one<{
    discreet: boolean;
    enabled: boolean;
    start: string;
    end: string;
    local_time: string | null;
  }>(
    tx,
    sql`SELECT coalesce(s.discreet_mode, false) AS discreet,
               coalesce(s.quiet_hours_enabled, true) AS enabled,
               coalesce(s.quiet_hours_start, time '23:00')::text AS start,
               coalesce(s.quiet_hours_end, time '07:00')::text AS "end",
               to_char(now() AT TIME ZONE z.name, 'HH24:MI') AS local_time
          FROM users u
          LEFT JOIN user_settings s ON s.user_id = u.id
          LEFT JOIN profiles p ON p.user_id = u.id
          LEFT JOIN countries c ON c.iso2 = u.country
          LEFT JOIN LATERAL (SELECT name FROM pg_timezone_names
                              WHERE name = coalesce(p.timezone, c.timezone_default)) z ON true
         WHERE u.id = ${userId}`,
  );
  return {
    discreet: found?.discreet ?? false,
    quiet: {
      enabled: found?.enabled ?? true,
      start: found?.start ?? '23:00',
      end: found?.end ?? '07:00',
      localTime: found?.local_time ?? null,
    },
  };
};

/** Rule 9: the discreet title and body, in the row's locale, else English. */
const discreetCopy = async (tx: Tx, row: Row): Promise<Step<{ subject: string; text: string }>> => {
  const copy = await copyOf(tx, {
    ...row,
    title_key: DISCREET_COPY.title,
    body_key: DISCREET_COPY.body,
  });
  if (!copy.title || !copy.body) return wait('copy_missing');
  // P-1420: the discreet words are this row's delivered copy, so their locale is its mark.
  await markCopyLocale(tx, row, localeOfCopy(row, [copy.title, copy.body]));
  return { ok: true, value: { subject: copy.title.value, text: copy.body.value } };
};

/** Rules 4 and 5 for push: a required channel is always sent; else the switch, else the default. */
const pushWanted = async (tx: Tx, row: Row & { user_id: string }) => {
  if (row.required.includes('push')) return true;
  const preference = await one<{ enabled: boolean }>(
    tx,
    sql`SELECT enabled FROM notification_preferences
         WHERE user_id = ${row.user_id} AND category_key = ${row.category_key} AND channel = 'push'`,
  );
  return preference?.enabled ?? row.default_push;
};

/**
 * Push (TRX-191): the member's switch, their tokens, quiet hours and discreet mode, then the
 * words; the marker (vendor, one more attempt, a lease, `silent`) is written in this transaction
 * and the send waits for its commit. A row marked by an earlier run is never sent again.
 */
const deliverPush = async (
  tx: Tx,
  deps: DeliveryDeps,
  row: Row & { user_id: string },
  done: Done,
  content: Content,
): Promise<Delivered | PendingSms> => {
  if (row.provider !== null) {
    await finish(tx, row, { status: 'failed', error: SEND_OUTCOME_UNKNOWN, marked: true });
    return done({ kind: 'failed', error: SEND_OUTCOME_UNKNOWN });
  }
  if (!(await pushWanted(tx, row))) {
    await finish(tx, row, { status: 'suppressed', error: 'preference_off' });
    return done({ kind: 'suppressed', reason: 'preference_off' });
  }
  const held = await throttled(tx, deps, row, done);
  if (held) return held;
  const targets = await pushTargets(tx, row.user_id);
  if (targets.length === 0) {
    await finish(tx, row, { status: 'suppressed', error: NO_PUSH_TOKEN });
    return done({ kind: 'suppressed', reason: NO_PUSH_TOKEN });
  }
  const settings = await pushSettings(tx, row.user_id);
  const message = settings.discreet
    ? await discreetCopy(tx, row)
    : await render(tx, deps, row, content);
  if (!message.ok) return settle(tx, row, done, message.outcome);
  const sender = deps.push;
  if (!sender) return done({ kind: 'waiting', reason: 'sender_not_configured' });
  const silent = pushIsSilent(settings.quiet, row.bypass_quiet_hours);
  const marked = await one<{ attempts: number }>(
    tx,
    sql`UPDATE notifications
           SET provider = ${sender.provider}, attempts = attempts + 1, silent = ${silent},
               scheduled_for = now() + ${`${PUSH_LEASE_MS} milliseconds`}::interval
         WHERE id = ${row.id}
     RETURNING attempts`,
  );
  const attempts = marked?.attempts ?? 0;
  const sealed = sealedNames(row.params);
  // The app-icon badge (TRX-017, GAP-STD18-03): counted now, in this transaction; only iOS
  // pushes carry it (Android badges are the launcher's).
  const badge = targets.some((target) => target.platform === 'ios')
    ? await pushBadgeCount(tx, row.user_id)
    : null;
  // The payload (1MM-STD-18 section 5; TRX-1175): `data` to `PushDataSchema`, the iOS
  // interruption level, and the Android channel for an app that creates the channels.
  const data = pushDataOf(
    {
      id: row.id,
      templateCode: row.template_code,
      broadcastId: row.broadcast_id,
      deepLink: row.deep_link,
      collapseKey: row.collapse_key,
      params: row.params,
    },
    silent,
  );
  const interruptionLevel = pushInterruptionLevel({
    bypassQuietHours: row.bypass_quiet_hours,
    silent,
  });
  const messages: PushMessage[] = targets.map((target) => {
    const channelId = androidChannelFor(
      { platform: target.platform, appVersion: target.app_version },
      row.category_key,
      deps.androidChannelsFromAppVersion === undefined
        ? ANDROID_CHANNELS_FROM_APP_VERSION
        : deps.androidChannelsFromAppVersion,
    );
    return {
      to: target.token,
      title: message.value.subject,
      body: message.value.text,
      data,
      priority: silent ? 'normal' : 'high',
      ...(silent ? {} : { sound: 'default' as const }),
      ...(badge !== null && target.platform === 'ios' ? { badge } : {}),
      ...(target.platform === 'ios' ? { interruptionLevel } : {}),
      ...(channelId === undefined ? {} : { channelId }),
    };
  });
  // The result, unless the row moved on meanwhile (only possible past the lease).
  const result = (run: RunTx, tickets: readonly PushTicket[] | null, failure?: string) =>
    run(async (next) => {
      const outcome = tickets
        ? ticketsOutcome(tickets)
        : { status: 'failed' as const, error: failure ?? 'send_failed' };
      const written = (await next.execute(sql`
        UPDATE notifications
           SET status = ${outcome.status}::delivery_status_t,
               error = ${outcome.status === 'failed' ? outcome.error : null},
               provider_msg_id = ${outcome.status === 'sent' ? outcome.id : null},
               sent_at = ${outcome.status === 'sent' ? sql`now()` : sql`NULL`},
               params = params - ${`{${sealed.join(',')}}`}::text[]
         WHERE id = ${row.id} AND attempts = ${attempts} AND provider_msg_id IS NULL
           AND status = 'queued'
     RETURNING id`)) as unknown as { id: string }[];
      if (written.length > 0 && tickets) {
        for (const [index, ticket] of tickets.entries()) {
          const target = targets[index];
          if (!target) continue;
          await next.execute(sql`
            INSERT INTO notification_push_tickets (notification_id, push_token_id, ticket_id, ticket_status)
            VALUES (${row.id}, ${target.id}, ${ticket.status === 'ok' ? ticket.id : null},
                    ${ticket.status === 'ok' ? 'ok' : ticket.error})
            ON CONFLICT (notification_id, push_token_id) DO NOTHING`);
          if (ticket.status === 'ok') {
            await next.execute(
              sql`UPDATE push_tokens SET last_success_at = now() WHERE id = ${target.id}`,
            );
          } else if (ticket.error === 'device_not_registered') {
            // Rule 12: the vendor says the device is gone; never sent to again.
            await next.execute(sql`
              UPDATE push_tokens SET is_active = false, invalidated_at = coalesce(invalidated_at, now())
               WHERE id = ${target.id}`);
          }
        }
      }
      return outcome;
    });
  return {
    id: row.id,
    send: async (run) => {
      // Only the send is caught: a failed write of an accepted send leaves the row marked, and it
      // ends `send_outcome_unknown` later, never sent twice.
      let tickets: PushTicket[];
      try {
        tickets = await sender.send(messages, {
          signal: AbortSignal.timeout(deps.sendTimeoutMs ?? PUSH_SEND_TIMEOUT_MS),
        });
      } catch (error) {
        const reason = failureOf(error);
        await result(run, null, reason);
        return done({ kind: 'failed', error: reason });
      }
      const outcome = await result(run, tickets);
      return done(
        outcome.status === 'sent' ? { kind: 'sent' } : { kind: 'failed', error: outcome.error },
      );
    },
  };
};

/**
 * In-app: the D16 row, which the client renders from the template's keys and the params
 * [SQL `inbox_items`]. No sealed param is copied into it. In-app is never held by a throttle:
 * `group_key` carries the batch window or the collapse key instead, so D16 can group the rows
 * (TRX-192 (1)). `actor_user_id` is the row's own (P-1033, TRX-809): a block deletes the inbox
 * rows about the blocked member by it.
 */
const deliverInApp = async (
  tx: Tx,
  row: Row & { user_id: string; template_code: string },
  done: Done,
) => {
  const sealed = new Set(sealedNames(row.params));
  const params = Object.fromEntries(
    Object.entries(row.params).filter(([name]) => !sealed.has(name)),
  );
  await tx.execute(sql`
    INSERT INTO inbox_items (user_id, template_code, params, deep_link, group_key, actor_user_id)
    VALUES (${row.user_id}, ${row.template_code}, ${JSON.stringify(params)}::jsonb, ${row.deep_link},
            ${groupKeyOf(row.throttle, row.template_code, row.collapse_key, new Date(row.created_at))},
            ${row.actor_user_id}::uuid)`);
  await finish(tx, row, { status: 'sent', error: null, sent: { provider: null, id: null } });
  return done({ kind: 'sent' }, row.user_id);
};

/**
 * P-1416 (TRX-1191, migration 0377; GAP-MOD11-53): the in-app row of a broadcast written as
 * content. The inbox row holds the copy the member is sent, as `params` `title` and `body`: the
 * member's locale, else English (rule 14), else it waits (`copy_missing`). A snapshot, as a sent
 * e-mail or push is. Its deep link is the broadcast's when it is a screen code, else empty (the app
 * opens D16). No group key and no actor: it is about no other member.
 */
const deliverInAppBroadcast = async (
  tx: Tx,
  row: Row & { user_id: string; broadcast_id: string },
  done: Done,
  content: Content,
) => {
  const byLocale = content?.in_app as Record<string, { title: string; body: string }> | undefined;
  const own = byLocale?.[row.locale];
  const copy = own ?? byLocale?.[FALLBACK_LOCALE];
  if (!copy) return done({ kind: 'waiting', reason: 'copy_missing' });
  await tx.execute(sql`
    INSERT INTO inbox_items (user_id, broadcast_id, params, deep_link)
    VALUES (${row.user_id}, ${row.broadcast_id}::uuid,
            ${JSON.stringify({ title: copy.title, body: copy.body })}::jsonb,
            ${screenCodeOrEmpty(row.deep_link)})`);
  // P-1420 (rule 14's mark): the inbox row carries the version written for the member's locale,
  // else English, so the delivered row records which.
  await markCopyLocale(tx, row, own ? row.locale : FALLBACK_LOCALE);
  await finish(tx, row, { status: 'sent', error: null, sent: { provider: null, id: null } });
  return done({ kind: 'sent' }, row.user_id);
};

/**
 * Takes the oldest due e-mail, SMS, in-app or push row not in `skip` and carries it as far as one
 * transaction goes: sent, suppressed, failed, or left queued with a reason; or, for an SMS or a
 * push, marked and ready to send once this transaction commits (`PendingSms`). Null when no row
 * is due.
 */
export const deliverNext = async (
  tx: Tx,
  deps: DeliveryDeps,
  skip: readonly string[] = [],
): Promise<Delivered | PendingSms | null> => {
  const row = await claim(tx, skip, nowOf(deps.clock), deps.onlyNotificationIds);
  if (!row) return null;
  const done: Done = (outcome, inboxOf) => ({
    id: row.id,
    templateCode: row.template_code ?? `broadcast:${String(row.broadcast_id)}`,
    channel: row.channel,
    outcome,
    ...(inboxOf ? { inboxOf } : {}),
  });

  let content: Content = null;
  if (row.broadcast_id !== null) {
    // Held shared until this transaction ends: a cancel waits for it, or came first.
    const broadcast = await one<{ status: string; content: Content }>(
      tx,
      sql`SELECT status, content FROM broadcast_campaigns WHERE id = ${row.broadcast_id} FOR SHARE`,
    );
    if (!broadcast || broadcast.status === 'cancelled') {
      await finish(tx, row, { status: 'suppressed', error: BROADCAST_CANCELLED });
      return done({ kind: 'suppressed', reason: BROADCAST_CANCELLED });
    }
    content = broadcast.content;
  }
  // P-1487 (TRX-1262): a member's marketing row is settled `suppressed` once nothing lets it go
  // out, before the v1 hold below, so a row fanned out while consent stood never waits to be sent
  // after a withdrawal (or an e-mail unsubscribe) once marketing sends.
  if (row.is_marketing && row.user_id !== null) {
    const stop = await marketingStop(tx, deps, { ...row, user_id: row.user_id });
    if (stop !== null) {
      await finish(tx, row, { status: 'suppressed', error: stop });
      return done({ kind: 'suppressed', reason: stop });
    }
  }
  // Marketing needs a current consent and an unsubscribe link (rule 6); v1 sends no marketing.
  if (row.is_marketing) return done({ kind: 'waiting', reason: 'marketing_not_in_v1' });
  if (row.channel === 'sms') return deliverSms(tx, deps, row, done);
  // `ck_notifications_recipient`: a push row always names a member.
  if (row.channel === 'push' && row.user_id !== null) {
    return deliverPush(tx, deps, { ...row, user_id: row.user_id }, done, content);
  }
  // `ck_notifications_recipient`: only e-mail, SMS and WhatsApp rows go to non-members.
  if (row.channel === 'in_app' && row.user_id !== null) {
    if (row.template_code === null && row.broadcast_id !== null) {
      return deliverInAppBroadcast(
        tx,
        { ...row, user_id: row.user_id, broadcast_id: row.broadcast_id },
        done,
        content,
      );
    }
    if (row.template_code === null) return done({ kind: 'waiting', reason: 'copy_missing' });
    return deliverInApp(
      tx,
      { ...row, user_id: row.user_id, template_code: row.template_code },
      done,
    );
  }
  return deliverEmail(tx, deps, row, done, content);
};

/**
 * One row, start to end: `deliverNext` in one transaction, then, for a marked SMS or push, the send
 * after that commit and its result in a second transaction.
 */
export const deliverOne = async (
  run: RunTx,
  deps: DeliveryDeps,
  skip: readonly string[] = [],
): Promise<Delivered | null> => {
  const first = await run((tx) => deliverNext(tx, deps, skip));
  return first && 'send' in first ? first.send(run) : first;
};
