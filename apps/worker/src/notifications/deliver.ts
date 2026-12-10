import type { Tx } from '@1minitman/db';
import { SenderError, type EmailSender } from '@1minitman/messaging';
import { FieldEncryptionUnavailableError, type FieldCipher } from '@1minitman/storage';
import { sql } from 'drizzle-orm';
import { argumentsOf, buildLink, plainValues, renderCopy, type Copy } from './render';

// One e-mail of `notifications.deliver` v1 (MOD-11-WRK-01a, TRX-149): e-mail only, templates only
// (a broadcast row has no template and waits for the broadcast slice). Every step runs in the
// transaction that holds the row (`FOR UPDATE SKIP LOCKED`), so two runs never take the same row.
// The vendor call is made inside it with the row's id as the idempotency key: a run that dies
// after the send and before the commit leaves the row queued, and the next run's send of the
// same key is not delivered twice (MOD-11 rule 2).
//
// Nothing about the message reaches a log or the `error` column: no address, body, code or token
// (rule 23). `error` holds a reason word, or the vendor's failure kind and HTTP status.

/** The column an address is sealed for (`recipient_enc`), bound to `recipient_ref_id` (TRX-120). */
export const RECIPIENT_COLUMN = 'notifications.recipient_enc';
/** The column a sealed param is bound to: `notifications.params.<name>_enc` (GAP-MOD11-13). */
export const paramColumn = (name: string) => `notifications.params.${name}`;

export interface DeliveryDeps {
  sender: EmailSender;
  /** Null when this environment has no field key: rows that need one wait (TRX-149 (c)). */
  cipher: FieldCipher | null;
  /** `ADMIN_CONSOLE_ORIGIN`: the base of staff links (GAP-MOD11-14). */
  consoleOrigin?: string;
  /** `PUBLIC_SITE_URL`: the base of every other web link (GAP-MOD11-14). */
  siteUrl?: string;
}

/** Why a row was left queued for a later run. */
export type WaitReason =
  | 'copy_missing'
  | 'copy_unrenderable'
  | 'link_base_missing'
  | 'field_key_missing'
  | 'sender_not_configured'
  | 'marketing_not_in_v1';

export type Outcome =
  | { kind: 'sent' }
  /** A suppression or the member's preference: not sent, by rule. */
  | { kind: 'suppressed'; reason: string }
  | { kind: 'failed'; error: string }
  | { kind: 'waiting'; reason: WaitReason };

export interface Delivered {
  id: string;
  templateCode: string;
  outcome: Outcome;
}

interface Row {
  id: string;
  user_id: string | null;
  template_code: string;
  locale: string;
  params: Record<string, unknown>;
  recipient_kind: string;
  recipient_enc: Uint8Array | null;
  recipient_ref_id: string | null;
  category_key: string;
  title_key: string;
  body_key: string;
  deep_link: string;
  required: string[];
  default_email: boolean;
  is_marketing: boolean;
}

const FALLBACK_LOCALE = 'en';
const decoder = new TextDecoder();

const one = async <T>(tx: Tx, query: ReturnType<typeof sql>) =>
  ((await tx.execute(query)) as unknown as T[])[0];

/** The oldest due e-mail row not in `skip`, locked; undefined when there is none. */
const claim = (tx: Tx, skip: readonly string[]) =>
  one<Row>(
    tx,
    sql`SELECT n.id, n.user_id, n.template_code, n.locale::text AS locale, n.params,
               n.recipient_kind, n.recipient_enc, n.recipient_ref_id,
               t.category_key, t.title_key, t.body_key, t.deep_link,
               t.required_channels::text[] AS required, c.default_email, c.is_marketing
          FROM notifications n
          JOIN notification_templates t ON t.code = n.template_code
          JOIN notification_categories c ON c.key = t.category_key
         WHERE n.channel = 'email' AND n.status = 'queued' AND n.scheduled_for <= now()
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
    sent?: { provider: string; id: string };
  },
) => {
  const sealed = sealedNames(row.params);
  await tx.execute(sql`
    UPDATE notifications
       SET status = ${set.status}::delivery_status_t,
           error = ${set.error},
           attempts = attempts + ${set.status === 'suppressed' ? 0 : 1},
           provider = ${set.sent?.provider ?? null},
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

/** Rule 13: a hard bounce, complaint or manual entry stops every e-mail; an unsubscribe only marketing. */
const suppression = async (tx: Tx, row: Row, address: string) => {
  const found = await one<{ reason: string }>(
    tx,
    sql`SELECT reason FROM email_suppressions WHERE email = ${address}`,
  );
  if (!found) return null;
  return found.reason === 'unsubscribe_marketing' && !row.is_marketing ? null : found.reason;
};

/** Rules 4 and 5: a required channel is always sent; otherwise the member's switch or the default. */
const wanted = async (tx: Tx, row: Row) => {
  if (row.required.includes('email') || row.user_id === null) return true;
  const preference = await one<{ enabled: boolean }>(
    tx,
    sql`SELECT enabled FROM notification_preferences
         WHERE user_id = ${row.user_id} AND category_key = ${row.category_key} AND channel = 'email'`,
  );
  return preference?.enabled ?? row.default_email;
};

/** The published title and body in the row's locale, each falling back to English (rule 14). */
const copyOf = async (tx: Tx, row: Row) => {
  const strings = (await tx.execute(sql`
    SELECT key, locale::text AS locale, value, is_icu FROM i18n_strings
     WHERE key IN (${row.title_key}, ${row.body_key}) AND status = 'published'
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
    return found && { value: found.value, isIcu: found.is_icu };
  };
  return { title: pick(row.title_key), body: pick(row.body_key) };
};

const render = async (
  tx: Tx,
  deps: DeliveryDeps,
  row: Row,
): Promise<Step<{ subject: string; text: string }>> => {
  const { title, body } = await copyOf(tx, row);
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
    value: { subject: (subject as { text: string }).text, text: (text as { text: string }).text },
  };
};

/**
 * Takes the oldest due e-mail row not in `skip` and carries it as far as it goes: sent, suppressed,
 * failed, or left queued with a reason. Null when no row is due.
 */
export const deliverNext = async (
  tx: Tx,
  deps: DeliveryDeps,
  skip: readonly string[] = [],
): Promise<Delivered | null> => {
  const row = await claim(tx, skip);
  if (!row) return null;
  const done = (outcome: Outcome): Delivered => ({
    id: row.id,
    templateCode: row.template_code,
    outcome,
  });

  // Marketing needs a current consent and an unsubscribe link (rule 6); v1 sends no marketing.
  if (row.is_marketing) return done({ kind: 'waiting', reason: 'marketing_not_in_v1' });

  const address = await addressOf(tx, deps, row);
  if (!address.ok) {
    if (address.outcome.kind === 'failed')
      await finish(tx, row, { status: 'failed', error: address.outcome.error });
    return done(address.outcome);
  }
  const suppressed = await suppression(tx, row, address.value);
  if (suppressed !== null || !(await wanted(tx, row))) {
    const reason = suppressed === null ? 'preference_off' : `suppressed:${suppressed}`;
    await finish(tx, row, { status: 'suppressed', error: reason });
    return done({ kind: 'suppressed', reason });
  }
  const message = await render(tx, deps, row);
  if (!message.ok) {
    if (message.outcome.kind === 'failed')
      await finish(tx, row, { status: 'failed', error: message.outcome.error });
    return done(message.outcome);
  }
  try {
    const sent = await deps.sender.send({
      to: address.value,
      subject: message.value.subject,
      text: message.value.text,
      idempotencyKey: `notification:${row.id}`,
    });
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
    const reason = error instanceof SenderError ? error.message : 'send_failed';
    await finish(tx, row, { status: 'failed', error: reason });
    return done({ kind: 'failed', error: reason });
  }
};
