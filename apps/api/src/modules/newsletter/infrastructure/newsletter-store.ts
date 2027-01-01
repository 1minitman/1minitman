import type { AppLocale, Environment, NewsletterTopic } from '@1minitman/contracts';
import { allowIdle, enqueueNotification, type Database, type Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { FIELD_CIPHER_IDLE_MS, type FieldCipher } from '../../../platform/crypto';
import { ProblemError } from '../../../platform/errors';
import { addressHash, newToken, normaliseAddress, textHash, tokenHash } from '../domain/tokens';

// The website newsletter (MOD-11-API-07, P-0559; TRX-344; [WEB W36]; MOD-11 plan rules 21, 22;
// rulings of api-coordinator, 15 Dec 2026). Double opt-in: an address is `pending` until its
// confirmation token comes back, and nothing is sent to it before. Every sign-up answers the same,
// whatever the address's state (rule 21). The address is stored sealed (`email_enc`) with a hash
// for dedupe (rule 22); tokens only as hashes (THR-83). No address or token is ever logged.

/** W03, the confirmation e-mail (MOD-11 plan §4.2; deep link `/newsletter/confirm?token=:token`). */
export const CONFIRM_TEMPLATE = 'W03';
/** The consent text the form shows, hashed here; never taken from the request (GAP-MOD11-78). */
export const CONSENT_KEY = 'newsletter.consent';
/** Field-cipher columns: the row's own address, and the sealed outbox fields the worker opens. */
export const EMAIL_COLUMN = 'newsletter_subscribers.email_enc';
export const RECIPIENT_COLUMN = 'notifications.recipient_enc';
export const TOKEN_COLUMN = 'notifications.params.token_enc';

export interface NewsletterSettings {
  /** `newsletter.confirm_resend_hours` (24): W03 at most once in this many hours (rule 21). */
  resendHours: number;
  /** `newsletter.unconfirmed_purge_days` (7): the confirmation token's life (GAP-MOD11-77). */
  confirmDays: number;
}

export interface NewsletterSignup {
  email: string;
  topics: NewsletterTopic[];
  locale: AppLocale;
  consentTextVersion: string;
  sourcePage?: string | undefined;
  campaignCode?: string | undefined;
  src?: 'web' | 'qr' | 'sms' | 'email' | 'social' | undefined;
}

export interface NewsletterState {
  status: 'pending' | 'confirmed' | 'unsubscribed' | 'bounced' | 'complained';
  topics: NewsletterTopic[];
  locale: AppLocale;
}

export interface NewsletterStore {
  /** Records the sign-up and queues W03 when one is due; the same outcome for every address. */
  signup(input: NewsletterSignup): Promise<void>;
  /** Confirms by the W03 token: 404 unknown or used, 410 too old. Answers the manage token. */
  confirm(token: string): Promise<NewsletterState & { manage_token: string }>;
  /** The state by the manage token, with topics or locale changed when given. */
  preferences(
    token: string,
    change: {
      topics?: NewsletterTopic[] | undefined;
      locale?: AppLocale | undefined;
      /** Required when the topics subscribe an unsubscribed address again (a fresh consent). */
      consentTextVersion?: string | undefined;
    },
  ): Promise<NewsletterState>;
  /** Unsubscribes by the manage token; again is a no-op answering the same. */
  unsubscribe(token: string): Promise<NewsletterState>;
}

export interface NewsletterStoreDeps {
  database: Database;
  /** Null without a field key: every sign-up answers 503, whatever the address (no enumeration). */
  cipher: FieldCipher | null;
  appEnv: Environment;
  settings: () => Promise<NewsletterSettings>;
}

type Row = {
  id: string;
  status: NewsletterState['status'];
  topics: NewsletterTopic[];
  locale: AppLocale;
  sent_hours_ago: number | null;
};

const exec = async <T>(tx: Pick<Tx, 'execute'>, query: ReturnType<typeof sql>) =>
  (await tx.execute(query)) as unknown as T[];

const bytes = (value: Uint8Array) => Buffer.from(value);

/**
 * `topics` as a `text[]` literal. A JS array would bind as a row, not an array; the values are the
 * five `ck_newsletter_topics` keys the contract allows (lower case and `_` only), so the literal
 * needs no quoting, and the CHECK refuses anything else.
 */
const topicArray = (topics: readonly NewsletterTopic[]) => sql`${`{${topics.join(',')}}`}::text[]`;

const stateOf = (row: Pick<Row, 'status' | 'topics' | 'locale'>): NewsletterState => ({
  status: row.status,
  topics: row.topics,
  locale: row.locale,
});

export const postgresNewsletterStore = (deps: NewsletterStoreDeps): NewsletterStore => {
  const { database } = deps;

  /**
   * The consent text for `locale` (English when it has none). In production a text not yet
   * published is the placeholder, and placeholder wording is no valid consent: 503 (GAP-MOD11-78).
   */
  const consentText = async (tx: Pick<Tx, 'execute'>, locale: AppLocale) => {
    const rows = await exec<{ value: string; status: string }>(
      tx,
      sql`SELECT value, status FROM i18n_strings
           WHERE key = ${CONSENT_KEY} AND locale IN (${locale}::app_locale, 'en')
           ORDER BY (locale = ${locale}::app_locale) DESC LIMIT 1`,
    );
    const row = rows[0];
    if (!row || (deps.appEnv === 'production' && row.status !== 'published')) {
      throw new ProblemError(
        'dependency_unavailable',
        {
          detail: 'The newsletter is not open yet.',
        },
        { expected: true },
      );
    }
    return row.value;
  };

  /** A fresh confirmation token on the row, and W03 queued with it sealed (the invite pattern). */
  const sendConfirmation = async (
    tx: Tx,
    cipher: FieldCipher,
    row: { id: string; email: string; locale: AppLocale },
  ) => {
    const token = newToken();
    const encoder = new TextEncoder();
    const [recipient, sealed] = await Promise.all([
      cipher.encrypt(RECIPIENT_COLUMN, row.id, encoder.encode(row.email)),
      cipher.encrypt(TOKEN_COLUMN, row.id, encoder.encode(token)),
    ]);
    await tx.execute(sql`
      UPDATE newsletter_subscribers
         SET confirm_token_hash = ${bytes(tokenHash(token))}, last_confirm_sent_at = now()
       WHERE id = ${row.id}::uuid`);
    await enqueueNotification(tx, {
      templateCode: CONFIRM_TEMPLATE,
      recipient: {
        kind: 'newsletter',
        channel: 'email',
        addressEncrypted: recipient,
        addressHash: addressHash(row.email),
        sourceId: row.id,
      },
      locale: row.locale,
      params: { token_enc: Buffer.from(sealed).toString('base64') },
      dedupeKey: `newsletter_confirm:${row.id}:${Date.now()}`,
    });
  };

  /** The row a manage token names, locked; 404 when none. */
  const byManageToken = async (tx: Pick<Tx, 'execute'>, token: string) => {
    const [row] = await exec<Row>(
      tx,
      sql`SELECT id::text AS id, status::text AS status, topics, locale::text AS locale,
                 NULL::int AS sent_hours_ago
            FROM newsletter_subscribers WHERE manage_token_hash = ${bytes(tokenHash(token))}
           FOR UPDATE`,
    );
    if (!row) throw new ProblemError('not_found');
    return row;
  };

  return {
    async signup(input) {
      const cipher = deps.cipher;
      if (!cipher) throw new ProblemError('dependency_unavailable');
      const email = normaliseAddress(input.email);
      const settings = await deps.settings();
      await database.db.transaction(async (tx) => {
        await allowIdle(tx, FIELD_CIPHER_IDLE_MS, 'field encryption (KMS data key)');
        const consent = textHash(await consentText(tx, input.locale));
        const hash = bytes(addressHash(email));
        const [existing] = await exec<Row>(
          tx,
          sql`SELECT id::text AS id, status::text AS status, topics, locale::text AS locale,
                     (extract(epoch FROM now() - last_confirm_sent_at) / 3600)::float8 AS sent_hours_ago
                FROM newsletter_subscribers WHERE email_hash = ${hash} FOR UPDATE`,
        );
        // Confirmed: nothing changes (preferences is the way). Bounced or complained: suppressed.
        if (existing && !['pending', 'unsubscribed'].includes(existing.status)) return;
        if (
          existing?.status === 'pending' &&
          existing.sent_hours_ago !== null &&
          existing.sent_hours_ago < settings.resendHours
        ) {
          return;
        }
        const consentFields = sql`
          topics = ${topicArray(input.topics)}, locale = ${input.locale}::app_locale,
          consent_text_hash = ${consent}, consent_text_version = ${input.consentTextVersion},
          consented_at = now(), age_confirmed_at = now()`;
        let id: string;
        if (existing) {
          id = existing.id;
          await tx.execute(sql`
            UPDATE newsletter_subscribers
               SET status = 'pending', unsubscribed_at = NULL, ${consentFields}
             WHERE id = ${id}::uuid`);
        } else {
          const [made] = await exec<{ id: string }>(tx, sql`SELECT uuid_v7()::text AS id`);
          id = made!.id;
          const sealed = await cipher.encrypt(EMAIL_COLUMN, id, new TextEncoder().encode(email));
          // A sign-up for the same address committed meanwhile wins: its e-mail is on its way, so
          // this one answers the same 202 and sends nothing (no 500 from the unique index).
          const inserted = await exec<{ id: string }>(
            tx,
            sql`
            INSERT INTO newsletter_subscribers
              (id, email_hash, email_enc, topics, locale, source, source_page, status,
               consent_text_hash, consent_text_version, consented_at, age_confirmed_at,
               campaign_code, src)
            VALUES (${id}::uuid, ${hash}, ${bytes(sealed)}, ${topicArray(input.topics)},
                    ${input.locale}::app_locale, 'website', ${input.sourcePage ?? null}, 'pending',
                    ${consent}, ${input.consentTextVersion}, now(), now(),
                    ${input.campaignCode ?? null}, ${input.src ?? null})
            ON CONFLICT (email_hash) DO NOTHING
            RETURNING id::text AS id`,
          );
          if (inserted.length === 0) return;
        }
        await sendConfirmation(tx, cipher, { id, email, locale: input.locale });
      });
    },

    confirm: async (token) => {
      // P-1396 (TRX-1171): the settings are read through the config cache (Redis, then the pool),
      // so before the transaction opens, never while it holds the row.
      const settings = await deps.settings();
      return database.db.transaction(async (tx) => {
        const [row] = await exec<Row>(
          tx,
          sql`SELECT id::text AS id, status::text AS status, topics, locale::text AS locale,
                     (extract(epoch FROM now() - last_confirm_sent_at) / 3600)::float8 AS sent_hours_ago
                FROM newsletter_subscribers
               WHERE confirm_token_hash = ${bytes(tokenHash(token))} FOR UPDATE`,
        );
        if (!row || row.status !== 'pending') throw new ProblemError('not_found');
        if ((row.sent_hours_ago ?? Infinity) > settings.confirmDays * 24) {
          throw new ProblemError('expired');
        }
        const manage = newToken();
        await tx.execute(sql`
          UPDATE newsletter_subscribers
             SET status = 'confirmed', confirmed_at = now(), confirm_token_hash = NULL,
                 manage_token_hash = ${bytes(tokenHash(manage))}
           WHERE id = ${row.id}::uuid`);
        return { ...stateOf(row), status: 'confirmed' as const, manage_token: manage };
      });
    },

    preferences: (token, change) =>
      database.db.transaction(async (tx) => {
        const row = await byManageToken(tx, token);
        const next = {
          ...stateOf(row),
          ...(change.topics ? { topics: change.topics } : {}),
          ...(change.locale ? { locale: change.locale } : {}),
        };
        // Choosing topics again after leaving subscribes again: the manage token proves the
        // mailbox, and the consent is given afresh, recorded as sign-up records it (coordinator,
        // 15 Dec 2026, review of #547).
        let consent = sql``;
        if (change.topics && row.status === 'unsubscribed') {
          if (!change.consentTextVersion) {
            throw new ProblemError('validation', {
              errors: [
                {
                  path: 'consent_text_version',
                  code: 'required',
                  message: 'Subscribing again needs the consent text version',
                },
              ],
            });
          }
          const text = textHash(await consentText(tx, next.locale));
          consent = sql`consent_text_hash = ${bytes(text)},
                        consent_text_version = ${change.consentTextVersion}, consented_at = now(),`;
          next.status = 'confirmed';
        }
        if (change.topics || change.locale) {
          await tx.execute(sql`
            UPDATE newsletter_subscribers
               SET ${consent} topics = ${topicArray(next.topics)}, locale = ${next.locale}::app_locale,
                   status = ${next.status}::subscriber_status_t,
                   unsubscribed_at = CASE WHEN ${next.status} = 'unsubscribed'
                                          THEN unsubscribed_at END
             WHERE id = ${row.id}::uuid`);
        }
        return next;
      }),

    unsubscribe: (token) =>
      database.db.transaction(async (tx) => {
        const row = await byManageToken(tx, token);
        if (row.status === 'confirmed' || row.status === 'pending') {
          await tx.execute(sql`
            UPDATE newsletter_subscribers
               SET status = 'unsubscribed', unsubscribed_at = now(), confirm_token_hash = NULL
             WHERE id = ${row.id}::uuid`);
          return { ...stateOf(row), status: 'unsubscribed' as const };
        }
        return stateOf(row);
      }),
  };
};
