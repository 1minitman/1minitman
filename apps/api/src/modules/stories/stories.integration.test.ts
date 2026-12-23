import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { randomBytes } from 'node:crypto';
import postgres from 'postgres';
import { createFieldCipher, localMasterKeySource } from '../../platform/crypto';
import { ProblemError } from '../../platform/errors';
import { addressHash, tokenHash } from '../newsletter';
import { postgresStoryStore } from '.';
import {
  EMAIL_COLUMN,
  PAYLOAD_COLUMN,
  RECIPIENT_COLUMN,
  TOKEN_COLUMN,
} from './infrastructure/story-store';

// MOD-15-API-09 part b (P-0913; TRX-688; [WEB W27], [WEB §3.12]) on PostgreSQL. The story store
// runs as the member and public API login through 0261's definers: a share writes the submission
// and both partners' consent rows (partner 1 confirmed, partner 2 holding the token's hash) and
// queues W08 to partner 2 with the token sealed for its link; the token then confirms, declines
// or withdraws, and an expired or unknown one is refused.

const memberUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;

describe.skipIf(!memberUrl || !ownerUrl)('stories on PostgreSQL (P-0913)', () => {
  let member: Database;
  let owner: postgres.Sql;
  const run = crypto.randomUUID().slice(0, 8);
  const cipher = createFieldCipher(localMasterKeySource(new Uint8Array(randomBytes(32))));
  const references: string[] = [];
  const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

  beforeAll(() => {
    member = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local', max: 2 });
    owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
  });
  afterAll(async () => {
    await owner`DELETE FROM notifications WHERE recipient_ref_id IN (
                  SELECT c.id FROM story_consents c JOIN contact_submissions s ON s.id = c.submission_id
                   WHERE s.reference = ANY(${references}::text[]))`;
    await owner`DELETE FROM contact_submissions WHERE reference = ANY(${references}::text[])`;
    await Promise.all([member.close(), owner.end()]);
  });

  const store = () => postgresStoryStore(member, cipher);
  const input = (n: number) => ({
    partner1Name: 'Ada',
    partner1Email: ` Ada.${run}.${n}@Example.test `,
    partner2Name: 'Obi',
    partner2Email: `Obi.${run}.${n}@example.test`,
    city: 'Lagos',
    howYouMet: 'At a friend’s wedding.',
    consents: { text: true as const, photos: false, firstNames: true, social: false },
    locale: 'en' as const,
    ipPrefix: '198.51.100.0/24',
  });
  const refusal = async (promise: Promise<unknown>) => {
    try {
      await promise;
      return 'accepted';
    } catch (error) {
      if (!(error instanceof ProblemError)) throw error;
      return `${error.code}:${(error.details as { detail?: string } | undefined)?.detail ?? ''}`;
    }
  };
  /** Shares a story and answers its reference, partner 2's row and the token W08 carries. */
  const shared = async (n: number) => {
    const { reference } = await store().share(input(n));
    references.push(reference);
    const [w08] = await owner<{ ref: string; params: Record<string, string> }[]>`
      SELECT n.recipient_ref_id::text AS ref, n.params FROM notifications n
        JOIN story_consents c ON c.id = n.recipient_ref_id
        JOIN contact_submissions s ON s.id = c.submission_id
       WHERE s.reference = ${reference} AND n.template_code = 'W08'`;
    const token = text(
      await cipher.decrypt(TOKEN_COLUMN, w08!.ref, Buffer.from(w08!.params.token_enc!, 'base64')),
    );
    return { reference, partner2: w08!.ref, token };
  };
  const consent = async (id: string) => {
    const [row] = await owner<{ confirmed: boolean; withdrawn: boolean; token: boolean }[]>`
      SELECT confirmed_at IS NOT NULL AS confirmed, withdrawn_at IS NOT NULL AS withdrawn,
             confirm_token_hash IS NOT NULL AS token
        FROM story_consents WHERE id = ${id}::uuid`;
    return { ...row! };
  };

  test('a share: the submission, both partners sealed and hashed, W08 to partner 2 with its token sealed for the link', async () => {
    const { reference, token } = await shared(1);
    expect(reference).toMatch(/^W-\d+$/);
    const [submission] = await owner<
      {
        id: string;
        kind: string;
        email: string;
        message: string;
        ip: string;
        payload: Uint8Array;
      }[]
    >`SELECT id::text AS id, kind::text, email::text, message, ip_prefix::text AS ip,
             payload_enc AS payload
        FROM contact_submissions WHERE reference = ${reference}`;
    expect({ ...submission!, id: undefined, payload: undefined }).toEqual({
      id: undefined,
      kind: 'story',
      email: `ada.${run}.1@example.test`,
      message: 'At a friend’s wedding.',
      ip: '198.51.100.0/24',
      payload: undefined,
    });
    expect(
      JSON.parse(text(await cipher.decrypt(PAYLOAD_COLUMN, submission!.id, submission!.payload))),
    ).toEqual({
      city: 'Lagos',
      partner2_name: 'Obi',
      consents: { text: true, photos: false, first_names: true, social: false },
    });
    const partners = await owner<
      {
        id: string;
        partner_no: number;
        first_name: string;
        email_enc: Uint8Array;
        email_hash: Uint8Array;
        token_hash: Uint8Array | null;
        confirmed: boolean;
      }[]
    >`SELECT id::text AS id, partner_no, first_name, email_enc, email_hash,
             confirm_token_hash AS token_hash, confirmed_at IS NOT NULL AS confirmed
        FROM story_consents WHERE submission_id = ${submission!.id}::uuid ORDER BY partner_no`;
    const emails = [`ada.${run}.1@example.test`, `obi.${run}.1@example.test`];
    expect(
      await Promise.all(
        partners.map(async (p, i) => ({
          partner: p.partner_no,
          name: p.first_name,
          email: text(await cipher.decrypt(EMAIL_COLUMN, p.id, p.email_enc)),
          hashed: Buffer.from(p.email_hash).equals(Buffer.from(addressHash(emails[i]!))),
          token: p.token_hash
            ? Buffer.from(p.token_hash).equals(Buffer.from(tokenHash(token)))
            : null,
          confirmed: p.confirmed,
        })),
      ),
    ).toEqual([
      { partner: 1, name: 'Ada', email: emails[0]!, hashed: true, token: null, confirmed: true },
      { partner: 2, name: 'Obi', email: emails[1]!, hashed: true, token: true, confirmed: false },
    ]);
    // W08 only, to partner 2, opened as delivery opens it (column and recipient_ref_id).
    const sent = await owner<
      { code: string; kind: string; ref: string; to: Uint8Array; locale: string }[]
    >`SELECT n.template_code AS code, n.recipient_kind AS kind, n.recipient_ref_id::text AS ref,
             n.recipient_enc AS to, n.locale::text
        FROM notifications n JOIN story_consents c ON c.id = n.recipient_ref_id
       WHERE c.submission_id = ${submission!.id}::uuid`;
    expect(sent).toHaveLength(1);
    expect(sent[0]!.code).toBe('W08');
    expect(sent[0]!.kind).toBe('story_partner');
    expect(sent[0]!.ref).toBe(partners[1]!.id);
    expect(text(await cipher.decrypt(RECIPIENT_COLUMN, sent[0]!.ref, sent[0]!.to))).toBe(
      emails[1]!,
    );
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  test('confirm, then withdraw (DN-18): each once; the link then answers 404', async () => {
    const { partner2, token } = await shared(2);
    expect(await store().partnerToken(token, 'confirm')).toBe('confirmed');
    expect(await refusal(store().partnerToken(token, 'confirm'))).toBe('not_found:token_invalid');
    expect(await store().partnerToken(token, 'withdraw')).toBe('withdrawn');
    expect(await consent(partner2)).toEqual({ confirmed: true, withdrawn: true, token: false });
    expect(await refusal(store().partnerToken(token, 'withdraw'))).toBe('not_found:token_invalid');
  });

  test('withdraw first: a decline, with no confirmation recorded', async () => {
    const { partner2, token } = await shared(3);
    expect(await store().partnerToken(token, 'withdraw')).toBe('withdrawn');
    expect(await consent(partner2)).toEqual({ confirmed: false, withdrawn: true, token: false });
    expect(await refusal(store().partnerToken(token, 'confirm'))).toBe('not_found:token_invalid');
  });

  test('an unconfirmed link past stories.confirm_token_days is 410 and changes nothing; an unknown one 404', async () => {
    const { partner2, token } = await shared(4);
    await owner`UPDATE story_consents SET created_at = now() - interval '8 days'
                 WHERE id = ${partner2}::uuid`;
    expect(await refusal(store().partnerToken(token, 'confirm'))).toBe('expired:token_expired');
    expect(await consent(partner2)).toEqual({ confirmed: false, withdrawn: false, token: true });
    expect(
      await refusal(store().partnerToken(randomBytes(32).toString('base64url'), 'confirm')),
    ).toBe('not_found:token_invalid');
  });

  test('one address for both partners is refused whole (422), nothing written; no field key is 503', async () => {
    const same = { ...input(5), partner2Email: `ADA.${run}.5@example.test` };
    expect(await refusal(store().share(same))).toBe('validation:');
    const [count] = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM contact_submissions
       WHERE kind = 'story' AND email = ${`ada.${run}.5@example.test`}::citext`;
    expect(count!.n).toBe(0);
    expect(await refusal(postgresStoryStore(member, null).share(input(6)))).toBe(
      'dependency_unavailable:',
    );
  });
});
