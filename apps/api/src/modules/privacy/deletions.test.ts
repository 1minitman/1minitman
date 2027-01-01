import {
  DELETION_REASONS,
  DeletionRequestSchema,
  MEMBER_DELETION_REASONS,
  type DeletionReason,
} from '@1minitman/contracts';
import type { Database, Tx } from '@1minitman/db';
import { describe, expect, test } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import {
  createAdminGuards,
  createMemberGuards,
  REAUTH_METHODS,
  reauthMethodOf,
  type AccountStatus,
  type AdminAuthPorts,
  type AdminCheck,
  type MemberAuthPorts,
  type ReauthWindowMethod,
} from '../../platform/auth';
import { ProblemError } from '../../platform/errors';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../platform/http/problem';
import { createRouter } from '../../platform/http/router';
import { createMemoryIdempotencyStore } from '../../platform/idempotency';
import type { Logger } from '../../platform/logger';
import { createApprovalRegistry, type ApprovalEngine } from '../admin-access';
import { createMemberDeletion, type MemberDeletion } from './application/member-deletion';
import type {
  AdminDeletionReads,
  DeletionSessions,
  MemberDeletionStore,
  MemberDeletionTx,
} from './application/ports';
import {
  DELETION_ROUTE_STATUSES,
  deletionRefusal,
  KEEP_ROUTE_STATUSES,
  normalisedNote,
  normalisedReasons,
} from './domain/deletions';
import { mountAdminDeletionRoutes } from './http/admin-deletion-routes';
import { mountMemberDeletionRoutes } from './http/member-deletion-routes';
import { createAdminDeletionReads } from './infrastructure/admin-deletion-store';
import {
  ERASE_NOW_ACTION,
  ERASE_NOW_CHANGE,
  createEraseNowExecutor,
  registerPrivacyExecutors,
  type EraseNowSessions,
} from './infrastructure/erase-now-executor';
import { postgresMemberDeletionStore } from './infrastructure/member-deletion-store';

// MOD-16-API-04 without a database (P-0624, TRX-407): plan rules 13–17 and 20 over fakes, the
// routes behind the real guards, and the stores' SQL over a recording connection. The same rules
// on PostgreSQL are in privacy-deletions.integration.test.ts and packages/db's change-set-0196.

const MEMBER = '0190a8a4-0000-7000-8000-0000000000a1';
const SESSION = '0190a8a4-0000-7000-8000-0000000000a2';
const OTHER_SESSION = '0190a8a4-0000-7000-8000-0000000000a3';
const ADMIN = { adminId: '0190a8a4-0000-7000-8000-0000000000b1', sessionId: SESSION };
const DUE = new Date('2027-01-01T10:00:00.000Z');
const NOTE = 'A private note nobody may log: Lagos 0803';

const recordingLogger = () => {
  const lines: { level: string; message: string; fields?: Record<string, unknown> }[] = [];
  const at = (level: string) => (message: string, fields?: Record<string, unknown>) =>
    void lines.push({ level, message, ...(fields ? { fields } : {}) });
  const logger: Logger = {
    debug: at('debug'),
    info: at('info'),
    warn: at('warn'),
    error: at('error'),
    child: () => logger,
  };
  return { logger, lines };
};

const problemOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ProblemError) return error;
    throw error;
  }
  throw new Error('expected a problem');
};

const repoFile = (path: string) =>
  Bun.file(new URL(`../../../../../${path}`, import.meta.url).pathname).text();

/** The quoted values of the first `ARRAY[...]` or `IN (...)` after `marker` in `text`. */
const quotedAfter = (text: string, marker: string, open: string, close: string): string[] => {
  const at = text.indexOf(marker);
  expect(at).toBeGreaterThanOrEqual(0);
  const start = text.indexOf(open, at) + open.length;
  const end = text.indexOf(close, start);
  return text
    .slice(start, end)
    .split(',')
    .map((part) => part.trim().replaceAll("'", ''));
};

// ---- domain and contract ---------------------------------------------------------------------

describe('the deletion rules (rules 13–17)', () => {
  test('the reason set mirrors the account_deletions CHECK exactly', async () => {
    const baseline = await repoFile('packages/db/migrations/0001_baseline_v3_4.sql');
    const table = baseline.slice(baseline.indexOf('CREATE TABLE account_deletions'));
    expect(quotedAfter(table, 'reasons', 'ARRAY[', ']')).toEqual([...DELETION_REASONS]);
  });

  test('AS2: members choose from the six reasons of the plan; duplicate is the console’s only', () => {
    expect([...MEMBER_DELETION_REASONS]).toEqual(DELETION_REASONS.filter((r) => r !== 'duplicate'));
    expect([...MEMBER_DELETION_REASONS]).toEqual([
      'cost',
      'met',
      'few',
      'break',
      'unsafe',
      'other',
    ]);
    expect(DeletionRequestSchema.safeParse({ reasons: ['duplicate'] }).success).toBe(false);
    expect(DeletionRequestSchema.safeParse({ reasons: [...MEMBER_DELETION_REASONS] }).success).toBe(
      true,
    );
  });

  test('rule 13: the re-auth methods are the widened CHECK of 0196, email_code included', async () => {
    const migration = await repoFile('packages/db/migrations/0196_account_deletion_requests.sql');
    const values = quotedAfter(
      migration,
      'ADD CONSTRAINT account_deletions_reauth_method_check',
      'IN (',
      ')',
    );
    expect(values).toEqual(['password', 'google', 'apple', 'email_code']);
    for (const method of REAUTH_METHODS) expect(values).toContain(method);
  });

  test('the request body: known reasons once each, a note of at most 500, no typed confirmation', () => {
    const ok = DeletionRequestSchema.safeParse({ reasons: ['met', 'cost'], reason_note: 'x' });
    expect(ok.success).toBe(true);
    expect(ok.data).toMatchObject({ story_opt_in: false });
    expect(DeletionRequestSchema.safeParse({}).data).toEqual({
      reasons: [],
      story_opt_in: false,
    });
    for (const body of [
      { reasons: ['bored'] },
      { reasons: ['met', 'met'] },
      { reason_note: 'n'.repeat(501) },
      { confirm: 'DELETE' },
    ]) {
      expect(DeletionRequestSchema.safeParse(body).success).toBe(false);
    }
    expect(DeletionRequestSchema.safeParse({ reason_note: 'n'.repeat(500) }).success).toBe(true);
  });

  test('reasons once each; a blank note is no note', () => {
    expect(normalisedReasons(['met', 'cost', 'met'] as DeletionReason[])).toEqual(['met', 'cost']);
    expect(normalisedNote('  \n ')).toBeNull();
    expect(normalisedNote(undefined)).toBeNull();
    expect(normalisedNote('kept')).toBe('kept');
  });

  test('database refusals: 55000 and 23505 are 409 deletion_state, P0002 is 401, others pass', () => {
    expect(deletionRefusal({ code: '55000' })?.code).toBe('deletion_state');
    expect(deletionRefusal({ cause: { code: '23505' } })?.code).toBe('deletion_state');
    expect(deletionRefusal({ code: 'P0002' })?.code).toBe('unauthenticated');
    expect(deletionRefusal({ code: '42501' })).toBeNull();
    expect(deletionRefusal(new Error('x'))).toBeNull();
  });

  test('the re-auth window value: a method, unknown for a legacy 1, null for none', () => {
    expect(reauthMethodOf('password')).toBe('password');
    expect(reauthMethodOf('email_code')).toBe('email_code');
    expect(reauthMethodOf('1')).toBe('unknown');
    expect(reauthMethodOf(null)).toBeNull();
  });

  test('the route guards: request for active and restricted (suspended, banned and deletion_pending reach the database or a replay); Keep for deletion_pending', () => {
    expect([...DELETION_ROUTE_STATUSES]).toEqual([
      'active',
      'restricted',
      'suspended',
      'banned',
      'deletion_pending',
    ]);
    expect([...KEEP_ROUTE_STATUSES]).toContain('deletion_pending');
  });
});

// ---- the use case ----------------------------------------------------------------------------

interface FakeOptions {
  method?: ReauthWindowMethod | null;
  methodFails?: boolean;
  denyFails?: boolean;
  refuse?: ProblemError;
  storeLive?: boolean;
  sessions?: string[];
}

const fakeDeletion = (options: FakeOptions = {}) => {
  const steps: string[] = [];
  const scheduled: unknown[] = [];
  const denied: string[][] = [];
  let committed = 0;
  let kept = 0;
  const tx: MemberDeletionTx = {
    storeSubscriptionLive: () => {
      steps.push('store');
      return Promise.resolve(options.storeLive ?? false);
    },
    schedule: (input) => {
      steps.push('schedule');
      if (options.refuse) return Promise.reject(options.refuse);
      scheduled.push(input);
      return Promise.resolve(DUE);
    },
    liveSessions: () => {
      steps.push('sessions');
      return Promise.resolve(options.sessions ?? [SESSION, OTHER_SESSION]);
    },
    endSessions: (ids) => {
      steps.push(`end:${ids.length}`);
      return Promise.resolve();
    },
    queueNotice: (due) => {
      steps.push(`n20:${due.toISOString()}`);
      return Promise.resolve();
    },
  };
  const store: MemberDeletionStore = {
    async inTransaction(memberId, run) {
      expect(memberId).toBe(MEMBER);
      const out = await run(tx);
      committed += 1;
      return out;
    },
    keep: () => {
      kept += 1;
      return options.refuse ? Promise.reject(options.refuse) : Promise.resolve('restricted');
    },
  };
  const sessions: DeletionSessions = {
    reauthMethod: () =>
      options.methodFails
        ? Promise.reject(new Error('redis down'))
        : Promise.resolve(options.method === undefined ? 'password' : options.method),
    deny: (ids) => {
      denied.push(ids);
      // P-1399: the deny list is written only once the transaction has committed.
      steps.push(`deny:${committed}`);
      return options.denyFails ? Promise.reject(new Error('redis down')) : Promise.resolve();
    },
  };
  const news: [string, string][] = [];
  const { logger, lines } = recordingLogger();
  const deletion = createMemberDeletion({
    store,
    sessions,
    logger,
    statusChanged: (memberId, status) => {
      news.push([memberId, status]);
      return Promise.resolve();
    },
  });
  return {
    deletion,
    steps,
    scheduled,
    denied,
    news,
    lines,
    committed: () => committed,
    kept: () => kept,
  };
};

const ASK = { reasons: ['met' as const, 'cost' as const], reasonNote: NOTE, storyOptIn: true };
const PRINCIPAL = { memberId: MEMBER, sessionId: SESSION, clientKind: 'app' as const };

describe('request and Keep (rules 13–17)', () => {
  test('rule 14: in one transaction, scheduled with the method, sessions revoked, N20 queued; denied after the commit (P-1399)', async () => {
    const f = fakeDeletion({ method: 'email_code', storeLive: true });
    expect(await f.deletion.request(PRINCIPAL, ASK)).toEqual(DUE);
    expect(f.steps).toEqual([
      'store',
      'schedule',
      'sessions',
      'end:2',
      `n20:${DUE.toISOString()}`,
      'deny:1',
    ]);
    expect(f.scheduled).toEqual([
      {
        reasons: ['met', 'cost'],
        note: NOTE,
        storyOptIn: true,
        reauthMethod: 'email_code',
        storeWarned: true,
      },
    ]);
    expect(f.denied).toEqual([[SESSION, OTHER_SESSION]]);
    expect(f.committed()).toBe(1);
    expect(f.news).toEqual([[MEMBER, 'deletion_pending']]);
  });

  test('rule 16: the store warning is set only while a store subscription is live', async () => {
    const f = fakeDeletion({ storeLive: false, sessions: [] });
    await f.deletion.request(PRINCIPAL, ASK);
    expect(f.scheduled[0]).toMatchObject({ storeWarned: false });
    expect(f.steps).toEqual(['store', 'schedule', 'sessions', `n20:${DUE.toISOString()}`]);
  });

  test('rule 13: no window, or a legacy window with no method, is 403 reauth_required; nothing written', async () => {
    for (const method of [null, 'unknown'] as const) {
      const f = fakeDeletion({ method });
      expect((await problemOf(f.deletion.request(PRINCIPAL, ASK))).code).toBe('reauth_required');
      expect(f.steps).toEqual([]);
    }
  });

  test('fail closed: the window cannot be read is 503 with nothing kept', async () => {
    const unread = fakeDeletion({ methodFails: true });
    expect((await problemOf(unread.deletion.request(PRINCIPAL, ASK))).code).toBe(
      'dependency_unavailable',
    );
    expect(unread.steps).toEqual([]);
  });

  test('P-1399: a deny list that cannot be written after the commit is retried and logged; the request stands', async () => {
    const undenied = fakeDeletion({ denyFails: true });
    expect(await undenied.deletion.request(PRINCIPAL, ASK)).toEqual(DUE);
    // Revoked and committed first; then three tries at the deny list.
    expect(undenied.steps).toEqual([
      'store',
      'schedule',
      'sessions',
      'end:2',
      `n20:${DUE.toISOString()}`,
      'deny:1',
      'deny:1',
      'deny:1',
    ]);
    expect(undenied.committed()).toBe(1);
    expect(undenied.news).toEqual([[MEMBER, 'deletion_pending']]);
    expect(JSON.stringify(undenied.lines)).toContain(
      'session deny list not written after a deletion request',
    );
  });

  test('a refused schedule is passed on (409 deletion_state) with nothing else done', async () => {
    const f = fakeDeletion({ refuse: new ProblemError('deletion_state') });
    expect((await problemOf(f.deletion.request(PRINCIPAL, ASK))).code).toBe('deletion_state');
    expect(f.steps).toEqual(['store', 'schedule']);
    expect(f.denied).toEqual([]);
  });

  test('no log line carries the reasons or the note, on success or on failure', async () => {
    for (const options of [{}, { denyFails: true }, { methodFails: true }]) {
      const f = fakeDeletion(options);
      await f.deletion.request(PRINCIPAL, ASK).catch(() => undefined);
      const text = JSON.stringify(f.lines);
      expect(text).not.toContain(NOTE);
      expect(text).not.toContain('Lagos');
      expect(text).not.toContain('"met"');
    }
  });

  test('rule 17: Keep calls the store and announces the status it put back; a refusal is passed on', async () => {
    const f = fakeDeletion();
    await f.deletion.keep(MEMBER);
    expect(f.kept()).toBe(1);
    expect(f.news).toEqual([[MEMBER, 'restricted']]);
    const refused = fakeDeletion({ refuse: new ProblemError('deletion_state') });
    expect((await problemOf(refused.deletion.keep(MEMBER))).code).toBe('deletion_state');
    expect(refused.news).toEqual([]);
  });

  test('a failed announcement is logged and swallowed: the change stands', async () => {
    const { logger, lines } = recordingLogger();
    const deletion = createMemberDeletion({
      store: {
        inTransaction: (_m, run) => run({} as MemberDeletionTx),
        keep: () => Promise.resolve('active'),
      },
      sessions: { reauthMethod: () => Promise.resolve('password'), deny: () => Promise.resolve() },
      logger,
      statusChanged: () => Promise.reject(new Error('redis down')),
    });
    await deletion.keep(MEMBER);
    expect(lines.map((l) => l.level)).toEqual(['warn']);
  });
});

// ---- member routes ---------------------------------------------------------------------------

const memberApp = (
  deletion: MemberDeletion | undefined,
  options: { status?: AccountStatus | (() => AccountStatus); recent?: boolean } = {},
) => {
  const statusNow = () =>
    typeof options.status === 'function' ? options.status() : (options.status ?? 'active');
  const ports: MemberAuthPorts = {
    tokens: {
      verify: (token) =>
        Promise.resolve(
          token === 'good'
            ? { memberId: MEMBER, sessionId: SESSION, clientKind: 'app' as const }
            : null,
        ),
    },
    denyList: { isDenied: () => Promise.resolve(false) },
    recentAuth: { isRecent: () => Promise.resolve(options.recent ?? true) },
    accountStatus: { statusOf: () => Promise.resolve(statusNow()) },
  };
  const { logger, lines } = recordingLogger();
  const app = createRouter().basePath('/v1');
  app.use('*', requestContext(logger));
  app.onError(errorHandler);
  app.notFound(notFoundHandler);
  mountMemberDeletionRoutes(app, {
    guards: createMemberGuards(ports),
    idempotency: createMemoryIdempotencyStore(),
    ...(deletion ? { deletion } : {}),
  });
  const call = (method: string, body?: unknown, key: string | null = crypto.randomUUID()) =>
    app.request('/v1/me/deletion', {
      method,
      headers: {
        authorization: 'Bearer good',
        ...(key ? { 'idempotency-key': key } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return { call, lines };
};

const BODY = { reasons: ['met'], reason_note: NOTE, story_opt_in: true };

describe('POST and DELETE /v1/me/deletion', () => {
  test('POST: 201 with the date; the idempotent replay answers the same and runs once', async () => {
    const f = fakeDeletion();
    const h = memberApp(f.deletion);
    const key = crypto.randomUUID();
    const first = await h.call('POST', BODY, key);
    expect(first.status).toBe(201);
    expect(await first.json()).toEqual({ scheduled_for: DUE.toISOString() });
    const again = await h.call('POST', BODY, key);
    expect(again.status).toBe(201);
    expect(await again.json()).toEqual({ scheduled_for: DUE.toISOString() });
    expect(f.committed()).toBe(1);
    // Only the request line, which names no reason or note.
    expect(JSON.stringify(h.lines)).not.toContain(NOTE);
  });

  test('POST guards: 401 without a token, 403 reauth_required, 400 without an Idempotency-Key, 422 bad body', async () => {
    const f = fakeDeletion();
    const h = memberApp(f.deletion);
    const res = await memberApp(f.deletion, { recent: false }).call('POST', BODY);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ reason: 'reauth_required' });
    const keyless = await h.call('POST', BODY, null);
    expect(keyless.status).toBe(400);
    expect(await keyless.json()).toMatchObject({ reason: 'idempotency_key_required' });
    expect((await h.call('POST', { reasons: ['bored'] })).status).toBe(422);
    expect((await h.call('POST', { confirm: 'DELETE' })).status).toBe(422);
    // `duplicate` is the console's reason (admin_duplicate), never a member's.
    const console_ = await h.call('POST', { reasons: ['duplicate'] });
    expect(console_.status).toBe(422);
    expect(await console_.json()).toMatchObject({ reason: 'validation' });
    expect(f.committed()).toBe(0);
  });

  test('POST: suspended, banned and deletion_pending reach the database (409 deletion_state); a same-key replay from deletion_pending answers the first result', async () => {
    for (const status of ['suspended', 'banned', 'deletion_pending'] as const) {
      const f = fakeDeletion({ refuse: new ProblemError('deletion_state') });
      const res = await memberApp(f.deletion, { status }).call('POST', BODY);
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ reason: 'deletion_state' });
      expect(f.steps).toContain('schedule');
    }
    // The first request makes the account deletion_pending; its resend with the same key is
    // answered from the idempotency store (per member, not per session), the use case not run.
    let status: AccountStatus = 'active';
    const f = fakeDeletion();
    const h = memberApp(f.deletion, { status: () => status });
    const key = crypto.randomUUID();
    expect((await h.call('POST', BODY, key)).status).toBe(201);
    status = 'deletion_pending';
    const replay = await h.call('POST', BODY, key);
    expect(replay.status).toBe(201);
    expect(await replay.json()).toEqual({ scheduled_for: DUE.toISOString() });
    expect(f.committed()).toBe(1);
  });

  test('DELETE: 204 for deletion_pending; nothing scheduled 409 deletion_state; suspended refused by the guard', async () => {
    const f = fakeDeletion();
    expect(
      (await memberApp(f.deletion, { status: 'deletion_pending' }).call('DELETE', undefined, null))
        .status,
    ).toBe(204);
    const none = fakeDeletion({ refuse: new ProblemError('deletion_state') });
    const res = await memberApp(none.deletion, { status: 'active' }).call(
      'DELETE',
      undefined,
      null,
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ reason: 'deletion_state' });
    const held = fakeDeletion();
    const refused = await memberApp(held.deletion, { status: 'suspended' }).call(
      'DELETE',
      undefined,
      null,
    );
    expect(refused.status).toBe(403);
    expect(held.kept()).toBe(0);
  });

  test('unwired, both answer 503 after their guards', async () => {
    const h = memberApp(undefined);
    expect((await h.call('POST', BODY)).status).toBe(503);
    expect(
      (await memberApp(undefined, { status: 'deletion_pending' }).call('DELETE', undefined, null))
        .status,
    ).toBe(503);
  });
});

// ---- admin routes ----------------------------------------------------------------------------

const adminApp = (
  deps: { reads?: AdminDeletionReads; approvals?: Pick<ApprovalEngine, 'request'> },
  options: { held?: string[]; reauth?: boolean } = {},
) => {
  const held = new Set(options.held ?? ['privacy.requests', 'users.erase']);
  const allow: AdminCheck = () => Promise.resolve({ allow: true });
  const scoped: boolean[] = [];
  const ports: AdminAuthPorts = {
    session: (request) =>
      Promise.resolve(
        request.headers.get('cookie') === 'mm_admin=good'
          ? { allow: true, principal: ADMIN }
          : { allow: false, code: 'unauthenticated' },
      ),
    status: allow,
    permission: ({ permission, scoped: isScoped }) => {
      scoped.push(isScoped);
      return Promise.resolve(
        held.has(permission)
          ? { allow: true }
          : { allow: false, code: 'permission', details: { permission } },
      );
    },
    scope: allow,
    ip: allow,
    // P-1042: the reason check is the guard's own (pipeline-ports); these tests cover the routes.
    reason: () => Promise.resolve({ allow: true as const }),
    reauth: ({ permission }) =>
      Promise.resolve(
        options.reauth === false
          ? { allow: false, code: 'reauth_required', details: { permission } }
          : { allow: true },
      ),
  };
  const app = createRouter().basePath('/admin/v1');
  app.use('*', requestContext(recordingLogger().logger));
  app.onError(errorHandler);
  app.notFound(notFoundHandler);
  mountAdminDeletionRoutes(app, {
    guards: createAdminGuards(ports),
    idempotency: createMemoryIdempotencyStore(),
    ...deps,
  });
  const get = (path: string) =>
    app.request(`/admin/v1${path}`, { headers: { cookie: 'mm_admin=good' } });
  const post = (path: string, body: unknown, key: string | null = crypto.randomUUID()) =>
    app.request(`/admin/v1${path}`, {
      method: 'POST',
      headers: {
        cookie: 'mm_admin=good',
        'content-type': 'application/json',
        ...(key ? { 'idempotency-key': key } : {}),
      },
      body: JSON.stringify(body),
    });
  return { get, post, scoped };
};

const PAGE = { items: [], next_cursor: null, prev_cursor: null, has_more: false };
const REASON = 'Duplicate account confirmed by the DPO';

/** The token service as the erase-now executor sees it: records the deny and revoke calls. */
const fakeEraseSessions = (denyFails = false) => {
  const denied: string[][] = [];
  const revoked: unknown[] = [];
  const sessions: EraseNowSessions = {
    deny: (ids) => {
      denied.push(ids);
      return denyFails ? Promise.reject(new Error('redis down')) : Promise.resolve();
    },
    revoke: (_tx, input) => {
      revoked.push(input);
      return Promise.resolve(input.sessionIds);
    },
  };
  return { sessions, denied, revoked };
};
const eraseNowExecutor = createEraseNowExecutor(fakeEraseSessions().sessions);

describe('A36 Deletions and Erase now (rule 20)', () => {
  test('GET /privacy/deletions: the asking admin and the filters; global guard; 403s; unwired 503', async () => {
    const asked: unknown[] = [];
    const reads: AdminDeletionReads = {
      list: (query) => {
        asked.push(query);
        return Promise.resolve(PAGE);
      },
    };
    const h = adminApp({ reads });
    const res = await h.get('/privacy/deletions?status=scheduled&limit=25');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(PAGE);
    expect(asked[0]).toEqual({ adminId: ADMIN.adminId, limit: 25, status: 'scheduled' });
    expect(h.scoped.every((s) => s === false)).toBe(true);
    expect((await h.get('/privacy/deletions?status=gone')).status).toBe(422);
    const none = await adminApp({ reads }, { held: ['users.read'] }).get('/privacy/deletions');
    expect(none.status).toBe(403);
    const stale = await adminApp({ reads }, { reauth: false }).get('/privacy/deletions');
    expect(await stale.json()).toMatchObject({ reason: 'reauth_required' });
    expect((await adminApp({}).get('/privacy/deletions')).status).toBe(503);
  });

  test('POST erase-now: an approval request of privacy.erase_now with the reason; 202', async () => {
    const requests: unknown[] = [];
    const approvals: Pick<ApprovalEngine, 'request'> = {
      request: (actor, input) => {
        requests.push({ adminId: actor.adminId, ...input });
        return Promise.resolve({
          ok: true,
          approvalId: '0190a8a4-0000-7000-8000-00000000ab01',
          expiresAt: DUE,
        });
      },
    };
    const h = adminApp({ approvals });
    const res = await h.post(`/privacy/deletions/${MEMBER.toUpperCase()}/erase-now`, {
      reason: REASON,
    });
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ status: 'pending' });
    expect(requests).toEqual([
      {
        adminId: ADMIN.adminId,
        action: ERASE_NOW_ACTION,
        targetId: MEMBER,
        change: ERASE_NOW_CHANGE,
        reason: REASON,
      },
    ]);
  });

  test('POST erase-now guards: 403 without users.erase, 403 reauth_required, 400 without a key, 422 without a reason; refusals passed on', async () => {
    const approvals: Pick<ApprovalEngine, 'request'> = {
      request: () => Promise.resolve({ ok: false, code: 'illegal_state' } as never),
    };
    const path = `/privacy/deletions/${MEMBER}/erase-now`;
    const none = await adminApp({ approvals }, { held: ['privacy.requests'] }).post(path, {
      reason: REASON,
    });
    expect(none.status).toBe(403);
    expect(await none.json()).toMatchObject({ reason: 'permission' });
    const stale = await adminApp({ approvals }, { reauth: false }).post(path, { reason: REASON });
    expect(await stale.json()).toMatchObject({ reason: 'reauth_required' });
    const h = adminApp({ approvals });
    expect((await h.post(path, { reason: REASON }, null)).status).toBe(400);
    expect((await h.post(path, {})).status).toBe(422);
    const held = await h.post(path, { reason: REASON });
    expect(held.status).toBe(409);
    expect(await held.json()).toMatchObject({ reason: 'illegal_state' });
    expect((await adminApp({}).post(path, { reason: REASON })).status).toBe(503);
  });

  test('the executor: users.erase, the users row, a strict change, registered once', () => {
    expect(eraseNowExecutor).toMatchObject({
      action: 'privacy.erase_now',
      permissionKey: 'users.erase',
      targetType: 'users',
    });
    expect(eraseNowExecutor.parse(ERASE_NOW_CHANGE)).toEqual(ERASE_NOW_CHANGE);
    expect(eraseNowExecutor.parse({ ...ERASE_NOW_CHANGE, extra: 1 })).toBeNull();
    expect(eraseNowExecutor.parse({ status: 'deleted', deletion_scheduled_for: 'now' })).toBeNull();
    const registry = createApprovalRegistry();
    registerPrivacyExecutors(registry, fakeEraseSessions().sessions);
    expect(registry.actions()).toEqual(['privacy.erase_now']);
    expect(() => registerPrivacyExecutors(registry, fakeEraseSessions().sessions)).toThrow();
  });
});

// ---- stores over a recording connection -------------------------------------------------------

type Row = Record<string, unknown>;
const dialect = new PgDialect();

const recordingDatabase = (
  surface: 'member' | 'admin',
  answer: (text: string) => Row[] | Error,
) => {
  const seen: { text: string; params: unknown[] }[] = [];
  const execute = (query: SQL) => {
    const { sql: text, params } = dialect.sqlToQuery(query);
    seen.push({ text, params });
    const out = answer(text);
    return out instanceof Error ? Promise.reject(out) : Promise.resolve(out);
  };
  const db = {
    execute,
    transaction: <T>(fn: (tx: { execute: typeof execute }) => Promise<T>) => fn({ execute }),
  };
  return { database: { db, surface, appEnv: 'local' } as unknown as Database, seen };
};

const sqlError = (code: string) => Object.assign(new Error('refused'), { code });

describe('the stores, as SQL', () => {
  test('the member store: the definer with every argument, the store check, and no direct table write', async () => {
    const revoked: unknown[] = [];
    const { database, seen } = recordingDatabase('member', (text) => {
      if (text.includes('FROM subscriptions')) return [{ live: true }];
      if (text.includes('request_account_deletion')) return [{ due: DUE.toISOString() }];
      if (text.includes('FROM sessions')) return [{ id: SESSION }];
      return [];
    });
    const store = postgresMemberDeletionStore(database, (_tx: Tx, input) => {
      revoked.push(input);
      return Promise.resolve(input.sessionIds);
    });
    const out = await store.inTransaction(MEMBER, async (tx) => ({
      live: await tx.storeSubscriptionLive(),
      due: await tx.schedule({
        reasons: ['met', 'cost'],
        note: NOTE,
        storyOptIn: true,
        reauthMethod: 'password',
        storeWarned: true,
      }),
      sessions: await tx.liveSessions(),
      ended: await tx.endSessions([SESSION]).then(() => tx.endSessions([])),
    }));
    expect(out).toEqual({ live: true, due: DUE, sessions: [SESSION], ended: undefined });
    const call = seen.find((s) => s.text.includes('request_account_deletion'));
    expect(call?.params).toEqual([MEMBER, '{met,cost}', NOTE, true, 'password', true]);
    expect(call?.text).toContain("'member'");
    const store_ = seen.find((s) => s.text.includes('FROM subscriptions'));
    expect(store_?.params).toContain('{app_store,google_play}');
    expect(store_?.params).toContain('{trialing,active,grace,on_hold,paused}');
    for (const { text } of seen) {
      expect(text).not.toMatch(/INSERT INTO account_deletions|UPDATE account_deletions/);
      expect(text).not.toMatch(/UPDATE users|UPDATE profiles/);
    }
    // Rule 14: every session ends as `deletion`, through MOD-03's revocation; none, nothing.
    expect(revoked).toEqual([{ memberId: MEMBER, reason: 'deletion', sessionIds: [SESSION] }]);
    expect(
      seen.some((s) => s.text.includes('FROM sessions') && s.text.includes('FOR UPDATE')),
    ).toBe(true);
  });

  test('the member store: refusals of the definers become 409 deletion_state; others pass', async () => {
    const refusing = (code: string) =>
      postgresMemberDeletionStore(
        recordingDatabase('member', (text) =>
          text.includes('_account_deletion') ? sqlError(code) : [],
        ).database,
        () => Promise.resolve([]),
      );
    expect((await problemOf(refusing('55000').keep(MEMBER))).code).toBe('deletion_state');
    const twice = refusing('23505').inTransaction(MEMBER, (tx) =>
      tx.schedule({
        reasons: [],
        note: null,
        storyOptIn: false,
        reauthMethod: 'password',
        storeWarned: false,
      }),
    );
    expect((await problemOf(twice)).code).toBe('deletion_state');
    await expect(refusing('42501').keep(MEMBER)).rejects.toMatchObject({ code: '42501' });
  });

  test('the admin read: the hold reference only for a holder of privacy.legal_holds', async () => {
    const row = {
      id: '0190a8a4-0000-7000-8000-00000000d001',
      user_id: MEMBER,
      status: 'scheduled',
      source: 'member',
      requested_at: '2026-12-16 10:00:00+00',
      scheduled_for: '2026-12-30 10:00:00+00',
      reminder_sent_at: null,
      cancelled_at: null,
      executed_at: null,
      store_cancel_warned: true,
      web_billing_cancelled_at: null,
      has_legal_hold: true,
      legal_hold_ref: 'LH-007',
      cursor_key: '2026-12-16 10:00:00+00',
    };
    for (const sees of [true, false]) {
      const { database, seen } = recordingDatabase('admin', (text) =>
        text.includes('v_admin_effective_permissions') ? [{ sees }] : [row],
      );
      const page = await createAdminDeletionReads(database).list({
        adminId: ADMIN.adminId,
        limit: 25,
        status: 'scheduled',
      });
      expect(page.items[0]).toMatchObject({ has_legal_hold: true, store_cancel_warned: true });
      if (sees) expect(page.items[0]?.legal_hold_ref).toBe('LH-007');
      else expect(page.items[0]).not.toHaveProperty('legal_hold_ref');
      const list = seen.find((s) => s.text.includes('FROM account_deletions'));
      expect(list?.text.includes('FROM legal_holds')).toBe(sees);
      expect(list?.text).not.toMatch(/reason_note|reasons|story_opt_in/);
      expect(seen[0]?.params).toContain('privacy.legal_holds');
    }
  });
});

// ---- the erase-now executor over a recording transaction ---------------------------------------

const executorTx = (member: Row | null, scheduled: Row | null, sessions: string[] = []) => {
  const { database, seen } = recordingDatabase('admin', (text) => {
    if (text.includes('FROM users WHERE id')) return member ? [member] : [];
    if (text.includes('ended.device_id')) return [];
    if (text.includes('FROM sessions')) return sessions.map((id) => ({ id }));
    if (text.includes('FROM account_deletions')) return scheduled ? [scheduled] : [];
    if (text.includes('INSERT INTO account_deletions')) return [{ id: 'new-row' }];
    if (text.includes('UPDATE account_deletions')) return [{ id: scheduled?.id ?? 'x' }];
    if (text.includes('UPDATE users')) return [{ due: '2026-12-16 12:00:00+00' }];
    return [];
  });
  return { tx: (database as unknown as { db: Tx }).db, seen };
};

const ACTIVE = { status: 'active', deletion_scheduled_for: null, held: false };
const PENDING = {
  status: 'deletion_pending',
  deletion_scheduled_for: '2026-12-30 10:00:00+00',
  held: false,
};
const MEMBER_ROW = {
  id: '0190a8a4-0000-7000-8000-00000000d002',
  source: 'member',
  reauth_method: 'password',
  scheduled_for: '2026-12-30 10:00:00+00',
};
const RUN = {
  approvalId: '0190a8a4-0000-7000-8000-00000000ab02',
  targetId: MEMBER,
  change: ERASE_NOW_CHANGE,
  requestedBy: ADMIN.adminId,
  audit: () => Promise.resolve(),
};

describe('the erase-now executor (rule 20)', () => {
  test('current: the status and date of the locked member; unknown is null', async () => {
    expect(
      await eraseNowExecutor.current(executorTx(PENDING, null).tx, MEMBER, ERASE_NOW_CHANGE),
    ).toEqual({
      status: 'deletion_pending',
      deletion_scheduled_for: '2026-12-30T10:00:00.000Z',
    });
    expect(
      await eraseNowExecutor.current(executorTx(null, null).tx, MEMBER, ERASE_NOW_CHANGE),
    ).toBeNull();
  });

  test('check: a hold (live or pending), an onboarding or erased account, or a pending one with no row is 409 illegal_state', async () => {
    const check = (member: Row, scheduled: Row | null = null) =>
      eraseNowExecutor.check!(executorTx(member, scheduled).tx, MEMBER, ERASE_NOW_CHANGE);
    expect(await check({ ...ACTIVE, held: true })).toMatchObject({ code: 'illegal_state' });
    expect(await check({ ...ACTIVE, status: 'onboarding' })).toMatchObject({
      code: 'illegal_state',
    });
    expect(await check({ ...ACTIVE, status: 'deleted' })).toMatchObject({ code: 'illegal_state' });
    expect(await check(PENDING)).toMatchObject({ code: 'illegal_state' });
    expect(await check(PENDING, MEMBER_ROW)).toBeNull();
    expect(await check(ACTIVE)).toBeNull();
    expect(await check({ ...ACTIVE, status: 'banned' })).toBeNull();
  });

  test('execute: a new admin_erase row due now with the previous status; the member hidden', async () => {
    const { tx, seen } = executorTx(ACTIVE, null);
    const done = await eraseNowExecutor.execute(tx, RUN);
    const insert = seen.find((s) => s.text.includes('INSERT INTO account_deletions'));
    expect(insert?.text).toContain("'admin_erase'");
    // The last parameter is the live-ban check's member (GAP-MOD16-62, P-0797).
    expect(insert?.params).toEqual([MEMBER, ADMIN.adminId, RUN.approvalId, 'active', MEMBER]);
    expect(
      seen.some((s) => s.text.includes('UPDATE profiles') && s.text.includes('NOT is_hidden')),
    ).toBe(true);
    expect(done.after).toMatchObject({ status: 'deletion_pending', deletion_id: 'new-row' });
    expect(done.before).toMatchObject({ status: 'active', deletion_source: null });
  });

  test("execute: a member's scheduled row becomes admin_erase due now, its source and method kept in the audit's before", async () => {
    const { tx, seen } = executorTx(PENDING, MEMBER_ROW);
    const done = await eraseNowExecutor.execute(tx, RUN);
    const update = seen.find((s) => s.text.includes('UPDATE account_deletions'));
    expect(update?.text).toContain(
      "source = 'admin_erase', reauth_method = NULL, scheduled_for = now()",
    );
    expect(seen.some((s) => s.text.includes('INSERT INTO account_deletions'))).toBe(false);
    expect(done.before).toMatchObject({ deletion_source: 'member', reauth_method: 'password' });
    expect(done.after).toMatchObject({ deletion_source: 'admin_erase', reauth_method: null });
  });

  test('execute: every live session is locked and revoked as deletion (rule 14), deny-listed after the commit (P-1399); none, nothing', async () => {
    const f = fakeEraseSessions();
    const { tx, seen } = executorTx(ACTIVE, null, [SESSION, OTHER_SESSION]);
    const done = await createEraseNowExecutor(f.sessions).execute(tx, RUN);
    // Nothing on the deny list inside the transaction; the engine runs afterCommit once committed.
    expect(f.denied).toEqual([]);
    await done.afterCommit?.();
    expect(f.denied).toEqual([[SESSION, OTHER_SESSION]]);
    expect(f.revoked).toEqual([
      { memberId: MEMBER, reason: 'deletion', sessionIds: [SESSION, OTHER_SESSION] },
    ]);
    expect(
      seen.some((s) => s.text.includes('FROM sessions') && s.text.includes('FOR UPDATE')),
    ).toBe(true);
    expect(done.after).toMatchObject({ sessions_revoked: 2 });
    const none = fakeEraseSessions();
    const nothing = await createEraseNowExecutor(none.sessions).execute(
      executorTx(ACTIVE, null).tx,
      RUN,
    );
    await nothing.afterCommit?.();
    expect([none.denied, none.revoked]).toEqual([[], []]);
  });

  test('P-1399: a deny-list failure after the commit is retried and logged; the revoke stands', async () => {
    const f = fakeEraseSessions(true);
    const lines: string[] = [];
    const { tx } = executorTx(ACTIVE, null, [SESSION]);
    const done = await createEraseNowExecutor({
      ...f.sessions,
      logger: { error: (message) => void lines.push(message) },
    }).execute(tx, RUN);
    expect(f.revoked).toEqual([{ memberId: MEMBER, reason: 'deletion', sessionIds: [SESSION] }]);
    await done.afterCommit?.();
    expect(f.denied).toEqual([[SESSION], [SESSION], [SESSION]]);
    expect(lines).toEqual([
      'session deny list not written after an erase-now approval; the database revoke refuses them',
    ]);
  });

  test('execute refuses a held member again, and a member gone', async () => {
    const held = executorTx({ ...ACTIVE, held: true }, null);
    expect((await problemOf(eraseNowExecutor.execute(held.tx, RUN))).code).toBe('illegal_state');
    expect(held.seen.some((s) => s.text.includes('INSERT INTO account_deletions'))).toBe(false);
    expect((await problemOf(eraseNowExecutor.execute(executorTx(null, null).tx, RUN))).code).toBe(
      'not_found',
    );
  });
});
