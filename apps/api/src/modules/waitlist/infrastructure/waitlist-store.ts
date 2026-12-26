import type { AppLocale, Environment } from '@1minitman/contracts';
import { enqueueNotification, type Database, type Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type { FieldCipher } from '../../../platform/crypto';
import { ProblemError } from '../../../platform/errors';
import { addressHash, newToken, textHash, tokenHash } from '../../newsletter';

// The website waitlist (MOD-15-API-08, P-0620; TRX-427; MOD-15 plan rule 18; [WEB W25], [WEB
// §5.3]; api-coordinator 16 Dec 2026). The public API's login holds nothing on waitlist_entries:
// joins and confirmations go through migration 0200's two functions. The address is stored sealed
// (`identifier_enc`) with a hash for dedupe; the confirmation token only as its hash. No answer says
// whether an address is listed. No address, token or IP is stored raw or logged.

/** W01, the confirmation e-mail (deep link `/waitlist/confirm?token=:token`, migration 0200). */
export const CONFIRM_TEMPLATE = 'W01';
/** The consent text the form shows; a draft placeholder until the owner publishes it. */
export const CONSENT_KEY = 'waitlist.consent';
/** Field-cipher columns: the entry's own address, and the sealed outbox fields the worker opens. */
export const IDENTIFIER_COLUMN = 'waitlist_entries.identifier_enc';
export const RECIPIENT_COLUMN = 'notifications.recipient_enc';
export const TOKEN_COLUMN = 'notifications.params.token_enc';

export interface WaitlistJoin {
  email: string;
  cityId?: number | undefined;
  cityText?: string | undefined;
  country: string;
  locale: AppLocale;
  /** The version of the consent text the form showed (stored with the text's hash). */
  consentTextVersion: string;
  marketingOptIn: boolean;
  sourcePage?: string | undefined;
  campaignCode?: string | undefined;
  refCode?: string | undefined;
  src?: 'web' | 'qr' | 'sms' | 'email' | 'social' | undefined;
}

export interface WaitlistStore {
  /** Records the join and queues W01 when one is due; `city_live` for a live city. */
  join(input: WaitlistJoin): Promise<'submitted' | 'city_live'>;
  /** Confirms by the W01 token; the same for every token. */
  confirm(token: string): Promise<void>;
}

export interface WaitlistStoreDeps {
  database: Database;
  /** Null without a field key: every join answers 503, whatever the address. */
  cipher: FieldCipher | null;
  appEnv: Environment;
}

const bytes = (value: Uint8Array) => Buffer.from(value);

/** A refusal of 0200's input checks (SQLSTATE 22023), wherever the driver puts the code. */
const isInputRefusal = (error: unknown): boolean => {
  const e = error as { code?: unknown; cause?: { code?: unknown } };
  return e?.code === '22023' || e?.cause?.code === '22023';
};

export const postgresWaitlistStore = (deps: WaitlistStoreDeps): WaitlistStore => {
  const { database } = deps;

  /**
   * The consent text as shown, in the locale or else English. Missing, or in production not yet
   * published, it is no valid consent: 503.
   */
  const requireConsent = async (tx: Pick<Tx, 'execute'>, locale: AppLocale): Promise<string> => {
    const [row] = (await tx.execute(sql`
      SELECT status, value FROM i18n_strings
       WHERE key = ${CONSENT_KEY} AND locale IN (${locale}::app_locale, 'en')
       ORDER BY (locale = ${locale}::app_locale) DESC LIMIT 1`)) as unknown as {
      status: string;
      value: string;
    }[];
    if (!row || (deps.appEnv === 'production' && row.status !== 'published')) {
      throw new ProblemError(
        'dependency_unavailable',
        { detail: 'The waitlist is not open yet.' },
        { expected: true },
      );
    }
    return row.value;
  };

  return {
    async join(input) {
      const cipher = deps.cipher;
      if (!cipher) throw new ProblemError('dependency_unavailable');
      const email = input.email.trim().toLowerCase();
      try {
        return await database.db.transaction(async (tx) => {
          const consent = await requireConsent(tx, input.locale);
          const [made] = (await tx.execute(sql`SELECT uuid_v7()::text AS id`)) as unknown as {
            id: string;
          }[];
          const id = made!.id;
          const encoder = new TextEncoder();
          const token = newToken();
          const [identifier, recipient, sealedToken] = await Promise.all([
            cipher.encrypt(IDENTIFIER_COLUMN, id, encoder.encode(email)),
            cipher.encrypt(RECIPIENT_COLUMN, id, encoder.encode(email)),
            cipher.encrypt(TOKEN_COLUMN, id, encoder.encode(token)),
          ]);
          const [result] = (await tx.execute(sql`
            SELECT outcome, confirm_due FROM waitlist_join(
              ${id}::uuid, 'email', ${bytes(addressHash(email))}, ${bytes(identifier)},
              ${input.cityId ?? null}::int, ${input.cityText ?? null}, ${input.country},
              ${input.locale}::app_locale, ${input.marketingOptIn}, ${bytes(tokenHash(token))},
              ${input.campaignCode ?? null}, ${input.refCode ?? null}, ${input.src ?? null},
              ${input.sourcePage ?? null}, ${bytes(textHash(consent))},
              ${input.consentTextVersion})`)) as unknown as {
            outcome: 'submitted' | 'city_live';
            confirm_due: boolean;
          }[];
          if (result!.outcome === 'city_live') return 'city_live';
          if (result!.confirm_due) {
            await enqueueNotification(tx, {
              templateCode: CONFIRM_TEMPLATE,
              recipient: {
                kind: 'waitlist',
                channel: 'email',
                addressEncrypted: recipient,
                addressHash: addressHash(email),
                sourceId: id,
              },
              locale: input.locale,
              params: { token_enc: Buffer.from(sealedToken).toString('base64') },
              dedupeKey: `waitlist_confirm:${id}`,
            });
          }
          return 'submitted';
        });
      } catch (error) {
        if (isInputRefusal(error)) {
          throw new ProblemError('validation', {
            errors: [
              { path: 'body', code: 'invalid_format', message: 'Not a valid waitlist entry' },
            ],
          });
        }
        throw error;
      }
    },

    async confirm(token) {
      await database.db.execute(sql`SELECT waitlist_confirm(${bytes(tokenHash(token))})`);
    },
  };
};
