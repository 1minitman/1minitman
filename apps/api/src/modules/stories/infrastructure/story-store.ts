import { enqueueNotification, type Database } from '@1minitman/db';
import type { AppLocale } from '@1minitman/contracts';
import { sql } from 'drizzle-orm';
import type { FieldCipher } from '../../../platform/crypto';
import { ProblemError } from '../../../platform/errors';
import { addressHash, newToken, tokenHash } from '../../newsletter';

// A website story share and a story partner's W08 link (MOD-15-API-09 part b, P-0913; TRX-688;
// [WEB W27], [WEB §3.12]; rulings of api-coordinator, 23 Dec 2026). The member and public API
// login holds nothing on `story_consents` (0155): migration 0261's `submit_story()` writes the
// submission and both partners' consent rows, and `story_partner_token()` confirms or declines by
// the token's hash. Addresses are sealed per consent row and hashed; the token is mailed (sealed
// in the outbox row) and stored only as its hash. No address, name or token is ever logged.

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
  locale: AppLocale;
  ipPrefix: string | null;
}

export interface StoryStore {
  /** The share's `W-n` reference; W08 is queued to partner 2 in the same transaction. */
  share(input: StoryShareInput): Promise<{ reference: string }>;
  /** Confirms or declines by the W08 token; throws 404 or 410 for a token it cannot take. */
  partnerToken(token: string, action: 'confirm' | 'withdraw'): Promise<'confirmed' | 'withdrawn'>;
}

const utf8 = (text: string) => new TextEncoder().encode(text);
const bytes = (value: Uint8Array) => Buffer.from(value);

const isInvalid = (error: unknown) => {
  const code =
    (error as { code?: string }).code ?? (error as { cause?: { code?: string } }).cause?.code;
  return code === '22023' || code === '23514' || code === '22P02' || code === '22001';
};

export const postgresStoryStore = (database: Database, cipher: FieldCipher | null): StoryStore => ({
  async share(input) {
    // Without a field key nothing could be sealed or sent: refused, as no partner could confirm.
    if (!cipher) throw new ProblemError('dependency_unavailable');
    const email1 = input.partner1Email.trim().toLowerCase();
    const email2 = input.partner2Email.trim().toLowerCase();
    try {
      return await database.db.transaction(async (tx) => {
        const [ids] = (await tx.execute(sql`
          SELECT uuid_v7()::text AS id, uuid_v7()::text AS p1, uuid_v7()::text AS p2`)) as unknown as {
          id: string;
          p1: string;
          p2: string;
        }[];
        const { id, p1, p2 } = ids!;
        const token = newToken();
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
          SELECT reference FROM submit_story(
            ${id}::uuid, ${p1}::uuid, ${p2}::uuid, ${JSON.stringify(body)}::text::jsonb,
            ${bytes(await cipher.encrypt(EMAIL_COLUMN, p1, utf8(email1)))}::bytea,
            ${bytes(await cipher.encrypt(EMAIL_COLUMN, p2, utf8(email2)))}::bytea,
            ${bytes(addressHash(email1))}::sha256_hash, ${bytes(addressHash(email2))}::sha256_hash,
            ${bytes(tokenHash(token))}::sha256_hash, ${input.ipPrefix}::cidr,
            ${bytes(payload)}::bytea)`)) as unknown as { reference: string }[];
        await enqueueNotification(tx, {
          templateCode: 'W08',
          recipient: {
            kind: 'story_partner',
            channel: 'email',
            // Sealed for the row's `recipient_ref_id` (partner 2's consent row), as delivery opens it.
            addressEncrypted: await cipher.encrypt(RECIPIENT_COLUMN, p2, utf8(email2)),
            addressHash: addressHash(email2),
            sourceId: p2,
          },
          locale: input.locale,
          params: {
            token_enc: Buffer.from(await cipher.encrypt(TOKEN_COLUMN, p2, utf8(token))).toString(
              'base64',
            ),
          },
          dedupeKey: `story_partner_confirm:${p2}`,
        });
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
