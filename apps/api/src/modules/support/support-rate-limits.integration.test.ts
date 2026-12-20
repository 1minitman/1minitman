import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { createMiddleware } from 'hono/factory';
import postgres from 'postgres';
import type { MemberGuards } from '../../platform/auth/member';
import type { AppEnv } from '../../platform/http/context';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, problemResponse } from '../../platform/http/problem';
import { createRouter } from '../../platform/http/router';
import type { Logger } from '../../platform/logger';
import {
  createMemoryRateLimiter,
  createPolicyStore,
  postgresPolicySource,
  type RateLimits,
} from '../../platform/rate-limit';
import { FEEDBACK_SEND_POLICY, SUPPORT_MESSAGES_POLICY } from './http/support-routes';
import { mountSupportRoutes, type SupportStore } from './index';

// The member support limits on PostgreSQL (MOD-14 plan §4.1's 429; GAP-MOD14-09; P-0684, TRX-463).
// The routes count against `support.messages` and `feedback.send` as `rate_limit_policies` holds
// them, read through the API's own policy source. No row is seeded (the owner names the values), so
// the rows here are fixtures this file inserts as the owner and removes afterwards. Without a row
// nothing is enforced and the missing policy is logged, as for every key not seeded yet.

const memberUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const MEMBER = '0190a8a4-0000-7000-8000-00000000684a';

describe.skipIf(!memberUrl || !ownerUrl)('support rate limits on PostgreSQL', () => {
  let database: Database;
  let owner: postgres.Sql;
  const keys = [SUPPORT_MESSAGES_POLICY, FEEDBACK_SEND_POLICY];

  /**
   * Runs `run` with `rate_limit_policies` holding exactly `fixtures` for the two keys (none when
   * empty), and puts back whatever rows the database held for them afterwards, even when the test
   * fails: once the owner seeds these keys, the owner's rows are never changed or lost. An advisory
   * lock per key makes another file changing the same keys wait.
   */
  const withPolicies = async <T>(
    fixtures: { key: string; max: number; window: number; appliesTo: string }[],
    run: () => Promise<T>,
  ): Promise<T> => {
    // The lock is held on a connection of its own, so the fixture writes commit and the routes'
    // policy source (another login) reads them.
    const locker = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
    try {
      for (const key of keys) {
        await locker`SELECT pg_advisory_lock(hashtextextended(${`test-rate-limit:${key}`}, 0))`;
      }
      const held = await owner<{ row: string }[]>`
        SELECT row_to_json(p)::text AS row FROM rate_limit_policies p
         WHERE key = ANY(${`{${keys.join(',')}}`}::text[])`;
      const clear = () =>
        owner`DELETE FROM rate_limit_policies WHERE key = ANY(${`{${keys.join(',')}}`}::text[])`;
      try {
        await clear();
        for (const f of fixtures) {
          await owner`
            INSERT INTO rate_limit_policies (key, scope, max_requests, window_seconds, algorithm,
                                             applies_to, description)
            VALUES (${f.key}, 'account', ${f.max}, ${f.window}, 'fixed_window', ${f.appliesTo},
                    'Test fixture (P-0684)')`;
        }
        return await run();
      } finally {
        await clear();
        for (const { row } of held) {
          await owner`
            INSERT INTO rate_limit_policies
            SELECT * FROM json_populate_record(NULL::rate_limit_policies, ${row}::text::json)`;
        }
      }
    } finally {
      await locker`SELECT pg_advisory_unlock_all()`;
      await locker.end();
    }
  };

  beforeAll(() => {
    database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local', max: 1 });
    owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
  });

  afterAll(async () => {
    await owner.end();
    await database.close();
  });

  const guards: MemberGuards = {
    requireMember: () =>
      createMiddleware<AppEnv>(async (c, next) => {
        if (!c.req.header('authorization')) return problemResponse(c, 'unauthenticated');
        c.set('member', { memberId: MEMBER, sessionId: 's', clientKind: 'app' });
        await next();
      }),
    requireRecentAuth: () => createMiddleware<AppEnv>((_c, next) => next()),
  };

  const ticket = {
    id: '0190a8a4-0000-7000-8000-000000000001',
    public_ref: 'S-1',
    channel: 'in_app_chat',
    status: 'pending_agent',
    topic_key: null,
    help_article_id: null,
    unread: 0,
    created_at: '2026-12-15T10:00:00.000000Z',
    updated_at: '2026-12-15T10:00:00.000000Z',
    position: '1797000000000000',
  };
  const reply = {
    id: '0190a8a4-0000-7000-8000-0000000000f1',
    author_kind: 'member' as const,
    agent_display_name: null,
    body: 'Hello',
    quick_topic: null,
    created_at: '2026-12-15T10:00:00.000000Z',
    read_by_member_at: null,
    position: '1797000000000000',
  };
  /** Answers in the contracts' shapes; the store itself is not what these tests prove. */
  const store = {
    open: () => Promise.resolve({ ticket, message: reply, reused: false }),
    reply: () => Promise.resolve(reply),
    feedback: () => Promise.resolve(),
  } as unknown as SupportStore;

  /** The routes with the policies as the database holds them now, and the log lines. */
  const appNow = async () => {
    const policies = createPolicyStore(postgresPolicySource(database));
    await policies.reload();
    const rateLimits: RateLimits = { policies, limiter: createMemoryRateLimiter() };
    const lines: { message: string; fields?: Record<string, unknown> }[] = [];
    const record = (message: string, fields?: Record<string, unknown>) =>
      void lines.push({ message, ...(fields ? { fields } : {}) });
    const logger = {
      debug: record,
      info: record,
      warn: record,
      error: record,
      child: () => logger,
    } as unknown as Logger;
    const app = createRouter().basePath('/v1');
    app.use('*', requestContext(logger));
    app.onError(errorHandler);
    mountSupportRoutes(app, { guards, rateLimits, store });
    const post = (path: string, body: unknown) =>
      app.request(`/v1${path}`, {
        method: 'POST',
        headers: { authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    return { post, lines };
  };
  const message = () => ({ client_id: crypto.randomUUID(), body: 'Hello' });
  const feedback = () => ({ client_id: crypto.randomUUID(), rating: 4 });
  const TICKET = '0190a8a4-0000-7000-8000-000000000001';

  test('with the two rows: the second support message and the second feedback answer 429 rate_limited', async () => {
    await withPolicies(
      [
        {
          key: SUPPORT_MESSAGES_POLICY,
          max: 1,
          window: 60,
          appliesTo: 'POST /v1/support/tickets*',
        },
        { key: FEEDBACK_SEND_POLICY, max: 1, window: 3600, appliesTo: 'POST /v1/feedback' },
      ],
      async () => {
        const { post } = await appNow();
        expect((await post('/support/tickets', message())).status).toBe(201);
        const limited = await post(`/support/tickets/${TICKET}/messages`, message());
        expect(limited.status).toBe(429);
        expect(((await limited.json()) as { type: string }).type).toContain('rate_limited');
        expect((await post('/feedback', feedback())).status).toBe(204);
        expect((await post('/feedback', feedback())).status).toBe(429);
      },
    );
  });

  test('with no row: the requests go through and the missing policy is logged by its key', async () => {
    await withPolicies([], async () => {
      const { post, lines } = await appNow();
      expect((await post('/support/tickets', message())).status).toBe(201);
      expect((await post('/support/tickets', message())).status).toBe(201);
      expect((await post('/feedback', feedback())).status).toBe(204);
      const missing = lines
        .filter(
          (line) =>
            line.message === 'rate-limit policy is not in rate_limit_policies, not enforced',
        )
        .map((line) => line.fields?.policy);
      expect(new Set(missing)).toEqual(new Set(keys));
    });
  });

  test('a row the owner already seeded is put back unchanged after either test', async () => {
    const seeded = async () =>
      (
        await owner<{ max: number; window: number; description: string }[]>`
          SELECT max_requests AS max, window_seconds AS window, description
            FROM rate_limit_policies WHERE key = ${SUPPORT_MESSAGES_POLICY}`
      ).map((row) => ({ ...row }));
    await owner`
      INSERT INTO rate_limit_policies (key, scope, max_requests, window_seconds, applies_to,
                                       description)
      VALUES (${SUPPORT_MESSAGES_POLICY}, 'account', 30, 60, 'POST /v1/support/tickets*',
              'Owner seed stand-in (P-0684)')
      ON CONFLICT (key) DO NOTHING`;
    const before = await seeded();
    try {
      await withPolicies(
        [{ key: SUPPORT_MESSAGES_POLICY, max: 1, window: 60, appliesTo: 'x' }],
        async () => expect((await seeded())[0]?.max).toBe(1),
      );
      await withPolicies([], async () => expect(await seeded()).toEqual([]));
      expect(await seeded()).toEqual(before);
    } finally {
      await owner`DELETE FROM rate_limit_policies
                   WHERE key = ${SUPPORT_MESSAGES_POLICY} AND description = 'Owner seed stand-in (P-0684)'`;
    }
  });
});
