import { createDatabase, type Database } from '@1minitman/db';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import postgres from 'postgres';
import { createFieldCipher, localMasterKeySource, type FieldCipher } from '../../platform/crypto';
import {
  addressHash,
  CONSENT_KEY,
  postgresNewsletterStore,
  textHash,
  TOKEN_COLUMN,
  type NewsletterStore,
} from '.';

// The website newsletter on PostgreSQL (MOD-11-API-07, P-0559; TRX-344; rules 21 and 22; plan §9:
// sign-up → confirm → preferences → unsubscribe, an expired or reused token, the same address
// twice in 24 h). Each address is synthetic and removed after.

const memberUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;

describe.skipIf(!memberUrl || !ownerUrl)('the newsletter on PostgreSQL', () => {
  let database: Database;
  let owner: postgres.Sql;
  const cipher: FieldCipher = createFieldCipher(
    localMasterKeySource(new Uint8Array(randomBytes(32))),
  );
  const run = crypto.randomUUID().slice(0, 8);
  const address = (n: number) => `News.${run}.${n}@Example.test`;
  const hashes: Buffer[] = [];

  beforeAll(() => {
    database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local', max: 2 });
    owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
  });

  afterAll(async () => {
    await owner`DELETE FROM i18n_strings WHERE key = ${CONSENT_KEY} AND locale = 'fr'
                 AND value LIKE ${`%${run}%`}`;
    for (const hash of hashes) {
      await owner`DELETE FROM notifications WHERE recipient_hash = ${hash}`;
      await owner`DELETE FROM newsletter_subscribers WHERE email_hash = ${hash}`;
    }
    await owner.end();
    await database.close();
  });

  const store = (
    over: Partial<Parameters<typeof postgresNewsletterStore>[0]> = {},
  ): NewsletterStore =>
    postgresNewsletterStore({
      database,
      cipher,
      appEnv: 'local',
      settings: () => Promise.resolve({ resendHours: 24, confirmDays: 7 }),
      ...over,
    });

  const signup = (n: number, s: NewsletterStore = store()) => {
    hashes.push(Buffer.from(addressHash(address(n))));
    return s.signup({
      email: `  ${address(n)} `,
      topics: ['product_news', 'safety_tips'],
      locale: 'en',
      consentTextVersion: 'v1',
      sourcePage: '/newsletter',
    });
  };

  const row = async (n: number) =>
    (
      await owner<
        {
          id: string;
          status: string;
          topics: string[];
          enc: boolean;
          confirm: boolean;
          manage: boolean;
          consent: boolean;
          version: string;
          age: boolean;
        }[]
      >`
        SELECT id::text AS id, status::text AS status, topics, email_enc IS NOT NULL AS enc,
               confirm_token_hash IS NOT NULL AS confirm, manage_token_hash IS NOT NULL AS manage,
               consent_text_hash IS NOT NULL AS consent, consent_text_version AS version,
               age_confirmed_at IS NOT NULL AS age
          FROM newsletter_subscribers WHERE email_hash = ${Buffer.from(addressHash(address(n)))}`
    )[0];

  const consentOf = async (n: number) =>
    (
      await owner<{ version: string; at: string; hash: string }[]>`
        SELECT consent_text_version AS version, consented_at::text AS at,
               encode(consent_text_hash, 'hex') AS hash
          FROM newsletter_subscribers WHERE email_hash = ${Buffer.from(addressHash(address(n)))}`
    )[0]!;

  /** The W03 rows queued for an address, and the token the latest one carries, opened. */
  const mails = async (n: number) => {
    const rows = await owner<{ ref: string; params: { token_enc?: string }; kind: string }[]>`
      SELECT recipient_ref_id::text AS ref, params, recipient_kind AS kind FROM notifications
       WHERE template_code = 'W03' AND recipient_hash = ${Buffer.from(addressHash(address(n)))}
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

  const codeOf = (promise: Promise<unknown>) =>
    promise.then(
      () => 'ok',
      (error: unknown) => (error as { code?: string }).code ?? 'error',
    );

  test('rule 21: sign-up → confirm → preferences → unsubscribe, with nothing stored in clear', async () => {
    await signup(1);
    expect(await row(1)).toMatchObject({
      status: 'pending',
      topics: ['product_news', 'safety_tips'],
      enc: true,
      confirm: true,
      manage: false,
      consent: true,
      version: 'v1',
      age: true,
    });
    const first = await mails(1);
    expect(first).toMatchObject({ count: 1, kind: 'newsletter' });
    const confirmed = await store().confirm(first.token!);
    expect(confirmed).toMatchObject({
      status: 'confirmed',
      topics: ['product_news', 'safety_tips'],
    });
    expect(confirmed.manage_token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await row(1)).toMatchObject({ status: 'confirmed', confirm: false, manage: true });
    // The confirmation token was used once: again is 404.
    expect(await codeOf(store().confirm(first.token!))).toBe('not_found');
    const manage = confirmed.manage_token;
    expect(await store().preferences(manage, {})).toMatchObject({ status: 'confirmed' });
    expect(await store().preferences(manage, { topics: ['circle'], locale: 'fr' })).toEqual({
      status: 'confirmed',
      topics: ['circle'],
      locale: 'fr',
    });
    expect(await store().unsubscribe(manage)).toMatchObject({ status: 'unsubscribed' });
    expect(await store().unsubscribe(manage)).toMatchObject({ status: 'unsubscribed' });
    expect(await row(1)).toMatchObject({ status: 'unsubscribed', manage: true });
    // Choosing topics again with the kept manage token subscribes again, with a fresh consent:
    // without the version it is refused; with it the consent fields are written anew.
    expect(await codeOf(store().preferences(manage, { topics: ['circle'] }))).toBe('validation');
    expect((await row(1))?.status).toBe('unsubscribed');
    const before = await consentOf(1);
    await Bun.sleep(5);
    expect(
      await store().preferences(manage, { topics: ['circle'], consentTextVersion: 'v2' }),
    ).toMatchObject({ status: 'confirmed' });
    const after = await consentOf(1);
    expect(after.version).toBe('v2');
    expect(after.at > before.at).toBe(true);
    expect(after.hash).toBe(before.hash);
    // Changing topics while subscribed needs no version and leaves the consent alone.
    await store().preferences(manage, { topics: ['product_news'] });
    expect(await consentOf(1)).toEqual(after);
    expect(await codeOf(store().preferences('x'.repeat(43), {}))).toBe('not_found');
    expect(await codeOf(store().unsubscribe('x'.repeat(43)))).toBe('not_found');
  });

  test('P-1396: confirm reads its settings before the transaction opens, never inside it', async () => {
    await signup(40);
    const { token } = await mails(40);
    const [login] = await database.sql<{ name: string }[]>`SELECT current_user AS name`;
    let openDuring = -1;
    const spied = store({
      settings: async () => {
        const [row] = await owner<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE datname = current_database() AND usename = ${login!.name}
             AND xact_start IS NOT NULL`;
        openDuring = row!.n;
        return { resendHours: 24, confirmDays: 7 };
      },
    });
    expect(await spied.confirm(token!)).toMatchObject({ status: 'confirmed' });
    expect(openDuring).toBe(0);
  });

  test('the same address twice: one e-mail in 24 h, another after; confirmed and suppressed get none', async () => {
    await signup(2);
    await signup(2);
    expect((await mails(2)).count).toBe(1);
    await owner`UPDATE newsletter_subscribers SET last_confirm_sent_at = now() - interval '25 hours'
                 WHERE email_hash = ${Buffer.from(addressHash(address(2)))}`;
    const old = (await mails(2)).token!;
    await signup(2);
    const again = await mails(2);
    expect(again.count).toBe(2);
    expect(again.token).not.toBe(old);
    // The first e-mail's token was replaced.
    expect(await codeOf(store().confirm(old))).toBe('not_found');
    await store().confirm(again.token!);
    await signup(2);
    expect((await mails(2)).count).toBe(2);
    await owner`UPDATE newsletter_subscribers SET status = 'bounced'
                 WHERE email_hash = ${Buffer.from(addressHash(address(2)))}`;
    await signup(2);
    expect((await mails(2)).count).toBe(2);
    expect((await row(2))?.status).toBe('bounced');
  });

  test('an unsubscribed address signing up again goes back to pending with a new e-mail', async () => {
    await signup(3);
    const { manage_token } = await store().confirm((await mails(3)).token!);
    await store().unsubscribe(manage_token);
    await signup(3);
    expect((await row(3))?.status).toBe('pending');
    expect((await mails(3)).count).toBe(2);
  });

  test('a confirmation token older than the confirmation window is expired (410)', async () => {
    await signup(4);
    const { token } = await mails(4);
    await owner`UPDATE newsletter_subscribers SET last_confirm_sent_at = now() - interval '8 days'
                 WHERE email_hash = ${Buffer.from(addressHash(address(4)))}`;
    expect(await codeOf(store().confirm(token!))).toBe('expired');
    expect((await row(4))?.status).toBe('pending');
  });

  test('every address answers 503 alike without a field key, or in production on placeholder consent', async () => {
    expect(await codeOf(signup(5, store({ cipher: null })))).toBe('dependency_unavailable');
    expect(await row(5)).toBeUndefined();
    const [consent] = await owner<{ status: string }[]>`
      SELECT status FROM i18n_strings WHERE key = ${CONSENT_KEY} AND locale = 'en'`;
    expect(consent?.status).toBe('draft');
    expect(await codeOf(signup(6, store({ appEnv: 'production' })))).toBe('dependency_unavailable');
    expect(await row(6)).toBeUndefined();
  });

  test('a first sign-up that loses the insert to a concurrent one answers alike and sends nothing', async () => {
    // Another sign-up for the address has inserted but not committed: this one finds no row, then
    // waits on the unique index; when the other commits, its insert gives way and it returns.
    const hash = Buffer.from(addressHash(address(7)));
    hashes.push(hash);
    let pending: Promise<void> | undefined;
    await owner.begin(async (tx) => {
      await tx`INSERT INTO newsletter_subscribers (email_hash, consent_text_hash, status)
               VALUES (${hash}, ${hash}, 'pending')`;
      pending = store().signup({
        email: address(7),
        topics: ['circle'],
        locale: 'en',
        consentTextVersion: 'v1',
      });
      await Bun.sleep(300);
    });
    await pending;
    expect((await row(7))?.status).toBe('pending');
    // The committed row is the other sign-up's: this one queued no W03 and set no token.
    expect((await mails(7)).count).toBe(0);
    expect((await row(7))?.confirm).toBe(false);
  });

  test('subscribing again through preferences is closed in production on placeholder consent', async () => {
    await signup(8);
    const { manage_token } = await store().confirm((await mails(8)).token!);
    await store().unsubscribe(manage_token);
    expect(
      await codeOf(
        store({ appEnv: 'production' }).preferences(manage_token, {
          topics: ['circle'],
          consentTextVersion: 'v2',
        }),
      ),
    ).toBe('dependency_unavailable');
    expect((await row(8))?.status).toBe('unsubscribed');
  });

  test('the consent text hashed is the one for the locale, else English', async () => {
    const french = `Consentement ${run}`;
    await owner`INSERT INTO i18n_strings (key, locale, value, status, is_icu)
                VALUES (${CONSENT_KEY}, 'fr', ${french}, 'draft', false)
                ON CONFLICT (key, locale) DO NOTHING`;
    const hashOf = async (n: number) =>
      (
        await owner<{ hash: string }[]>`
          SELECT encode(consent_text_hash, 'hex') AS hash FROM newsletter_subscribers
           WHERE email_hash = ${Buffer.from(addressHash(address(n)))}`
      )[0]!.hash;
    hashes.push(Buffer.from(addressHash(address(9))));
    await store().signup({
      email: address(9),
      topics: ['circle'],
      locale: 'fr',
      consentTextVersion: 'v1',
    });
    await signup(10);
    const [english] = await owner<{ value: string }[]>`
      SELECT value FROM i18n_strings WHERE key = ${CONSENT_KEY} AND locale = 'en'`;
    expect(await hashOf(9)).toBe(Buffer.from(textHash(french)).toString('hex'));
    expect(await hashOf(10)).toBe(Buffer.from(textHash(english!.value)).toString('hex'));
    // pcm has no text of its own: English is hashed.
    hashes.push(Buffer.from(addressHash(address(11))));
    await store().signup({
      email: address(11),
      topics: ['circle'],
      locale: 'pcm',
      consentTextVersion: 'v1',
    });
    expect(await hashOf(11)).toBe(await hashOf(10));
  });

  test('the re-send gate holds at 23.5 hours', async () => {
    await signup(12);
    await owner`UPDATE newsletter_subscribers SET last_confirm_sent_at = now() - interval '23 hours 30 minutes'
                 WHERE email_hash = ${Buffer.from(addressHash(address(12)))}`;
    await signup(12);
    expect((await mails(12)).count).toBe(1);
  });

  test('a bounced or complained row: confirm 404, unsubscribe and locale changes leave the status', async () => {
    for (const [n, status] of [
      [13, 'bounced'],
      [14, 'complained'],
    ] as const) {
      await signup(n);
      const { token } = await mails(n);
      const { manage_token } = await store().confirm(token!);
      await signup(n + 100);
      const pendingToken = (await mails(n + 100)).token!;
      for (const m of [n, n + 100]) {
        await owner`UPDATE newsletter_subscribers SET status = ${status}::subscriber_status_t
                     WHERE email_hash = ${Buffer.from(addressHash(address(m)))}`;
      }
      expect(await codeOf(store().confirm(pendingToken))).toBe('not_found');
      expect(await store().unsubscribe(manage_token)).toMatchObject({ status });
      expect(await store().preferences(manage_token, { locale: 'fr' })).toMatchObject({ status });
      expect((await row(n))?.status).toBe(status);
    }
  });

  test('a language change alone keeps an unsubscribed address unsubscribed', async () => {
    await signup(15);
    const { manage_token } = await store().confirm((await mails(15)).token!);
    await store().unsubscribe(manage_token);
    const [{ left }] = (await owner<{ left: string }[]>`
      SELECT unsubscribed_at::text AS left FROM newsletter_subscribers
       WHERE email_hash = ${Buffer.from(addressHash(address(15)))}`) as unknown as [
      { left: string },
    ];
    expect(await store().preferences(manage_token, { locale: 'pcm' })).toEqual({
      status: 'unsubscribed',
      topics: ['product_news', 'safety_tips'],
      locale: 'pcm',
    });
    const [{ still }] = (await owner<{ still: string }[]>`
      SELECT unsubscribed_at::text AS still FROM newsletter_subscribers
       WHERE email_hash = ${Buffer.from(addressHash(address(15)))}`) as unknown as [
      { still: string },
    ];
    expect(still).toBe(left);
  });

  test('the same address typed in another case is one row and one e-mail', async () => {
    // The expected hash is worked out here, not by the code under test: trimmed and lower-cased.
    const lower = createHash('sha256').update(address(17).trim().toLowerCase()).digest();
    const asTyped = createHash('sha256').update(address(17).toUpperCase()).digest();
    hashes.push(lower, asTyped);
    for (const email of [address(17), `  ${address(17).toUpperCase()} `]) {
      await store().signup({ email, topics: ['circle'], locale: 'en', consentTextVersion: 'v1' });
    }
    const count = async (hash: Buffer) =>
      (
        await owner<{ n: number }[]>`
          SELECT count(*)::int AS n FROM newsletter_subscribers WHERE email_hash = ${hash}`
      )[0]!.n;
    expect([await count(lower), await count(asTyped)]).toEqual([1, 0]);
    const w03 = await owner<{ n: number }[]>`
      SELECT count(*)::int AS n FROM notifications
       WHERE template_code = 'W03' AND recipient_hash = ${lower}`;
    expect(w03[0]!.n).toBe(1);
  });
});
