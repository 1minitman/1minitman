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

// MOD-15-API-09 part b (P-0913; TRX-688; [WEB W27], [WEB §3.12]; review of #895, H1 and H2) on
// PostgreSQL. The story store runs as the member and public API login through 0261's definers: a
// share writes the submission and both partners' consent rows, each unconfirmed with its own
// token's hash, and queues W08 to each partner with that token sealed for its link; a share naming
// an address that already has a pending link writes and sends nothing and answers a decoy. A token
// then confirms, declines or withdraws, and an expired or unknown one is refused. P-1179
// (GAP-MOD15-30): clean `story_photo` uploads attached to the share's submission, the rest refused,
// and W08 saying how many photos there are.

const memberUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;

describe.skipIf(!memberUrl || !ownerUrl)('stories on PostgreSQL (P-0913)', () => {
  let member: Database;
  let owner: postgres.Sql;
  const run = crypto.randomUUID().slice(0, 8);
  const cipher = createFieldCipher(localMasterKeySource(new Uint8Array(randomBytes(32))));
  const references: string[] = [];
  const uploads: string[] = [];
  const warnings: unknown[] = [];
  const logger = { warn: (...args: unknown[]) => void warnings.push(args) };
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
    await owner`DELETE FROM web_uploads WHERE id = ANY(${uploads}::uuid[])`;
    await Promise.all([member.close(), owner.end()]);
  });

  const store = () => postgresStoryStore(member, cipher);
  const address = (who: string, n: number) => `${who}.${run}.${n}@example.test`;
  const input = (n: number, second = n) => ({
    partner1Name: 'Ada',
    partner1Email: ` Ada.${run}.${n}@Example.test `,
    partner2Name: 'Obi',
    partner2Email: `Obi.${run}.${second}@example.test`,
    city: 'Lagos',
    howYouMet: 'At a friend’s wedding.',
    consents: { text: true as const, photos: false, firstNames: true, social: false },
    photoIds: [] as string[],
    locale: 'en' as const,
    ipPrefix: '198.51.100.0/24',
  });
  /** A `web_uploads` row as the upload route and the scan leave it (P-1179). */
  const upload = async (
    status: 'pending' | 'clean' | 'infected' | 'rejected_type' = 'clean',
    purpose = 'story_photo',
  ) => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO web_uploads (purpose, storage_key, mime_type, bytes, scan_status, scanned_at,
                               exif_stripped, upload_url_expires_at)
      VALUES (${purpose}, ${`web/${purpose}/${crypto.randomUUID()}`}, 'image/jpeg', 1024, ${status},
              CASE WHEN ${status} = 'pending' THEN NULL ELSE now() END, ${status} = 'clean',
              now() + interval '10 minutes')
      RETURNING id::text AS id`;
    uploads.push(row!.id);
    return row!.id;
  };
  const attachedTo = async (ids: string[]) =>
    (
      await owner<{ id: string; type: string | null; to: string | null }[]>`
        SELECT id::text AS id, attached_to_type AS type, attached_to_id::text AS to
          FROM web_uploads WHERE id = ANY(${ids}::uuid[]) ORDER BY id`
    ).map((row) => ({ ...row }));
  const photosParam = async (reference: string) =>
    (
      await owner<{ photos: string | null }[]>`
        SELECT n.params ->> 'photos' AS photos
          FROM notifications n JOIN story_consents c ON c.id = n.recipient_ref_id
          JOIN contact_submissions s ON s.id = c.submission_id
         WHERE s.reference = ${reference} AND n.template_code = 'W08' ORDER BY c.partner_no`
    ).map((row) => row.photos);
  const refusal = async (promise: Promise<unknown>) => {
    try {
      await promise;
      return 'accepted';
    } catch (error) {
      if (!(error instanceof ProblemError)) throw error;
      return `${error.code}:${(error.details as { detail?: string } | undefined)?.detail ?? ''}`;
    }
  };
  /** The W08 rows of a stored share, by partner, each opened as delivery opens it. */
  const mails = async (reference: string) => {
    const rows = await owner<
      { ref: string; partner: number; to: Uint8Array; params: Record<string, string> }[]
    >`SELECT n.recipient_ref_id::text AS ref, c.partner_no AS partner, n.recipient_enc AS to,
             n.params
        FROM notifications n JOIN story_consents c ON c.id = n.recipient_ref_id
        JOIN contact_submissions s ON s.id = c.submission_id
       WHERE s.reference = ${reference} AND n.template_code = 'W08' ORDER BY c.partner_no`;
    return Promise.all(
      rows.map(async (row) => ({
        ref: row.ref,
        partner: row.partner,
        to: text(await cipher.decrypt(RECIPIENT_COLUMN, row.ref, row.to)),
        token: text(
          await cipher.decrypt(TOKEN_COLUMN, row.ref, Buffer.from(row.params.token_enc!, 'base64')),
        ),
      })),
    );
  };
  /** Shares a story; answers its reference and each partner's row and token. */
  const shared = async (n: number) => {
    const { reference } = await store().share(input(n), logger);
    references.push(reference);
    const [one, two] = await mails(reference);
    return { reference, partner1: one!, partner2: two! };
  };
  const consent = async (id: string) => {
    const [row] = await owner<{ confirmed: boolean; withdrawn: boolean; token: boolean }[]>`
      SELECT confirmed_at IS NOT NULL AS confirmed, withdrawn_at IS NOT NULL AS withdrawn,
             confirm_token_hash IS NOT NULL AS token
        FROM story_consents WHERE id = ${id}::uuid`;
    return { ...row! };
  };
  const stored = async (email: string) => {
    const [row] = await owner<{ submissions: number; consents: number; mails: number }[]>`
      SELECT (SELECT count(*)::int FROM contact_submissions
               WHERE kind = 'story' AND email = ${email}::citext) AS submissions,
             (SELECT count(*)::int FROM story_consents
               WHERE email_hash = ${Buffer.from(addressHash(email))}) AS consents,
             (SELECT count(*)::int FROM notifications
               WHERE template_code = 'W08' AND recipient_hash = ${Buffer.from(addressHash(email))}) AS mails`;
    return { ...row! };
  };

  test('a share: the submission, both partners unconfirmed, sealed and hashed, each with its own W08 and token', async () => {
    const { reference, partner1, partner2 } = await shared(1);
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
      email: address('ada', 1),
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
        token_hash: Uint8Array;
        confirmed: boolean;
      }[]
    >`SELECT id::text AS id, partner_no, first_name, email_enc, email_hash,
             confirm_token_hash AS token_hash, confirmed_at IS NOT NULL AS confirmed
        FROM story_consents WHERE submission_id = ${submission!.id}::uuid ORDER BY partner_no`;
    const emails = [address('ada', 1), address('obi', 1)];
    const tokens = [partner1.token, partner2.token];
    expect(
      await Promise.all(
        partners.map(async (p, i) => ({
          partner: p.partner_no,
          name: p.first_name,
          email: text(await cipher.decrypt(EMAIL_COLUMN, p.id, p.email_enc)),
          hashed: Buffer.from(p.email_hash).equals(Buffer.from(addressHash(emails[i]!))),
          token: Buffer.from(p.token_hash).equals(Buffer.from(tokenHash(tokens[i]!))),
          confirmed: p.confirmed,
        })),
      ),
    ).toEqual([
      { partner: 1, name: 'Ada', email: emails[0]!, hashed: true, token: true, confirmed: false },
      { partner: 2, name: 'Obi', email: emails[1]!, hashed: true, token: true, confirmed: false },
    ]);
    // W08 to each partner, opened as delivery opens it (column and recipient_ref_id).
    expect([partner1, partner2].map(({ ref, partner, to }) => ({ ref, partner, to }))).toEqual([
      { ref: partners[0]!.id, partner: 1, to: emails[0]! },
      { ref: partners[1]!.id, partner: 2, to: emails[1]! },
    ]);
    expect(partner1.token).not.toBe(partner2.token);
    for (const token of tokens) expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  test('P-1179: clean story photos are attached to the share and listed; W08 says how many', async () => {
    const photos = [await upload(), await upload()];
    const withPhotos = {
      ...input(30),
      consents: { text: true as const, photos: true, firstNames: true, social: false },
      photoIds: photos,
    };
    const { reference } = await store().share(withPhotos, logger);
    references.push(reference);
    const [submission] = await owner<{ id: string; ids: string[] }[]>`
      SELECT id::text AS id, attachment_ids::text[] AS ids FROM contact_submissions
       WHERE reference = ${reference}`;
    expect([...submission!.ids].sort()).toEqual([...photos].sort());
    expect(await attachedTo(photos)).toEqual(
      [...photos].sort().map((id) => ({ id, type: 'contact_submissions', to: submission!.id })),
    );
    // Both partners are told, with the count: a confirmation covers what W08 states.
    const line = ' It includes 2 photos, and confirming agrees to them being used too.';
    expect(await photosParam(reference)).toEqual([line, line]);
    // One photo: the singular form. None: an empty line, so W08 reads as before.
    const one = await store().share(
      { ...withPhotos, ...input(31), consents: withPhotos.consents, photoIds: [await upload()] },
      logger,
    );
    references.push(one.reference);
    expect(await photosParam(one.reference)).toEqual([
      ' It includes 1 photo, and confirming agrees to it being used too.',
      ' It includes 1 photo, and confirming agrees to it being used too.',
    ]);
    const none = await shared(32);
    expect(await photosParam(none.reference)).toEqual(['', '']);
  });

  test('P-1179: a pending photo is 409; an infected, wrong-type, unknown, other-purpose or used one 422; nothing written', async () => {
    const used = await upload();
    const first = await store().share(
      {
        ...input(33),
        consents: { text: true as const, photos: true, firstNames: true, social: false },
        photoIds: [used],
      },
      logger,
    );
    references.push(first.reference);
    const cases: [string, string][] = [
      [await upload('pending'), 'media_not_ready:'],
      [await upload('infected'), 'validation:'],
      [await upload('rejected_type'), 'validation:'],
      [await upload('clean', 'contact_attachment'), 'validation:'],
      [crypto.randomUUID(), 'validation:'],
      [used, 'validation:'],
    ];
    for (const [n, [id, expected]] of cases.entries()) {
      const share = {
        ...input(40 + n),
        consents: { text: true as const, photos: true, firstNames: true, social: false },
        photoIds: [await upload(), id],
      };
      expect({ n, outcome: await refusal(store().share(share, logger)) }).toEqual({
        n,
        outcome: expected,
      });
      expect(await stored(address('ada', 40 + n))).toEqual({
        submissions: 0,
        consents: 0,
        mails: 0,
      });
      // The clean one listed with it was not attached either.
      expect((await attachedTo([share.photoIds[0]!]))[0]!.type).toBeNull();
    }
  });

  test('P-1179: a suppressed share attaches nothing; its photos stay orphans for web_uploads.purge', async () => {
    await shared(50);
    const photo = await upload();
    const repeat = {
      ...input(51, 50),
      consents: { text: true as const, photos: true, firstNames: true, social: false },
      photoIds: [photo],
    };
    const answer = await store().share(repeat, logger);
    expect(answer.reference).toMatch(/^W-\d+$/);
    expect(await attachedTo([photo])).toEqual([{ id: photo, type: null, to: null }]);
  });

  test('H2: a share naming an address with a pending link writes and sends nothing and answers a decoy; another address is mailed', async () => {
    await shared(2);
    const before = warnings.length;
    // Partner 2's address again, with a new partner 1; then partner 1's address again.
    for (const repeat of [input(20, 2), { ...input(2, 21) }]) {
      const answer = await store().share(repeat, logger);
      expect(Object.keys(answer)).toEqual(['reference']);
      expect(answer.reference).toMatch(/^W-\d+$/);
      expect(references).not.toContain(answer.reference);
      // P-0929: from the real sequence, so no submission holds it, now or later.
      const [held] = await owner<{ n: number }[]>`
        SELECT count(*)::int AS n FROM contact_submissions WHERE reference = ${answer.reference}`;
      expect(held!.n).toBe(0);
    }
    expect(await stored(address('ada', 20))).toEqual({ submissions: 0, consents: 0, mails: 0 });
    expect(await stored(address('obi', 21))).toEqual({ submissions: 0, consents: 0, mails: 0 });
    // The first share's rows and mails, once each.
    expect(await stored(address('obi', 2))).toEqual({ submissions: 0, consents: 1, mails: 1 });
    expect(await stored(address('ada', 2))).toEqual({ submissions: 1, consents: 1, mails: 1 });
    expect(warnings.slice(before)).toEqual([
      ['story share suppressed: an address has a pending link', { reason: 'story_invite_pending' }],
      ['story share suppressed: an address has a pending link', { reason: 'story_invite_pending' }],
    ]);
    expect(JSON.stringify(warnings)).not.toContain('example.test');
    // Two other addresses are mailed as ever.
    const other = await shared(22);
    expect([other.partner1.to, other.partner2.to]).toEqual([
      address('ada', 22),
      address('obi', 22),
    ]);
  });

  test('H2: once the pending link is confirmed, declined or expired, the address may be named again', async () => {
    const first = await shared(3);
    expect(await store().partnerToken(first.partner2.token, 'withdraw')).toBe('withdrawn');
    expect(await store().partnerToken(first.partner1.token, 'confirm')).toBe('confirmed');
    const again = await shared(3);
    expect(again.partner2.to).toBe(address('obi', 3));
    await owner`UPDATE story_consents SET created_at = now() - interval '8 days'
                 WHERE id IN (${again.partner1.ref}::uuid, ${again.partner2.ref}::uuid)`;
    const third = await shared(3);
    expect(third.partner1.to).toBe(address('ada', 3));
  });

  test('confirm, then withdraw (DN-18): each once; the link then answers 404', async () => {
    const { partner2 } = await shared(4);
    expect(await store().partnerToken(partner2.token, 'confirm')).toBe('confirmed');
    expect(await refusal(store().partnerToken(partner2.token, 'confirm'))).toBe(
      'not_found:token_invalid',
    );
    expect(await store().partnerToken(partner2.token, 'withdraw')).toBe('withdrawn');
    expect(await consent(partner2.ref)).toEqual({ confirmed: true, withdrawn: true, token: false });
    expect(await refusal(store().partnerToken(partner2.token, 'withdraw'))).toBe(
      'not_found:token_invalid',
    );
  });

  test('withdraw first: a decline, with no confirmation recorded; the other partner is unaffected', async () => {
    const { partner1, partner2 } = await shared(5);
    expect(await store().partnerToken(partner1.token, 'withdraw')).toBe('withdrawn');
    expect(await consent(partner1.ref)).toEqual({
      confirmed: false,
      withdrawn: true,
      token: false,
    });
    expect(await refusal(store().partnerToken(partner1.token, 'confirm'))).toBe(
      'not_found:token_invalid',
    );
    expect(await consent(partner2.ref)).toEqual({
      confirmed: false,
      withdrawn: false,
      token: true,
    });
  });

  test('an unconfirmed link past stories.confirm_token_days is 410 and changes nothing; an unknown one 404', async () => {
    const { partner2 } = await shared(6);
    await owner`UPDATE story_consents SET created_at = now() - interval '8 days'
                 WHERE id = ${partner2.ref}::uuid`;
    expect(await refusal(store().partnerToken(partner2.token, 'confirm'))).toBe(
      'expired:token_expired',
    );
    expect(await consent(partner2.ref)).toEqual({
      confirmed: false,
      withdrawn: false,
      token: true,
    });
    expect(
      await refusal(store().partnerToken(randomBytes(32).toString('base64url'), 'confirm')),
    ).toBe('not_found:token_invalid');
  });

  test('one address for both partners is refused whole (422), nothing written; no field key is 503', async () => {
    const same = { ...input(7), partner2Email: `ADA.${run}.7@example.test` };
    expect(await refusal(store().share(same, logger))).toBe('validation:');
    expect(await stored(address('ada', 7))).toEqual({ submissions: 0, consents: 0, mails: 0 });
    expect(await refusal(postgresStoryStore(member, null).share(input(8), logger))).toBe(
      'dependency_unavailable:',
    );
  });
});
