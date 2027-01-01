import { allowIdle, enqueueNotification, type Database, type Tx } from '@1minitman/db';
import type { AppLocale } from '@1minitman/contracts';
import type { ARGUMENT_LINE_COPY } from '@1minitman/i18n';
import { renderCopy } from '@1minitman/messaging';
import { sql } from 'drizzle-orm';
import { randomInt } from 'node:crypto';
import { FIELD_CIPHER_IDLE_MS, type FieldCipher } from '../../../platform/crypto';
import { ProblemError } from '../../../platform/errors';
import type { Logger } from '../../../platform/logger';
import { addressHash, newToken, tokenHash } from '../../newsletter';

// A website story share and a story partner's W08 link (MOD-15-API-09 part b, P-0913; TRX-688;
// [WEB W27], [WEB §3.12]; rulings of api-coordinator, 23 Dec 2026). The member and public API
// login holds nothing on `story_consents` (0155): migration 0261's `submit_story()` writes the
// submission and both partners' consent rows, and `story_partner_token()` confirms or declines by
// the token's hash. Addresses are sealed per consent row and hashed; each partner's token is
// mailed (W08, sealed in the outbox row) and stored only as its hash. While either address has a
// pending link, nothing is written or sent and the answer is a decoy shaped like a real one (review
// of #895, H2). No address, name or token is ever logged.
//
// P-1179 (TRX-953, GAP-MOD15-30; coordinator, 28 Dec 2026): up to 3 photos, each an unattached
// `story_photo` upload whose scan is `clean` (409 `media_not_ready` while pending; 422 for one
// that is not a story photo, unknown, infected or already used), locked before the definer runs
// and attached to the share's `contact_submissions` row after it (so the scan, `web_uploads.purge`,
// `contact.retention`, the legal hold and `stories.withdraw` all find them). A suppressed share
// attaches nothing: its photos stay orphans and `web_uploads.purge` deletes them after 24 h. Each
// partner's W08 says how many photos there are (`w08.photos`, a placeholder, GAP-MOD15-38), so a
// confirmation covers them.

/** The photos line of W08 (`ARGUMENT_LINE_COPY`, migration 0343). */
export const PHOTOS_LINE_KEY = 'w08.photos' satisfies keyof typeof ARGUMENT_LINE_COPY;

/** The column each partner's address is sealed for, per consent row. */
export const EMAIL_COLUMN = 'story_consents.email_enc';
/** The column the share's other fields are sealed for, per submission. */
export const PAYLOAD_COLUMN = 'contact_submissions.payload_enc';
export const RECIPIENT_COLUMN = 'notifications.recipient_enc';
/** W08's link token (deep link `/stories/confirm?token=:token`, migration 0261). */
export const TOKEN_COLUMN = 'notifications.params.token_enc';

export interface StoryShareInput {
  partner1Name: string;
  partner1Email: string;
  partner2Name: string;
  partner2Email: string;
  city: string;
  howYouMet: string;
  consents: { text: true; photos: boolean; firstNames: boolean; social: boolean };
  /** P-1179: `story_photo` uploads, at most 3, none twice; only with `consents.photos`. */
  photoIds: readonly string[];
  locale: AppLocale;
  ipPrefix: string | null;
}

export interface StoryStore {
  /**
   * The share's `W-n` reference; W08 is queued to each partner in the same transaction. A
   * suppressed share answers a decoy reference, writes nothing and queues nothing.
   */
  share(input: StoryShareInput, logger: Pick<Logger, 'warn'>): Promise<{ reference: string }>;
  /** Confirms or declines by the W08 token; throws 404 or 410 for a token it cannot take. */
  partnerToken(token: string, action: 'confirm' | 'withdraw'): Promise<'confirmed' | 'withdrawn'>;
}

/**
 * The honeypot's answer, made before the database is reached: a random number shaped like a real
 * reference. A suppressed share's answer is not this: 0262 draws it from `contact_public_ref_seq`,
 * so a person who quotes it never quotes someone else's (P-0929).
 */
export const decoyReference = () => `W-${randomInt(100_001, 1_000_000)}`;

const utf8 = (text: string) => new TextEncoder().encode(text);
const bytes = (value: Uint8Array) => Buffer.from(value);

const isInvalid = (error: unknown) => {
  const code =
    (error as { code?: string }).code ?? (error as { cause?: { code?: string } }).cause?.code;
  return code === '22023' || code === '23514' || code === '22P02' || code === '22001';
};

const photosRefused = (message: string) =>
  new ProblemError('validation', {
    errors: [{ path: 'photo_ids', code: 'not_allowed', message }],
  });

/**
 * Locks the share's photos and checks each: a `story_photo` upload, unattached and clean. An
 * unknown, other-purpose, infected, wrong-type or used one is 422; a pending one 409.
 */
const lockPhotos = async (tx: Pick<Tx, 'execute'>, ids: readonly string[]) => {
  if (ids.length === 0) return;
  const rows = (await tx.execute(sql`
    SELECT id::text AS id, purpose, scan_status AS "scanStatus",
           attached_to_id IS NOT NULL AS attached
      FROM web_uploads WHERE id = ANY(${`{${ids.join(',')}}`}::uuid[])
     ORDER BY id
       FOR UPDATE`)) as unknown as {
    id: string;
    purpose: string;
    scanStatus: 'pending' | 'clean' | 'infected' | 'rejected_type';
    attached: boolean;
  }[];
  const byId = new Map(rows.map((row) => [row.id, row]));
  for (const id of ids) {
    const row = byId.get(id);
    if (!row || row.purpose !== 'story_photo') throw photosRefused('A photo was not found');
    if (row.attached) throw photosRefused('A photo is already used');
    if (row.scanStatus === 'infected' || row.scanStatus === 'rejected_type') {
      throw photosRefused('A photo could not be accepted');
    }
    if (row.scanStatus !== 'clean') throw new ProblemError('media_not_ready');
  }
};

/**
 * W08's `photos`: empty without photos; else a space and `w08.photos` for the count, in the
 * share's locale or else English. Without that copy no partner could be told: 503, nothing written.
 */
const photosLine = async (
  tx: Pick<Tx, 'execute'>,
  locale: AppLocale,
  count: number,
): Promise<string> => {
  if (count === 0) return '';
  const [row] = (await tx.execute(sql`
    SELECT value, is_icu, locale::text AS locale FROM i18n_strings
     WHERE key = ${PHOTOS_LINE_KEY} AND status = 'published'
       AND locale IN (${locale}::app_locale, 'en')
     ORDER BY (locale = ${locale}::app_locale) DESC LIMIT 1`)) as unknown as {
    value: string;
    is_icu: boolean;
    locale: string;
  }[];
  const rendered =
    row &&
    renderCopy(
      { value: row.value, isIcu: row.is_icu, locale: row.locale },
      { count: String(count) },
    );
  if (!rendered?.ok) throw new ProblemError('dependency_unavailable');
  return ` ${rendered.text}`;
};

export const postgresStoryStore = (database: Database, cipher: FieldCipher | null): StoryStore => ({
  async share(input, logger) {
    // Without a field key nothing could be sealed or sent: refused, as no partner could confirm.
    if (!cipher) throw new ProblemError('dependency_unavailable');
    const email1 = input.partner1Email.trim().toLowerCase();
    const email2 = input.partner2Email.trim().toLowerCase();
    try {
      return await database.db.transaction(async (tx) => {
        await allowIdle(tx, FIELD_CIPHER_IDLE_MS, 'field encryption (KMS data key)');
        const [ids] = (await tx.execute(sql`
          SELECT uuid_v7()::text AS id, uuid_v7()::text AS p1, uuid_v7()::text AS p2`)) as unknown as {
          id: string;
          p1: string;
          p2: string;
        }[];
        const { id, p1, p2 } = ids!;
        await lockPhotos(tx, input.photoIds);
        const photos = await photosLine(tx, input.locale, input.photoIds.length);
        const tokens = { [p1]: newToken(), [p2]: newToken() };
        const payload = await cipher.encrypt(
          PAYLOAD_COLUMN,
          id,
          utf8(
            JSON.stringify({
              city: input.city,
              partner2_name: input.partner2Name,
              consents: {
                text: input.consents.text,
                photos: input.consents.photos,
                first_names: input.consents.firstNames,
                social: input.consents.social,
              },
            }),
          ),
        );
        const body = {
          partner1_name: input.partner1Name,
          partner1_email: email1,
          partner2_name: input.partner2Name,
          how_you_met: input.howYouMet,
          locale: input.locale,
        };
        const [row] = (await tx.execute(sql`
          SELECT outcome, reference FROM submit_story(
            ${id}::uuid, ${p1}::uuid, ${p2}::uuid, ${JSON.stringify(body)}::text::jsonb,
            ${bytes(await cipher.encrypt(EMAIL_COLUMN, p1, utf8(email1)))}::bytea,
            ${bytes(await cipher.encrypt(EMAIL_COLUMN, p2, utf8(email2)))}::bytea,
            ${bytes(addressHash(email1))}::sha256_hash, ${bytes(addressHash(email2))}::sha256_hash,
            ${bytes(tokenHash(tokens[p1]!))}::sha256_hash,
            ${bytes(tokenHash(tokens[p2]!))}::sha256_hash, ${input.ipPrefix}::cidr,
            ${bytes(payload)}::bytea)`)) as unknown as {
          outcome: 'submitted' | 'suppressed';
          reference: string;
        }[];
        if (row!.outcome === 'suppressed') {
          // No metrics counter exists in the API yet: the warning is the count (no address).
          logger.warn('story share suppressed: an address has a pending link', {
            reason: 'story_invite_pending',
          });
          // A reference from the real sequence, which no submission holds (0262).
          return { reference: row!.reference };
        }
        if (input.photoIds.length > 0) {
          const list = `{${input.photoIds.join(',')}}`;
          await tx.execute(sql`
            UPDATE web_uploads
               SET attached_to_type = 'contact_submissions', attached_to_id = ${id}::uuid
             WHERE id = ANY(${list}::uuid[]) AND attached_to_id IS NULL`);
          await tx.execute(sql`
            UPDATE contact_submissions SET attachment_ids = ${list}::uuid[] WHERE id = ${id}::uuid`);
        }
        for (const [partnerId, email] of [
          [p1, email1],
          [p2, email2],
        ] as const) {
          await enqueueNotification(tx, {
            templateCode: 'W08',
            recipient: {
              kind: 'story_partner',
              channel: 'email',
              // Sealed for the row's `recipient_ref_id` (the partner's consent row), as delivery opens it.
              addressEncrypted: await cipher.encrypt(RECIPIENT_COLUMN, partnerId, utf8(email)),
              addressHash: addressHash(email),
              sourceId: partnerId,
            },
            locale: input.locale,
            params: {
              token_enc: Buffer.from(
                await cipher.encrypt(TOKEN_COLUMN, partnerId, utf8(tokens[partnerId]!)),
              ).toString('base64'),
              // P-1179: the photos line, or empty; the confirmation covers what this states.
              photos,
            },
            dedupeKey: `story_partner_confirm:${partnerId}`,
          });
        }
        return { reference: row!.reference };
      });
    } catch (error) {
      if (error instanceof ProblemError) throw error;
      if (isInvalid(error)) {
        throw new ProblemError('validation', {
          errors: [{ path: 'body', code: 'invalid_format', message: 'Not a valid story share' }],
        });
      }
      throw error;
    }
  },

  async partnerToken(token, action) {
    const [row] = (await database.db.execute(sql`
      SELECT story_partner_token(${bytes(tokenHash(token))}::sha256_hash, ${action}) AS outcome`)) as unknown as {
      outcome: 'confirmed' | 'withdrawn' | 'not_found' | 'expired';
    }[];
    switch (row!.outcome) {
      case 'not_found':
        throw new ProblemError('not_found', { detail: 'token_invalid' });
      case 'expired':
        throw new ProblemError('expired', { detail: 'token_expired' });
      default:
        return row!.outcome;
    }
  },
});
