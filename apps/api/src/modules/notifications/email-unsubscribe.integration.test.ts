import { createDatabase } from '@1minitman/db';
import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { randomBytes, randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { errorHandler } from '../../platform/http/problem';
import { requestContext } from '../../platform/http/middleware';
import { createRouter, type Router } from '../../platform/http/router';
import { createLogger } from '../../platform/logger';
import {
  createMemoryRateLimiter,
  createPolicyStore,
  staticPolicySource,
  type RateLimits,
} from '../../platform/rate-limit';
import { createEmailUnsubscribe, mountEmailUnsubscribeRoutes, unsubscribeTokenHash } from '.';

// The member e-mail unsubscribe (P-0560; TRX-386; GAP-MOD11-06) on the local PostgreSQL: the
// routes over HTTP, the store as app_api, links issued as app_worker through
// issue_email_unsubscribe_token (migration 0192). Every row here is synthetic and goes with its
// fixture users; the test category and template go at the end, and every check passes with other
// suites' rows present.
const urls = {
  member: process.env.DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
  owner: process.env.DATABASE_MIGRATION_URL,
};
const ready = Boolean(urls.member && urls.worker && urls.owner);
const ci = !['', 'false', '0'].includes(process.env.CI?.trim().toLowerCase() ?? '');
if (ci && !ready) {
  throw new Error(
    'Unsubscribe tests need DATABASE_URL, WORKER_DATABASE_URL and DATABASE_MIGRATION_URL in CI',
  );
}

const owner = ready ? postgres(urls.owner!, { max: 2, onnotice: () => {} }) : null;
const worker = ready ? postgres(urls.worker!, { max: 1, onnotice: () => {} }) : null;
const database = ready
  ? createDatabase({ url: urls.member!, surface: 'member', appEnv: 'local', max: 2 })
  : null;
const run = randomUUID().slice(0, 8);
const users: string[] = [];
const addresses: string[] = [];
/** An optional category with an e-mail template, made for this file. */
const OPTIONAL = `t560_${run}`;
let optionalTemplate: string | null = null;
let lockTemplate: string | null = null;

afterAll(async () => {
  if (!owner) return;
  await owner`DELETE FROM email_suppressions WHERE email = ANY(${addresses}::citext[])`;
  if (users.length > 0) {
    // `consent_records` is append-only: its trigger refuses even the cascade, so the fixture
    // consents go first with triggers off, as in member-preferences.integration.test.ts.
    await owner.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`DELETE FROM consent_records WHERE user_id = ANY(${users}::uuid[])`;
    });
    await owner`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
  }
  for (const code of [optionalTemplate, lockTemplate]) {
    if (code) await owner`DELETE FROM notification_templates WHERE code = ${code}`;
  }
  await owner`DELETE FROM notification_categories WHERE key = ${OPTIONAL}`;
  await owner.end();
  await worker?.end();
  await database?.close();
});

/** A template code no seed or other suite holds now (the column allows N00–N99 and W00–W99). */
const freeCode = async () => {
  const [row] = await owner!<{ code: string }[]>`
    SELECT 'N' || lpad(n::text, 2, '0') AS code FROM generate_series(99, 40, -1) n
     WHERE NOT EXISTS (SELECT 1 FROM notification_templates t
                        WHERE t.code = 'N' || lpad(n::text, 2, '0'))
     LIMIT 1`;
  return row!.code;
};

const setupCategory = async () => {
  await owner!`INSERT INTO notification_categories (key, label_key, default_push, default_email, sort)
    VALUES (${OPTIONAL}, 'ncat.likes', false, true, 99) ON CONFLICT DO NOTHING`;
  optionalTemplate = await freeCode();
  await owner!`INSERT INTO notification_templates
      (code, category_key, channels, trigger_desc, title_key, body_key, deep_link, email_template,
       throttle_rule, bypass_quiet_hours)
    VALUES (${optionalTemplate}, ${OPTIONAL}, '{email}', 'P-0560 test', 'n11.title', 'n11.body',
            'D1-Home', 'welcome', 'once', false)`;
};
const ready560 = ready ? setupCategory() : Promise.resolve();

const member = async () => {
  const userId = randomUUID();
  const email = `unsub-${run}-${userId.slice(0, 8)}@example.test`;
  users.push(userId);
  addresses.push(email);
  await owner!`INSERT INTO users (id, email, first_name) VALUES (${userId}, ${email}, 'Test')`;
  return { userId, email };
};

/** A link as the worker will issue it: 32 random bytes, base64url; only the hash is stored. */
const issue = async (userId: string, category: string) => {
  const token = randomBytes(32).toString('base64url');
  await worker!`SELECT issue_email_unsubscribe_token(${userId}::uuid, ${category},
                                                     ${unsubscribeTokenHash(token)}::sha256_hash)`;
  return token;
};

/** The two policies of 0193 (P-0610) at their seeded values unless a test narrows one. */
const rateLimits = async (limits: { ip?: number; token?: number } = {}): Promise<RateLimits> => {
  const policy = (
    key: string,
    scope: 'ip' | 'account',
    maxRequests: number,
    windowSeconds: number,
  ) => ({
    key,
    scope,
    maxRequests,
    windowSeconds,
    lockoutSeconds: null,
    algorithm: 'sliding_window' as const,
    isActive: true,
  });
  const policies = createPolicyStore(
    staticPolicySource([
      policy('public.unsubscribe.ip', 'ip', limits.ip ?? 600, 3600),
      policy('public.unsubscribe.token', 'account', limits.token ?? 10, 60),
    ]),
  );
  await policies.reload();
  return { policies, limiter: createMemoryRateLimiter() };
};

const SITE = 'https://www.example.test';

const appWith = async (
  limits?: { ip?: number; token?: number },
  options: { siteUrl?: string | null; logLevel?: 'info' | 'error' } = {},
) => {
  const app = createRouter();
  app.use('*', requestContext(createLogger(options.logLevel ?? 'error')));
  app.onError(errorHandler);
  const site = createRouter().basePath('/public/v1') as Router;
  mountEmailUnsubscribeRoutes(site, {
    rateLimits: await rateLimits(limits),
    unsubscribe: createEmailUnsubscribe(database!),
    ...(options.siteUrl === null ? {} : { siteUrl: options.siteUrl ?? SITE }),
  });
  app.route('/', site);
  return app;
};

/** A JSON post; the whole path, so the contract freeze sees each operation requested. */
const post = (app: Awaited<ReturnType<typeof appWith>>, path: string, body: unknown) =>
  app.request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '9.9.9.9' },
    body: JSON.stringify(body),
  });
/** RFC 8058: what a mail client posts to the `List-Unsubscribe` address on one click. */
const oneClick = (app: Awaited<ReturnType<typeof appWith>>, token: string) =>
  app.request(`/public/v1/email/unsubscribe?token=${token}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'cf-connecting-ip': '9.9.9.9',
    },
    body: 'List-Unsubscribe=One-Click',
  });

const suppressionOf = async (email: string) => {
  const [row] = await owner!<{ reason: string }[]>`
    SELECT reason FROM email_suppressions WHERE email = ${email}`;
  return row?.reason ?? null;
};
const switchRow = async (userId: string, category: string) => {
  const [row] = await owner!<{ enabled: boolean }[]>`
    SELECT enabled FROM notification_preferences
     WHERE user_id = ${userId} AND category_key = ${category} AND channel = 'email'`;
  return row?.enabled ?? null;
};
const grantMarketing = (userId: string) => owner!`
  INSERT INTO consent_records (user_id, kind, action, version, screen_code)
  VALUES (${userId}, 'marketing', 'granted', 'v1', 'NT1')`;

describe.skipIf(!ready)('member e-mail unsubscribe on PostgreSQL (P-0560)', () => {
  test('marketing: status changes nothing; the post switches news e-mail off and suppresses the address, idempotently', async () => {
    await ready560;
    const app = await appWith();
    const { userId, email } = await member();
    await owner!`INSERT INTO notification_preferences (user_id, category_key, channel, enabled)
                 VALUES (${userId}, 'news', 'email', true)`;
    // No marketing consent: the effective switch is off whatever the row says (rule 6).
    const token = await issue(userId, 'news');

    const before = await post(app, '/public/v1/email/unsubscribe/status', { token });
    expect(before.status).toBe(200);
    expect(before.headers.get('cache-control')).toBe('no-store');
    expect(await before.json()).toEqual({ category: 'news', email_enabled: false });
    expect(await switchRow(userId, 'news')).toBe(true);
    expect(await suppressionOf(email)).toBeNull();

    const first = await post(app, '/public/v1/email/unsubscribe', { token });
    expect(first.status).toBe(200);
    // The category and its switch only: nothing about the member (no address, no name, no id).
    expect(await first.json()).toEqual({ category: 'news', email_enabled: false });
    expect(await switchRow(userId, 'news')).toBe(false);
    expect(await suppressionOf(email)).toBe('unsubscribe_marketing');

    // Idempotent: the link works again with the same answer and the same rows (no single use).
    const again = await post(app, '/public/v1/email/unsubscribe', { token });
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ category: 'news', email_enabled: false });
    expect(await suppressionOf(email)).toBe('unsubscribe_marketing');
  });

  test('a member with consent reads e-mail on before, off after', async () => {
    await ready560;
    const app = await appWith();
    const { userId } = await member();
    // Its consent goes in afterAll, with triggers off (consent_records is append-only).
    await grantMarketing(userId);
    await owner!`INSERT INTO notification_preferences (user_id, category_key, channel, enabled)
                 VALUES (${userId}, 'news', 'email', true)`;
    const token = await issue(userId, 'news');
    expect(
      await (await post(app, '/public/v1/email/unsubscribe/status', { token })).json(),
    ).toEqual({
      category: 'news',
      email_enabled: true,
    });
    expect(await (await post(app, '/public/v1/email/unsubscribe', { token })).json()).toEqual({
      category: 'news',
      email_enabled: false,
    });
  });

  test('RFC 8058 one-click: the form post with the token in the link', async () => {
    await ready560;
    const app = await appWith();
    const { userId, email } = await member();
    const token = await issue(userId, 'news');
    const res = await oneClick(app, token);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ category: 'news', email_enabled: false });
    expect(await suppressionOf(email)).toBe('unsubscribe_marketing');
    expect((await oneClick(app, token)).status).toBe(200);
    // RFC 8058 prefers multipart/form-data: the same answer.
    const form = new FormData();
    form.set('List-Unsubscribe', 'One-Click');
    const multipart = await app.request(`/public/v1/email/unsubscribe?token=${token}`, {
      method: 'POST',
      headers: { 'cf-connecting-ip': '9.9.9.9' },
      body: form,
    });
    expect(multipart.status).toBe(200);
    expect(await multipart.json()).toEqual({ category: 'news', email_enabled: false });
  });

  test('an optional category: e-mail off, no suppression; transactional mail still goes', async () => {
    await ready560;
    const app = await appWith();
    const { userId, email } = await member();
    const token = await issue(userId, OPTIONAL);
    expect(
      await (await post(app, '/public/v1/email/unsubscribe/status', { token })).json(),
    ).toEqual({
      category: OPTIONAL,
      email_enabled: true,
    });
    const res = await post(app, '/public/v1/email/unsubscribe', { token });
    expect(await res.json()).toEqual({ category: OPTIONAL, email_enabled: false });
    expect(await switchRow(userId, OPTIONAL)).toBe(false);
    // No suppression: the address still gets every other category, billing and security included.
    expect(await suppressionOf(email)).toBeNull();
    expect(await switchRow(userId, 'billing')).toBeNull();
    expect(await switchRow(userId, 'security')).toBeNull();
  });

  test('unknown, expired and malformed tokens: one 404 for the first two, 422 for the last', async () => {
    await ready560;
    const app = await appWith();
    const { userId } = await member();
    const expired = await issue(userId, 'news');
    await owner!`UPDATE email_unsubscribe_tokens
                    SET created_at = now() - interval '61 days', expires_at = now() - interval '1 day'
                  WHERE token_hash = ${unsubscribeTokenHash(expired)}`;
    const unknown = randomBytes(32).toString('base64url');
    const answers = [];
    for (const token of [unknown, expired]) {
      for (const path of ['/public/v1/email/unsubscribe', '/public/v1/email/unsubscribe/status']) {
        const res = await post(app, path, { token });
        const body = (await res.json()) as Record<string, unknown>;
        answers.push({ status: res.status, reason: body.reason, detail: body.detail });
      }
    }
    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
    expect(answers[0]).toMatchObject({ status: 404, reason: 'not_found' });
    expect((await oneClick(app, unknown)).status).toBe(404);
    expect(await switchRow(userId, 'news')).toBeNull();

    expect((await post(app, '/public/v1/email/unsubscribe', { token: 'short' })).status).toBe(422);
    const noToken = await app.request('/public/v1/email/unsubscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'List-Unsubscribe=One-Click',
    });
    expect(noToken.status).toBe(422);
    // Neither JSON nor the one-click form: 415, even with a live token in the link.
    const live = await issue(userId, 'news');
    const plain = await app.request(`/public/v1/email/unsubscribe?token=${live}`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'List-Unsubscribe=One-Click',
    });
    expect(plain.status).toBe(415);
    // A form without the RFC 8058 field: refused.
    const bare = await app.request(`/public/v1/email/unsubscribe?token=${live}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'unsubscribe=yes',
    });
    expect(bare.status).toBe(422);
    expect(await switchRow(userId, 'news')).toBeNull();
  });

  test('a refusal from planChanges writes nothing: no switch, no suppression', async () => {
    await ready560;
    const app = await appWith();
    const { userId, email } = await member();
    const token = await issue(userId, 'news');
    // News e-mail becomes required after the link was sent (an active template requiring it).
    lockTemplate = await freeCode();
    await owner!`INSERT INTO notification_templates
        (code, category_key, channels, trigger_desc, title_key, body_key, deep_link, email_template,
         throttle_rule, bypass_quiet_hours, required_channels)
      VALUES (${lockTemplate}, 'news', '{email}', 'P-0560 lock test', 'n11.title', 'n11.body',
              'D1-Home', 'welcome', 'once', false, '{email}')`;
    try {
      const res = await post(app, '/public/v1/email/unsubscribe', { token });
      expect(res.status).toBe(409);
      expect(((await res.json()) as { reason: string }).reason).toBe('category_locked');
      expect(await switchRow(userId, 'news')).toBeNull();
      expect(await suppressionOf(email)).toBeNull();
    } finally {
      await owner!`DELETE FROM notification_templates WHERE code = ${lockTemplate}`;
      lockTemplate = null;
    }
  });

  test('one link hammered: ten a minute, then the generic 429, the same for a live and an unknown link', async () => {
    await ready560;
    const app = await appWith();
    const { userId } = await member();
    const live = await issue(userId, OPTIONAL);
    const unknown = randomBytes(32).toString('base64url');
    const refusals: Record<string, unknown>[] = [];
    for (const token of [live, unknown]) {
      const statuses: number[] = [];
      // Both routes count under the one per-link policy.
      for (let i = 0; i < 5; i += 1) {
        statuses.push((await post(app, '/public/v1/email/unsubscribe/status', { token })).status);
        statuses.push((await post(app, '/public/v1/email/unsubscribe', { token })).status);
      }
      const eleventh = await post(app, '/public/v1/email/unsubscribe', { token });
      expect(statuses.every((s) => s === (token === live ? 200 : 404))).toBe(true);
      expect(eleventh.status).toBe(429);
      expect(eleventh.headers.get('ratelimit-remaining')).toBe('0');
      const body = (await eleventh.json()) as Record<string, unknown>;
      expect(JSON.stringify(body)).not.toContain(token);
      expect(typeof body.retry_after_seconds).toBe('number');
      const { request_id: _id, retry_after_seconds: _after, ...rest } = body;
      refusals.push(rest);
    }
    // Nothing in the refusal tells a live link from an unknown one.
    expect(refusals[0]).toEqual(refusals[1]);
    expect(refusals[0]).toMatchObject({ status: 429, reason: 'rate_limited' });
  });

  test("many links from one mail provider's address all pass under the ceiling", async () => {
    await ready560;
    const app = await appWith();
    const { userId } = await member();
    const tokens = [];
    for (let i = 0; i < 25; i += 1) tokens.push(await issue(userId, OPTIONAL));
    const statuses = [];
    for (const token of tokens) {
      statuses.push((await post(app, '/public/v1/email/unsubscribe/status', { token })).status);
    }
    // 25 links from one address, more than one link's ten: every one answers.
    expect(statuses).toEqual(tokens.map(() => 200));
  });

  test('the address ceiling is the backstop: over it 429 whatever the link, another address goes on', async () => {
    await ready560;
    const app = await appWith({ ip: 3 });
    const fresh = () => randomBytes(32).toString('base64url');
    const from = (ip: string) => ({
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': ip },
      body: JSON.stringify({ token: fresh() }),
    });
    const path = '/public/v1/email/unsubscribe/status';
    const statuses = [];
    for (let i = 0; i < 4; i += 1) statuses.push((await app.request(path, from('9.9.9.9'))).status);
    expect(statuses).toEqual([404, 404, 404, 429]);
    expect((await app.request(path, from('8.8.8.8'))).status).toBe(404);
  });
  describe('the link a person opens: GET (P-0612)', () => {
    test('303 to the W36 page with the token; no-store, no-referrer; nothing changes', async () => {
      await ready560;
      const app = await appWith();
      const { userId, email } = await member();
      const token = await issue(userId, 'news');
      const res = await app.request(`/public/v1/email/unsubscribe?token=${token}`);
      expect(res.status).toBe(303);
      expect(res.headers.get('location')).toBe(`${SITE}/unsubscribe?token=${token}`);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('referrer-policy')).toBe('no-referrer');
      expect(await switchRow(userId, 'news')).toBeNull();
      expect(await suppressionOf(email)).toBeNull();
    });

    test('a live, an unknown and an expired link get the same redirect; a malformed one goes without its token', async () => {
      await ready560;
      const app = await appWith();
      const { userId } = await member();
      const live = await issue(userId, 'news');
      const expired = await issue(userId, 'news');
      await owner!`UPDATE email_unsubscribe_tokens
                      SET created_at = now() - interval '61 days', expires_at = now() - interval '1 day'
                    WHERE token_hash = ${unsubscribeTokenHash(expired)}`;
      const unknown = randomBytes(32).toString('base64url');
      for (const token of [live, unknown, expired]) {
        const res = await app.request(`/public/v1/email/unsubscribe?token=${token}`);
        expect({ status: res.status, location: res.headers.get('location') }).toEqual({
          status: 303,
          location: `${SITE}/unsubscribe?token=${token}`,
        });
      }
      for (const path of [
        '/public/v1/email/unsubscribe?token=short',
        '/public/v1/email/unsubscribe',
      ]) {
        const res = await app.request(path);
        expect({ status: res.status, location: res.headers.get('location') }).toEqual({
          status: 303,
          location: `${SITE}/unsubscribe`,
        });
      }
    });

    test('the request log keeps the route, never the query (rule 23)', async () => {
      await ready560;
      const app = await appWith(undefined, { logLevel: 'info' });
      const token = randomBytes(32).toString('base64url');
      const lines: string[] = [];
      const spy = spyOn(console, 'log').mockImplementation((line: unknown) => {
        lines.push(String(line));
      });
      try {
        await app.request(`/public/v1/email/unsubscribe?token=${token}`);
        await post(app, '/public/v1/email/unsubscribe/status', { token });
      } finally {
        spy.mockRestore();
      }
      const logged = lines.join('\n');
      expect(logged).toContain('/public/v1/email/unsubscribe');
      expect(logged).not.toContain(token);
      expect(logged).not.toContain('?token');
    });

    test('without PUBLIC_SITE_URL: 503, nothing invented', async () => {
      await ready560;
      const app = await appWith(undefined, { siteUrl: null });
      const res = await app.request(
        `/public/v1/email/unsubscribe?token=${randomBytes(32).toString('base64url')}`,
      );
      expect(res.status).toBe(503);
      expect(res.headers.get('location')).toBeNull();
    });
  });
});
