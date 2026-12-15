import { createDatabase, type Database } from '@1minitman/db';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import postgres from 'postgres';
import { createFieldCipher, localMasterKeySource, type FieldCipher } from '../../platform/crypto';
import {
  addressHash,
  CONSENT_KEY,
  postgresNewsletterStore,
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

  test('sign-up → confirm → preferences → unsubscribe, with nothing stored in clear', async () => {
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
    // Choosing topics again with the kept manage token subscribes again.
    expect(await store().preferences(manage, { topics: ['circle'] })).toMatchObject({
      status: 'confirmed',
    });
    expect(await codeOf(store().preferences('x'.repeat(43), {}))).toBe('not_found');
    expect(await codeOf(store().unsubscribe('x'.repeat(43)))).toBe('not_found');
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
});
