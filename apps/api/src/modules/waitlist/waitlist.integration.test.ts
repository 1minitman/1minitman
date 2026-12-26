import { createDatabase, type Database } from '@1minitman/db';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import postgres from 'postgres';
import { createFieldCipher, localMasterKeySource, type FieldCipher } from '../../platform/crypto';
import { ProblemError } from '../../platform/errors';
import { addressHash } from '../newsletter';
import {
  IDENTIFIER_COLUMN,
  postgresWaitlistStore,
  TOKEN_COLUMN,
  type WaitlistJoin,
  type WaitlistStore,
} from '.';

// The website waitlist on PostgreSQL (MOD-15-API-08, P-0620; TRX-427; rule 18; plan §9 "waitlist
// double opt-in"): a join as the public API's login (through migration 0200's function), the W01
// row with its sealed token, the same address again, a live city, the confirmation, and the
// consent placeholder in production. Each address is synthetic and removed after.

const apiUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;

describe.skipIf(!apiUrl || !ownerUrl)('the waitlist on PostgreSQL', () => {
  let database: Database;
  let owner: postgres.Sql;
  let lagos = 0;
  const cipher: FieldCipher = createFieldCipher(
    localMasterKeySource(new Uint8Array(randomBytes(32))),
  );
  const run = crypto.randomUUID().slice(0, 8);
  const address = (n: number) => `Wait.${run}.${n}@Example.test`;
  const hashes: Buffer[] = [];

  beforeAll(async () => {
    database = createDatabase({ url: apiUrl!, surface: 'member', appEnv: 'local', max: 2 });
    owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
    const [city] = await owner<{ id: number }[]>`
      SELECT id FROM cities WHERE country = 'NG' AND market_status = 'live' ORDER BY id LIMIT 1`;
    lagos = city!.id;
  });
  afterAll(async () => {
    for (const hash of hashes) {
      await owner`DELETE FROM notifications WHERE recipient_hash = ${hash}`;
      await owner`DELETE FROM waitlist_entries WHERE identifier_hash = ${hash}`;
    }
    await owner.end();
    await database.close();
  });

  const store = (over: Partial<Parameters<typeof postgresWaitlistStore>[0]> = {}): WaitlistStore =>
    postgresWaitlistStore({ database, cipher, appEnv: 'local', ...over });
  const join = (n: number, over: Partial<WaitlistJoin> = {}, s: WaitlistStore = store()) => {
    hashes.push(Buffer.from(addressHash(address(n))));
    return s.join({
      email: `  ${address(n)} `,
      cityText: `Fx Town ${run}`,
      country: 'NG',
      locale: 'en',
      consentTextVersion: 'v1',
      marketingOptIn: false,
      sourcePage: '/waitlist',
      ...over,
    });
  };
  const entries = (n: number) =>
    owner<{ id: string; status: string; enc: Buffer; token: Buffer | null }[]>`
      SELECT id::text AS id, status, identifier_enc AS enc, confirm_token_hash AS token
        FROM waitlist_entries WHERE identifier_hash = ${Buffer.from(addressHash(address(n)))}`;
  /** The W01 rows queued for an address, and the token the latest carries, opened. */
  const mails = async (n: number) => {
    const rows = await owner<{ ref: string; params: { token_enc?: string }; kind: string }[]>`
      SELECT recipient_ref_id::text AS ref, params, recipient_kind AS kind FROM notifications
       WHERE template_code = 'W01' AND recipient_hash = ${Buffer.from(addressHash(address(n)))}
       ORDER BY created_at, id`;
    const last = rows.at(-1);
    const token = last?.params.token_enc
      ? new TextDecoder().decode(
          await cipher.decrypt(
            TOKEN_COLUMN,
            last.ref,
            Buffer.from(last.params.token_enc, 'base64'),
          ),
        )
      : undefined;
    return { count: rows.length, token, kind: last?.kind };
  };

  test('a join: pending, the address sealed (no raw value), one W01 with the token it must confirm with', async () => {
    expect(await join(1)).toBe('submitted');
    const [row] = await entries(1);
    expect(row!.status).toBe('pending');
    expect(
      new TextDecoder().decode(await cipher.decrypt(IDENTIFIER_COLUMN, row!.id, row!.enc)),
    ).toBe(address(1).toLowerCase());
    const mail = await mails(1);
    expect({ count: mail.count, kind: mail.kind }).toEqual({ count: 1, kind: 'waitlist' });
    expect(createHash('sha256').update(mail.token!, 'utf8').digest().equals(row!.token!)).toBe(
      true,
    );
  });

  test('the same address and city again answers the same, stores nothing more and sends nothing', async () => {
    await join(2);
    expect(await join(2)).toBe('submitted');
    expect(await entries(2)).toHaveLength(1);
    expect((await mails(2)).count).toBe(1);
  });

  test('P-1051: the same address with another city answers the same, stores nothing more and sends nothing', async () => {
    await join(12);
    expect(await join(12, { cityText: `Other Town ${run}` })).toBe('submitted');
    expect(await entries(12)).toHaveLength(1);
    expect((await mails(12)).count).toBe(1);
  });

  test('a live city answers city_live and stores nothing (rule 18)', async () => {
    expect(await join(3, { cityText: undefined, cityId: lagos })).toBe('city_live');
    expect(await entries(3)).toHaveLength(0);
    expect((await mails(3)).count).toBe(0);
  });

  test('confirm: the e-mail token confirms once; again is a quiet no-op', async () => {
    await join(4);
    const { token } = await mails(4);
    await store().confirm(token!);
    await store().confirm(token!);
    await store().confirm('z'.repeat(43));
    const [row] = await entries(4);
    expect({ status: row!.status, token: row!.token }).toEqual({
      status: 'confirmed',
      token: null,
    });
  });

  test('a refused input (a city of another country) is 422 validation', async () => {
    const error = await join(5, { cityText: undefined, cityId: lagos, country: 'GH' }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ProblemError);
    expect((error as ProblemError).code).toBe('validation');
  });

  test('production with the placeholder consent text, or without a field key: 503, nothing stored', async () => {
    for (const s of [store({ appEnv: 'production' }), store({ cipher: null })]) {
      const error = await join(6, {}, s).catch((e: unknown) => e);
      expect((error as ProblemError).code).toBe('dependency_unavailable');
    }
    expect(await entries(6)).toHaveLength(0);
  });

  test('the consent text accepted is stored: the SHA-256 of the text read, and the version shown', async () => {
    await join(7, { consentTextVersion: 'v2026-12' });
    const [consent] = await owner<{ value: string }[]>`
      SELECT value FROM i18n_strings WHERE key = 'waitlist.consent' AND locale = 'en'`;
    const [row] = await owner<{ hash: Buffer; version: string }[]>`
      SELECT consent_text_hash AS hash, consent_text_version AS version FROM waitlist_entries
       WHERE identifier_hash = ${Buffer.from(addressHash(address(7)))}`;
    expect(row!.version).toBe('v2026-12');
    expect(row!.hash.equals(createHash('sha256').update(consent!.value, 'utf8').digest())).toBe(
      true,
    );
  });

  test('an unknown country is 422 validation (the function refuses it before the key would)', async () => {
    const error = await join(8, { country: 'ZZ' }).catch((e: unknown) => e);
    expect((error as ProblemError).code).toBe('validation');
    expect(await entries(8)).toHaveLength(0);
  });

  test('no consent text at all is 503 outside production too, and nothing is stored', async () => {
    // Hidden for this test only, under another key, and put back however the test ends.
    const hidden = `waitlist.consent_hidden_${run}`;
    await owner`UPDATE i18n_strings SET key = ${hidden} WHERE key = 'waitlist.consent'`;
    try {
      const error = await join(9).catch((e: unknown) => e);
      expect((error as ProblemError).code).toBe('dependency_unavailable');
    } finally {
      await owner`UPDATE i18n_strings SET key = 'waitlist.consent' WHERE key = ${hidden}`;
    }
    expect(await entries(9)).toHaveLength(0);
  });
});
