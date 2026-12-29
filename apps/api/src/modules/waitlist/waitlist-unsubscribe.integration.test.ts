import { createDatabase, type Database } from '@1minitman/db';
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import postgres from 'postgres';
import { createFieldCipher, localMasterKeySource, type FieldCipher } from '../../platform/crypto';
import { errorHandler } from '../../platform/http/problem';
import { requestContext } from '../../platform/http/middleware';
import { createRouter, type Router } from '../../platform/http/router';
import { createMemoryIdempotencyStore } from '../../platform/idempotency';
import { createLogger } from '../../platform/logger';
import {
  createMemoryRateLimiter,
  createPolicyStore,
  staticPolicySource,
} from '../../platform/rate-limit';
import { addressHash } from '../newsletter';
import { createFormTokens, mountFormTokenRoute, type PublicFormDeps } from '../public-forms';
import { mountWaitlistRoutes, postgresWaitlistStore, TOKEN_COLUMN, type WaitlistStore } from '.';

// The waitlist unsubscribe on PostgreSQL (P-1178; TRX-952; GAP-MOD15-24; coordinator, 28 Dec 2026),
// through the public routes as the public API's login, with migration 0342's functions: a live
// link takes the address off the list; used, unknown and expired links get the very same answer
// and change nothing; the request log never holds the token; a rejoin is a fresh double opt-in
// (coordinator, 28 Dec 2026): W01 again, the mark kept until it is confirmed, the public answer
// byte-identical whatever the address's state. Links
// are issued as the worker issues them (only the hash stored). Each address is synthetic and
// removed after.

const apiUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const SITE = 'https://www.example.test';

describe.skipIf(!apiUrl || !ownerUrl)('the waitlist unsubscribe on PostgreSQL', () => {
  let database: Database;
  let owner: postgres.Sql;
  let store: WaitlistStore;
  const cipher: FieldCipher = createFieldCipher(
    localMasterKeySource(new Uint8Array(randomBytes(32))),
  );
  const run = crypto.randomUUID().slice(0, 8);
  const address = (n: number) => `leave.${run}.${n}@example.test`;
  const hashOf = (n: number) => Buffer.from(addressHash(address(n)));
  const used: number[] = [];

  beforeAll(async () => {
    database = createDatabase({ url: apiUrl!, surface: 'member', appEnv: 'local', max: 2 });
    owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
    store = postgresWaitlistStore({ database, cipher, appEnv: 'local' });
  });
  afterAll(async () => {
    for (const n of used) {
      await owner`DELETE FROM notifications WHERE recipient_hash = ${hashOf(n)}`;
      await owner`DELETE FROM waitlist_entries WHERE identifier_hash = ${hashOf(n)}`;
    }
    await owner.end();
    await database.close();
  });

  const app = async (logLevel: 'error' | 'info' = 'error') => {
    const policies = createPolicyStore(staticPolicySource([]));
    await policies.reload();
    const forms: PublicFormDeps = {
      siteConfig: {
        read: () => Promise.reject(new Error('not read here')),
        formGate: () => Promise.resolve({ open: true }),
      },
      rateLimits: { policies, limiter: createMemoryRateLimiter() },
      idempotency: createMemoryIdempotencyStore(),
      allowedOrigins: [SITE],
      tokens: createFormTokens(Buffer.alloc(32, 3).toString('base64')),
      timings: () => Promise.resolve({ minSubmitSeconds: 0, tokenTtlSeconds: 3600 }),
    };
    const root = createRouter();
    root.use('*', requestContext(createLogger(logLevel)));
    root.onError(errorHandler);
    const site = createRouter().basePath('/public/v1') as Router;
    mountFormTokenRoute(site, forms);
    mountWaitlistRoutes(site, { forms, store, siteUrl: SITE });
    root.route('/', site);
    return root;
  };

  /** A confirmed entry joined as the site does, then confirmed by its W01 token. */
  const joined = async (n: number) => {
    used.push(n);
    expect(
      await store.join({
        email: address(n),
        cityText: `Leave Town ${run}`,
        country: 'NG',
        locale: 'en',
        consentTextVersion: 'v1',
        marketingOptIn: false,
      }),
    ).toBe('submitted');
    await owner`UPDATE waitlist_entries SET status = 'confirmed', confirmed_at = now(),
                       confirm_token_hash = NULL
                 WHERE identifier_hash = ${hashOf(n)}`;
    const [row] = await owner<{ id: string }[]>`
      SELECT id::text AS id FROM waitlist_entries WHERE identifier_hash = ${hashOf(n)}`;
    return row!.id;
  };
  /** A link as the worker issues it: 32 random bytes, base64url; only the hash is stored. */
  const issue = async (entryId: string) => {
    const token = randomBytes(32).toString('base64url');
    await owner`SELECT issue_waitlist_unsubscribe_token(${entryId}::uuid,
                  ${createHash('sha256').update(token).digest()}::sha256_hash)`;
    return token;
  };
  const leftAt = async (n: number) => {
    const [row] = await owner<{ at: Date | null }[]>`
      SELECT unsubscribed_at AS at FROM waitlist_entries WHERE identifier_hash = ${hashOf(n)}`;
    return row!.at;
  };
  /** Everything a caller can see of an answer. */
  const seen = async (res: Response) => ({
    status: res.status,
    body: await res.text(),
    cache: res.headers.get('cache-control'),
    type: res.headers.get('content-type'),
  });
  const oneClick = (root: Awaited<ReturnType<typeof app>>, token: string) =>
    root.request(`/public/v1/waitlist/unsubscribe?token=${token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'List-Unsubscribe=One-Click',
    });

  test('one-click on a live link takes the address off the list; used, unknown and expired links answer the very same and change nothing', async () => {
    const root = await app();
    const entry = await joined(1);
    const other = await joined(2);
    const live = await issue(entry);
    const expired = await issue(other);
    await owner`UPDATE waitlist_unsubscribe_tokens
                   SET created_at = now() - interval '61 days', expires_at = now() - interval '1 day'
                 WHERE token_hash = ${createHash('sha256').update(expired).digest()}`;
    const unknown = randomBytes(32).toString('base64url');

    const first = await seen(await oneClick(root, live));
    const when = await leftAt(1);
    expect(when).not.toBeNull();
    const answers = [
      first,
      await seen(await oneClick(root, live)),
      await seen(await oneClick(root, unknown)),
      await seen(await oneClick(root, expired)),
    ];
    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
    expect(first).toMatchObject({ status: 200, body: '{"status":"received"}', cache: 'no-store' });
    // Used again: the first time stands. Expired: the other entry is still on the list.
    expect(await leftAt(1)).toEqual(when);
    expect(await leftAt(2)).toBeNull();
  });

  test('the website page posts JSON to the same effect; the GET changes nothing', async () => {
    const root = await app();
    const entry = await joined(3);
    const token = await issue(entry);
    const link = await root.request(`/public/v1/waitlist/unsubscribe?token=${token}`);
    expect({ status: link.status, location: link.headers.get('location') }).toEqual({
      status: 303,
      location: `${SITE}/waitlist/unsubscribe?token=${token}`,
    });
    expect(await leftAt(3)).toBeNull();
    const res = await root.request('/public/v1/waitlist/unsubscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    expect(res.status).toBe(200);
    expect(await leftAt(3)).not.toBeNull();
  });

  test('the request log keeps the route, never the token (MOD-11 rule 23)', async () => {
    const root = await app('info');
    const token = randomBytes(32).toString('base64url');
    const lines: string[] = [];
    const spy = spyOn(console, 'log').mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    try {
      await oneClick(root, token);
      await root.request(`/public/v1/waitlist/unsubscribe?token=${token}`);
    } finally {
      spy.mockRestore();
    }
    const logged = lines.join('\n');
    expect(logged).toContain('/public/v1/waitlist/unsubscribe');
    expect(logged).not.toContain(token);
  });

  /** The site's join, the whole form pipeline: what a visitor sees of the answer. */
  const siteJoin = async (root: Awaited<ReturnType<typeof app>>, n: number, version = 'v2') => {
    used.push(n);
    const formToken = (
      (await (await root.request('/public/v1/forms/waitlist/token')).json()) as { token: string }
    ).token;
    return seen(
      await root.request('/public/v1/waitlist', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: SITE,
          'Idempotency-Key': crypto.randomUUID(),
        },
        body: JSON.stringify({
          form_token: formToken,
          email: address(n),
          city_text: `Leave Town ${run}`,
          country: 'NG',
          locale: 'en',
          age_confirmed: true,
          consent_text_version: version,
          marketing_opt_in: true,
        }),
      }),
    );
  };
  /** The W01 rows queued for an address, and the token the newest carries, opened. */
  const w01 = async (n: number) => {
    const rows = await owner<{ ref: string; params: { token_enc?: string } }[]>`
      SELECT recipient_ref_id::text AS ref, params FROM notifications
       WHERE template_code = 'W01' AND recipient_hash = ${hashOf(n)}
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
    return { count: rows.length, refs: rows.map((row) => row.ref), token };
  };
  const state = async (n: number) => {
    const [row] = await owner<{ left: boolean; version: string; opt: boolean }[]>`
      SELECT unsubscribed_at IS NOT NULL AS "left", consent_text_version AS version,
             marketing_opt_in AS opt
        FROM waitlist_entries WHERE identifier_hash = ${hashOf(n)}`;
    return row;
  };

  test('a rejoin after leaving is a fresh double opt-in: W01 again, the mark kept until it is confirmed', async () => {
    const root = await app();
    const entry = await joined(4);
    await oneClick(root, await issue(entry));
    expect((await w01(4)).count).toBe(1);

    const answers = [await siteJoin(root, 4, 'v2')];
    const mail = await w01(4);
    // A second W01, for the same entry, with a new token; nothing applied yet.
    expect({ count: mail.count, refs: mail.refs }).toEqual({ count: 2, refs: [entry, entry] });
    expect(await state(4)).toEqual({ left: true, version: 'v1', opt: false });

    // Rejoining again inside W01's per-address window: the same answer, no further W01.
    answers.push(await siteJoin(root, 4, 'v3'));
    expect((await w01(4)).count).toBe(2);
    // The same answer as a first join, and as a listed address joining again.
    answers.push(await siteJoin(root, 5));
    answers.push(await siteJoin(root, 5));
    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
    expect(answers[0]).toMatchObject({ status: 202, body: '{"status":"submitted"}' });

    // Confirming the rejoin's link puts the address back with the rejoin's consent.
    await store.confirm(mail.token!);
    expect(await state(4)).toEqual({ left: false, version: 'v2', opt: true });
  });
});
