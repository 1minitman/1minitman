import { createDatabase } from '@1minitman/db';
import { rateLimitPolicies } from '@1minitman/db/schema';
import { RedisClient } from 'bun';
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { requestContext } from '../http/middleware';
import { createRouter } from '../http/router';
import { createLogger } from '../logger';
import {
  checkRateLimit,
  createMemoryRateLimiter,
  createPolicyStore,
  createRedisRateLimiter,
  failsClosed,
  postgresPolicySource,
  publishPolicyChange,
  rateLimit,
  subscribeToPolicyChanges,
  type LimitRule,
  type RateLimits,
} from './index';

// Integration: needs the local PostgreSQL and Redis (`pnpm services:up`, `pnpm db:migrate`).
// Test rows use a `test.api03_*` key and are deleted afterwards; the seeded rows are never edited.
const databaseUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const redisUrl = process.env.REDIS_URL;
const ready = Boolean(databaseUrl && adminUrl && redisUrl);
// In CI a missing service must fail the run, never skip it (GAP-STD01-09).
const ci = !['', 'false', '0'].includes(process.env.CI?.trim().toLowerCase() ?? '');
if (ci && !ready) {
  throw new Error('Rate-limit tests need DATABASE_URL, ADMIN_DATABASE_URL and REDIS_URL in CI');
}

const logger = createLogger('error');
const database = ready
  ? createDatabase({ url: databaseUrl!, surface: 'member', appEnv: 'local', max: 2 })
  : null;
// Config writes need an approval only when app.env is production [SQL enforce_config_approval].
const admin = ready
  ? createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'staging', max: 2 })
  : null;
const redis = ready ? new RedisClient(redisUrl!) : null;
const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
afterAll(async () => {
  redis?.close();
  await Promise.all([database?.close(), admin?.close()]);
});

/**
 * The 15 rows seeded by migration 0001 [TR §13.3] and `otp.send.email` from 0021 (GAP-MOD03-15):
 * key, scope, max, window, lockout.
 */
const SEEDED: [string, string, number, number, number | null][] = [
  ['otp.send', 'phone', 5, 3600, null],
  ['otp.send.email', 'email', 5, 3600, null],
  ['otp.phone_start.ip', 'ip', 20, 3600, null],
  ['otp.verify.sms', 'phone', 3, 600, 1800],
  ['otp.verify.email', 'email', 5, 600, 900],
  // 0308 (P-1050, TRX-826): the pause is per account and address; account-wide only slows.
  ['login.account', 'account', 30, 900, null],
  ['login.account_ip', 'account', 5, 900, 900],
  ['login.ip', 'ip', 50, 900, null],
  ['signup.device', 'device', 5, 86400, null],
  ['signup.ip', 'ip', 20, 3600, null],
  ['reactions.user', 'account', 120, 60, null],
  ['messages.user', 'account', 30, 60, null],
  ['messages.daily', 'account', 1000, 86400, null],
  ['media.upload', 'account', 30, 3600, null],
  // Migration 0311 (P-1055, TRX-831): upload completions, each reads the stored object whole.
  ['media.complete', 'account', 60, 3600, null],
  ['reports.user', 'account', 20, 86400, null],
  ['export.user', 'account', 1, 86400, null],
  // P-0802 (TRX-577, migration 0233): a member's privacy requests, 5 a day.
  ['privacy.request', 'account', 5, 86400, null],
  ['public.forms', 'ip', 10, 3600, null],
  ['admin.login', 'account_ip', 10, 900, 1800],
  ['admin.search', 'account', 60, 60, null],
  ['admin.test_send', 'account', 10, 3600, null],
  // GAP-MOD10-09 (0113): owner decision 14 Dec 2026.
  ['billing.checkout', 'account', 10, 3600, null],
  ['billing.restore', 'account', 5, 3600, null],
  ['billing.trial', 'account', 5, 86400, null],
  ['billing.reads', 'account', 60, 60, null],
  // Migration 0090 (P-0454): the chat typing frames' burst cap.
  ['chat.typing', 'account', 20, 10, null],
  // Migration 0092 (P-0472): read marking, the settings patch, intro open and delete.
  ['chat.actions', 'account', 120, 60, null],
  // 0107 (GAP-MOD09-62): the A17 test panel.
  ['admin.abuse_rule_test', 'account', 30, 60, null],
  // Migration 0134 (GAP-MOD12-04, TRX-315): a member's group messages.
  ['group_messages.user', 'account', 30, 60, null],
  // Migration 0141 (P-0541, GAP-MOD13-07): the LG5 link reads, trusted-contact opt-ins, help.
  ['share.read', 'ip', 30, 3600, null],
  ['trusted_contacts.add', 'account', 5, 86400, null],
  ['safety.help', 'account', 5, 3600, null],
  // Migration 0193 (P-0610): the member e-mail unsubscribe, per link and per address.
  ['public.unsubscribe.token', 'account', 10, 60, null],
  ['public.unsubscribe.ip', 'ip', 600, 3600, null],
  // Migration 0307 (P-1049, TRX-825): the phone step's start, paid sends, the reset start.
  ['verify_phone.account', 'account', 3, 86400, null],
  ['verify_phone.confirm.account', 'account', 10, 3600, null],
  ['verify_phone.ip', 'ip', 10, 3600, null],
  ['sms.country', 'country', 200, 86400, null],
  ['sms.global', 'global', 1000, 86400, null],
  ['reset.start.ip', 'ip', 10, 3600, null],
  ['reset.start.global', 'global', 500, 3600, null],
  // Migration 0215 (P-0731, GAP-MOD07-44): the discovery pool count, saved and draft.
  ['discovery.count', 'account', 30, 60, null],
  // Migration 0301 (P-1032, TRX-808): location saves.
  ['member.location', 'account', 20, 3600, null],
  // Migration 0304 (P-1038, TRX-814): every inbound vendor webhook, per caller address.
  ['webhooks.inbound', 'ip', 600, 60, null],
  // Migration 0308 (P-1050, TRX-826): counted since their routes were built, seeded now.
  ['events.user', 'account', 600, 60, null],
  ['support.messages', 'account', 30, 60, null],
  ['feedback.send', 'account', 10, 3600, null],
  // Migration 0321 (P-1051, TRX-827): code checks per address, call starts, story partner mails,
  // and each website form's own cap beside public.forms.
  ['otp.verify.ip', 'ip', 50, 900, null],
  ['calls.user', 'account', 20, 3600, null],
  ['stories.partner_mail', 'ip', 3, 86400, null],
  ['public.forms.contact', 'ip', 6, 3600, null],
  ['public.forms.investor_contact', 'ip', 3, 3600, null],
  ['public.forms.careers_apply', 'ip', 4, 3600, null],
  ['public.forms.story_submission', 'ip', 3, 3600, null],
  ['public.forms.newsletter', 'ip', 3, 3600, null],
  ['public.forms.waitlist', 'ip', 3, 3600, null],
];

describe.skipIf(!ready)('policies from PostgreSQL', () => {
  test('the seeded policies load with their seeded values', async () => {
    const rows = await postgresPolicySource(database!).load();
    const seeded = rows
      .filter((r) => !r.key.startsWith('test.'))
      .map((r) => [r.key, r.scope, r.maxRequests, r.windowSeconds, r.lockoutSeconds])
      .sort();
    expect(seeded).toEqual([...SEEDED].sort());
    for (const r of rows.filter((r) => !r.key.startsWith('test.'))) {
      expect(r).toMatchObject({ algorithm: 'sliding_window', isActive: true });
    }
  });

  test('DEC-002 and P-1050: the four lockout policies and the caps of paid sends fail closed', async () => {
    const rows = await postgresPolicySource(database!).load();
    expect(
      rows
        .filter((r) => !r.key.startsWith('test.') && failsClosed(r))
        .map((r) => r.key)
        .sort(),
    ).toEqual([
      'admin.login',
      'admin.test_send',
      'calls.user',
      'login.account_ip',
      'otp.send',
      'otp.send.email',
      'otp.verify.email',
      'otp.verify.sms',
      'public.forms.careers_apply',
      'public.forms.contact',
      'public.forms.investor_contact',
      'public.forms.newsletter',
      'public.forms.story_submission',
      'public.forms.waitlist',
      'reset.start.global',
      'reset.start.ip',
      'signup.ip',
      'sms.country',
      'sms.global',
      'stories.partner_mail',
      'verify_phone.account',
      'verify_phone.confirm.account',
      'verify_phone.ip',
    ]);
  });

  test('every seeded policy is enforced by its key: request N allowed, N+1 refused', async () => {
    const store = createPolicyStore(postgresPolicySource(database!));
    await store.reload();
    const rateLimits: RateLimits = { policies: store, limiter: createMemoryRateLimiter() };
    for (const [key, , max, , lockout] of SEEDED) {
      const subject = `subject-${suffix}`;
      for (let i = 1; i <= max; i++) {
        const check = await checkRateLimit(rateLimits, key, subject, logger);
        if (check.outcome !== 'allowed') throw new Error(`${key}: request ${i} of ${max} refused`);
      }
      expect(await checkRateLimit(rateLimits, key, subject, logger)).toMatchObject({
        outcome: lockout === null ? 'limited' : 'locked',
        ...(lockout === null ? {} : { retryAfterSeconds: lockout }),
      });
    }
  });

  test('MOD-08 rule 21: the seeded message limits, 30 a minute and 1,000 a day per member', async () => {
    // The chat send checks messages.user, then messages.daily (send.ts; send.test.ts proves the
    // 429). Here the seeded rows themselves: the 31st message in a minute and the 1,001st in a
    // day are refused, and another member's count is their own.
    const store = createPolicyStore(postgresPolicySource(database!));
    await store.reload();
    const rateLimits: RateLimits = { policies: store, limiter: createMemoryRateLimiter() };
    const me = `member-${suffix}`;
    const other = `other-${suffix}`;
    for (const [policy, max, window] of [
      ['messages.user', 30, 60],
      ['messages.daily', 1000, 86400],
    ] as const) {
      expect(store.get(policy)).toMatchObject({
        scope: 'account',
        maxRequests: max,
        windowSeconds: window,
        isActive: true,
      });
      for (let i = 1; i <= max; i++) {
        const check = await checkRateLimit(rateLimits, policy, me, logger);
        if (check.outcome !== 'allowed') throw new Error(`${policy}: message ${i} refused`);
      }
      expect(await checkRateLimit(rateLimits, policy, me, logger)).toMatchObject({
        outcome: 'limited',
      });
      expect(await checkRateLimit(rateLimits, policy, other, logger)).toMatchObject({
        outcome: 'allowed',
      });
    }
  });
});

describe.skipIf(!ready)('a changed row changes behaviour without a restart', () => {
  const key = `test.api03_reload_${suffix}`;
  let subscriber: RedisClient;
  let stop: () => Promise<void>;
  const store = ready ? createPolicyStore(postgresPolicySource(database!)) : null;
  const rateLimits = (): RateLimits => ({
    policies: store!,
    limiter: createRedisRateLimiter(redis!),
  });
  const ip = `10.0.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;

  const update = async (
    values: Partial<typeof rateLimitPolicies.$inferInsert>,
    expect: (p: ReturnType<NonNullable<typeof store>['get']>) => boolean,
  ) => {
    await admin!.db.update(rateLimitPolicies).set(values).where(eq(rateLimitPolicies.key, key));
    await publishPolicyChange(redis!);
    for (let i = 0; i < 100 && !expect(store!.get(key)); i++) await Bun.sleep(20);
    if (!expect(store!.get(key))) throw new Error('the change message did not reload the policies');
  };
  const subject = createHash('sha256').update(ip).digest('hex');
  const clearKeys = () => redis!.send('DEL', [`rl:${key}:${subject}`, `lock:${key}:${subject}`]);

  beforeAll(async () => {
    await admin!.db.insert(rateLimitPolicies).values({
      key,
      scope: 'ip',
      maxRequests: 2,
      windowSeconds: 60,
      appliesTo: 'test only',
      description: 'MOD-00-API-03 reload test, deleted afterwards',
    });
    await store!.reload();
    subscriber = new RedisClient(redisUrl!);
    stop = await subscribeToPolicyChanges(subscriber, store!, logger);
  });
  afterAll(async () => {
    await stop?.();
    subscriber?.close();
    await clearKeys();
    await admin!.db.delete(rateLimitPolicies).where(eq(rateLimitPolicies.key, key));
  });

  test('edit the limit, deactivate, then give it a lockout', async () => {
    const app = createRouter();
    app.use('*', requestContext(logger));
    app.use('*', rateLimit(rateLimits(), key));
    app.get('/', (c) => c.text('ok'));
    const hit = async () =>
      (await app.request('/', { headers: { 'cf-connecting-ip': ip } })).status;

    expect([await hit(), await hit(), await hit()]).toEqual([200, 200, 429]);

    await update({ maxRequests: 4 }, (p) => p?.maxRequests === 4);
    expect([await hit(), await hit(), await hit()]).toEqual([200, 200, 429]);

    await update({ isActive: false }, (p) => p?.isActive === false);
    for (let i = 0; i < 6; i++) expect(await hit()).toBe(200);

    await clearKeys();
    await update(
      { isActive: true, maxRequests: 1, lockoutSeconds: 120 },
      (p) => p?.lockoutSeconds === 120,
    );
    expect([await hit(), await hit(), await hit()]).toEqual([200, 423, 423]);
    const ttl = await redis!.pttl(`lock:${key}:${subject}`);
    expect(ttl).toBeGreaterThan(110_000);
    expect(ttl).toBeLessThanOrEqual(120_000);
  });

  test('after the pub/sub connection drops it reloads, and still hears change messages (GAP-MOD00-28)', async () => {
    const waitFor = async (want: number, what: string) => {
      for (let i = 0; i < 250 && store!.get(key)?.maxRequests !== want; i++) await Bun.sleep(20);
      if (store!.get(key)?.maxRequests !== want) throw new Error(`no ${what}`);
    };
    // Asked after its SUBSCRIBE, as the realtime test does; only this connection is dropped, since
    // Redis is shared by every suite on the machine (P-1237).
    const id = String(await subscriber.send('CLIENT', ['ID']));
    // Changed with no message: only the reload after the reconnect can pick this up.
    await admin!.db
      .update(rateLimitPolicies)
      .set({ maxRequests: 7, lockoutSeconds: null })
      .where(eq(rateLimitPolicies.key, key));
    await redis!.send('CLIENT', ['KILL', 'ID', id]);
    await waitFor(7, 'reload after the reconnect');
    // Before P-1314 the connection came back unsubscribed, so this message was never heard.
    await admin!.db
      .update(rateLimitPolicies)
      .set({ maxRequests: 8 })
      .where(eq(rateLimitPolicies.key, key));
    for (let i = 0; i < 250 && store!.get(key)?.maxRequests !== 8; i++) {
      // The SUBSCRIBE after the reconnect may still be in flight: publish until it is heard.
      if (i % 25 === 0) await publishPolicyChange(redis!);
      await Bun.sleep(20);
    }
    expect(store!.get(key)?.maxRequests).toBe(8);
  });
});

describe.skipIf(!ready)('Redis rate limiter', () => {
  const rule = (overrides: Partial<LimitRule> = {}): LimitRule => ({
    limit: 3,
    windowSeconds: 30,
    algorithm: 'sliding_window',
    lockoutSeconds: null,
    ...overrides,
  });
  const freshKeys = () => {
    const id = crypto.randomUUID();
    return { counter: `rl:test.api03:${id}`, lock: `lock:test.api03:${id}` };
  };
  const cleanup = (keys: { counter: string; lock: string }) =>
    redis!.send('DEL', [keys.counter, keys.lock]);

  for (const algorithm of ['sliding_window', 'fixed_window', 'token_bucket'] as const) {
    test(`${algorithm}: request N allowed, N+1 refused`, async () => {
      const limiter = createRedisRateLimiter(redis!);
      const keys = freshKeys();
      // A fixed window may roll over mid-test; use a long one so it does not.
      const r = rule({ algorithm, windowSeconds: 3600 });
      const outcomes = [];
      for (let i = 0; i < 4; i++) outcomes.push(await limiter.consume(keys, r));
      expect(outcomes.map((d) => d.outcome)).toEqual(['allowed', 'allowed', 'allowed', 'limited']);
      expect(outcomes.map((d) => d.remaining)).toEqual([2, 1, 0, 0]);
      expect(outcomes[3]!.retryAfterSeconds).toBeGreaterThan(0);
      await cleanup(keys);
    });
  }

  test('a lockout sets lock:{policy}:{subject}, refuses during it and clears the counter', async () => {
    const limiter = createRedisRateLimiter(redis!);
    const keys = freshKeys();
    const r = rule({ limit: 2, lockoutSeconds: 900 });
    await limiter.consume(keys, r);
    await limiter.consume(keys, r);
    expect(await limiter.consume(keys, r)).toMatchObject({
      outcome: 'locked',
      retryAfterSeconds: 900,
    });
    expect(await redis!.exists(keys.counter)).toBe(false);
    expect(await limiter.consume(keys, r)).toMatchObject({ outcome: 'locked' });
    expect(await redis!.exists(keys.counter)).toBe(false);
    expect(await limiter.lockRemaining(keys.lock)).toBe(900);
    expect(await limiter.lockRemaining(freshKeys().lock)).toBe(0);
    await cleanup(keys);
  });

  test('sliding_window: after the limit is lowered, the retry time follows the newest hits', async () => {
    const limiter = createRedisRateLimiter(redis!);
    const keys = freshKeys();
    const now = Date.now();
    // Three hits already in the window: 50 min, 40 min and 1 min ago (window 1 hour).
    await redis!.send('ZADD', [
      keys.counter,
      String(now - 3_000_000),
      'a',
      String(now - 2_400_000),
      'b',
      String(now - 60_000),
      'c',
    ]);
    await redis!.send('PEXPIRE', [keys.counter, '3600000']);
    // Limit lowered to 1: a slot frees when the hit of 1 min ago leaves, about 59 min from now.
    const decision = await limiter.consume(keys, rule({ limit: 1, windowSeconds: 3600 }));
    expect(decision.outcome).toBe('limited');
    expect(decision.retryAfterSeconds).toBeGreaterThan(3_500);
    expect(decision.retryAfterSeconds).toBeLessThanOrEqual(3_541);
    await cleanup(keys);
  });

  test('changing the algorithm on a live key restarts the count instead of failing', async () => {
    const limiter = createRedisRateLimiter(redis!);
    const keys = freshKeys();
    for (let i = 0; i < 4; i++) await limiter.consume(keys, rule());
    expect((await limiter.consume(keys, rule({ algorithm: 'token_bucket' }))).outcome).toBe(
      'allowed',
    );
    expect((await limiter.consume(keys, rule({ algorithm: 'fixed_window' }))).outcome).toBe(
      'allowed',
    );
    expect((await limiter.consume(keys, rule())).outcome).toBe('allowed');
    await cleanup(keys);
  });

  test('50 parallel hits on one key from two instances: exactly the limit is allowed', async () => {
    const second = new RedisClient(redisUrl!);
    try {
      const instances = [
        createRedisRateLimiter(redis!, 2000),
        createRedisRateLimiter(second, 2000),
      ];
      const keys = freshKeys();
      const results = await Promise.all(
        Array.from({ length: 50 }, (_, i) => instances[i % 2]!.consume(keys, rule({ limit: 10 }))),
      );
      expect(results.filter((r) => r.outcome === 'allowed')).toHaveLength(10);
      expect(results.filter((r) => r.outcome === 'limited')).toHaveLength(40);
      await cleanup(keys);
    } finally {
      second.close();
    }
  });

  test('Redis unreachable: the command times out, a lockout policy refuses and the rest pass', async () => {
    const dead = new RedisClient('redis://127.0.0.1:1', { connectionTimeout: 50, maxRetries: 0 });
    try {
      const limiter = createRedisRateLimiter(dead, 50);
      await expect(limiter.consume(freshKeys(), rule())).rejects.toThrow();
      const store = createPolicyStore(postgresPolicySource(database!));
      await store.reload();
      const rateLimits: RateLimits = { policies: store, limiter };
      expect(await checkRateLimit(rateLimits, 'login.account_ip', 'x', logger)).toMatchObject({
        outcome: 'unavailable',
        refuse: true,
      });
      // P-1050: a paid send's cap, marked fail_closed, refuses too.
      expect(await checkRateLimit(rateLimits, 'sms.global', 'x', logger)).toMatchObject({
        outcome: 'unavailable',
        refuse: true,
      });
      expect(await checkRateLimit(rateLimits, 'login.ip', 'x', logger)).toMatchObject({
        outcome: 'unavailable',
        refuse: false,
      });
    } finally {
      dead.close();
    }
  });
});
