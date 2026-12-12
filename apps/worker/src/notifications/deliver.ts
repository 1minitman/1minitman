import type { Tx } from '@1minitman/db';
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
  type SmsSender,
} from '@1minitman/messaging';
import type { BroadcastContent } from '@1minitman/contracts';
import { FieldEncryptionUnavailableError, type FieldCipher } from '@1minitman/storage';
import { sql } from 'drizzle-orm';
import { BROADCAST_CANCELLED } from './broadcasts';

// One row of `notifications.deliver` v1: e-mail (MOD-11-WRK-01a, TRX-149), SMS and in-app
// (MOD-11-WRK-01b, TRX-151); push waits for slice C. Broadcast rows (MOD-11-API-05b, TRX-167) are
// delivered as their template's rows are, or, for content written for the broadcast, as that
// content: an e-mail as written in the member's locale, else English (GAP-MOD11-54); an in-app row
// waits, as the inbox holds templates only (GAP-MOD11-53). A row of a cancelled broadcast ends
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

/** The bound on one SMS send; the senders get it too (`timeoutMs`). */
export const SMS_SEND_TIMEOUT_MS = DEFAULT_SEND_TIMEOUT_MS;
/**
 * How long a marked SMS row is kept from other runs: longer than a send can take, with the
 * commit of its result, so a row is never judged unknown while its send is still running.
 */
export const SMS_LEASE_MS = 5 * 60_000;
/** The end of an SMS row whose send may or may not have reached the member: never sent again. */
export const SEND_OUTCOME_UNKNOWN = 'send_outcome_unknown';

export interface DeliveryDeps {
  sender: EmailSender;
  /** The SMS sender of each vendor code this worker can send through. */
  smsSenders: Readonly<Record<string, SmsSender>>;
  /** The vendor code that sends one-time codes now (`otpSmsVendor`, GAP-MOD02-33), or null. */
  smsVendor: () => Promise<string | null>;
  /** Null without REDIS_URL: the inbox row is still written; the badge rebuilds on read. */
  inbox?: InboxSignal | null;
  /** Null when this environment has no field key: rows that need one wait (TRX-149 (c)). */
  cipher: FieldCipher | null;
  /** `ADMIN_CONSOLE_ORIGIN`: the base of staff links (GAP-MOD11-14). */
  consoleOrigin?: string;
  /** `PUBLIC_SITE_URL`: the base of every other web link (GAP-MOD11-14). */
  siteUrl?: string;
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
  /** The inbox holds template rows only, so content written for a broadcast waits (GAP-MOD11-53). */
  | 'in_app_content_not_in_v1'
  /** No template sends SMS to a member, and v1 reads no member's number (TRX-151). */
  | 'member_sms_not_in_v1';

export type Outcome =
  | { kind: 'sent' }
  /** A suppression or the member's preference: not sent, by rule. */
  | { kind: 'suppressed'; reason: string }
  | { kind: 'failed'; error: string }
  | { kind: 'waiting'; reason: WaitReason };

export interface Delivered {
  id: string;
  /** The template, or `broadcast:{id}` for content written for a broadcast. */
  templateCode: string;
  channel: Channel;
  outcome: Outcome;
  /** The member whose inbox gained a row: signal them once the transaction has committed. */
  inboxOf?: string;
}

export type Channel = 'email' | 'sms' | 'in_app';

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
  is_marketing: boolean;
  /** Set on a queued SMS row once its send was marked (TRX-158). */
  provider: string | null;
}

/** A broadcast row with the broadcast's content, once its status was checked. */
type Content = BroadcastContent | null;

const FALLBACK_LOCALE = 'en';
const decoder = new TextDecoder();

const one = async <T>(tx: Tx, query: ReturnType<typeof sql>) =>
  ((await tx.execute(query)) as unknown as T[])[0];

/** The oldest due e-mail, SMS or in-app row not in `skip`, locked; undefined when there is none. */
const claim = (tx: Tx, skip: readonly string[]) =>
  one<Row>(
    tx,
    sql`SELECT n.id, n.channel::text AS channel, n.user_id, n.template_code, n.broadcast_id,
               n.locale::text AS locale, n.params,
               n.recipient_kind, n.recipient_enc, n.recipient_ref_id,
               c.key AS category_key, t.title_key, t.body_key,
               coalesce(b.deep_link, t.deep_link, '') AS deep_link,
               coalesce(t.required_channels::text[], '{}') AS required, c.default_email,
               c.is_marketing, n.provider
          FROM notifications n
          LEFT JOIN notification_templates t ON t.code = n.template_code
          LEFT JOIN broadcast_campaigns b ON b.id = n.broadcast_id
          JOIN notification_categories c ON c.key = coalesce(t.category_key, b.category_key)
         WHERE n.channel IN ('email', 'sms', 'in_app') AND n.status = 'queued' AND n.scheduled_for <= now()
           AND NOT (n.id = ANY(${`{${skip.join(',')}}`}::uuid[]))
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
}

const contentOf = (row: Row, content: Content): Step<RenderedMessage> => {
  const byLocale = content?.email as Record<string, { subject: string; body: string }> | undefined;
  const message = byLocale?.[row.locale] ?? byLocale?.[FALLBACK_LOCALE];
  return message
    ? { ok: true, value: { subject: message.subject, text: message.body } }
    : wait('copy_missing');
};

const render = async (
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
  const address = await addressOf(tx, deps, row);
  if (!address.ok) return settle(tx, row, done, address.outcome);
  const suppressed = await suppression(tx, row, address.value);
  if (suppressed !== null || !(await wanted(tx, row))) {
    const reason = suppressed === null ? 'preference_off' : `suppressed:${suppressed}`;
    await finish(tx, row, { status: 'suppressed', error: reason });
    return done({ kind: 'suppressed', reason });
  }
  const message = await render(tx, deps, row, content);
  if (!message.ok) return settle(tx, row, done, message.outcome);
  const html = await htmlOf(tx, row, message.value);
  return attempt(tx, row, done, () =>
    deps.sender.send({
      to: address.value,
      subject: message.value.subject,
      text: message.value.text,
      html,
      idempotencyKey: `notification:${row.id}`,
    }),
  );
};

/** The second step of an SMS: the send, after the marker committed (TRX-158). */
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
  const number = await numberOf(deps, row);
  if (!number.ok) return settle(tx, row, done, number.outcome);
  const message = await render(tx, deps, row);
  if (!message.ok) return settle(tx, row, done, message.outcome);
  const vendor = await deps.smsVendor();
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
          { signal: AbortSignal.timeout(SMS_SEND_TIMEOUT_MS) },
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

/**
 * In-app: the D16 row, which the client renders from the template's keys and the params
 * [SQL `inbox_items`]. No sealed param is copied into it. `group_key` (collapse) and
 * `actor_user_id` are left for MOD-11-WRK-02 and the enqueuing modules.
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
    INSERT INTO inbox_items (user_id, template_code, params, deep_link)
    VALUES (${row.user_id}, ${row.template_code}, ${JSON.stringify(params)}::jsonb, ${row.deep_link})`);
  await finish(tx, row, { status: 'sent', error: null, sent: { provider: null, id: null } });
  return done({ kind: 'sent' }, row.user_id);
};

/**
 * Takes the oldest due e-mail, SMS or in-app row not in `skip` and carries it as far as one
 * transaction goes: sent, suppressed, failed, or left queued with a reason; or, for an SMS, marked
 * and ready to send once this transaction commits (`PendingSms`). Null when no row is due.
 */
export const deliverNext = async (
  tx: Tx,
  deps: DeliveryDeps,
  skip: readonly string[] = [],
): Promise<Delivered | PendingSms | null> => {
  const row = await claim(tx, skip);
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
  // Marketing needs a current consent and an unsubscribe link (rule 6); v1 sends no marketing.
  if (row.is_marketing) return done({ kind: 'waiting', reason: 'marketing_not_in_v1' });
  if (row.channel === 'sms') return deliverSms(tx, deps, row, done);
  // `ck_notifications_recipient`: only e-mail, SMS and WhatsApp rows go to non-members.
  if (row.channel === 'in_app' && row.user_id !== null) {
    if (row.template_code === null) {
      return done({ kind: 'waiting', reason: 'in_app_content_not_in_v1' });
    }
    return deliverInApp(
      tx,
      { ...row, user_id: row.user_id, template_code: row.template_code },
      done,
    );
  }
  return deliverEmail(tx, deps, row, done, content);
};

/**
 * One row, start to end: `deliverNext` in one transaction, then, for a marked SMS, the send after
 * that commit and its result in a second transaction.
 */
export const deliverOne = async (
  run: RunTx,
  deps: DeliveryDeps,
  skip: readonly string[] = [],
): Promise<Delivered | null> => {
  const first = await run((tx) => deliverNext(tx, deps, skip));
  return first && 'send' in first ? first.send(run) : first;
};
