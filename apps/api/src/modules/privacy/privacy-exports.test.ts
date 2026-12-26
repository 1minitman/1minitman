import type { Database } from '@1minitman/db';
import { describe, expect, test } from 'bun:test';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  createAdminGuards,
  createMemberGuards,
  type AccountStatus,
  type AdminAuthPorts,
  type AdminCheck,
  type MemberAuthPorts,
} from '../../platform/auth';
import { ProblemError } from '../../platform/errors';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../platform/http/problem';
import { createRouter } from '../../platform/http/router';
import { createMemoryIdempotencyStore } from '../../platform/idempotency';
import type { Logger } from '../../platform/logger';
import {
  createMemoryRateLimiter,
  createPolicyStore,
  staticPolicySource,
  type RateLimits,
} from '../../platform/rate-limit';
import { DEFAULT_DOWNLOAD_URL_SECONDS } from '../../platform/storage';
import { ANY_LIVE_STATUS } from '../member-identity/http/account-routes';
import { createMemberExports, type MemberExports } from './application/member-exports';
import type {
  AdminDataExport,
  AdminExportStore,
  LatestExport,
  MemberDataExport,
  MemberExportStore,
} from './application/ports';
import {
  createdStatus,
  downloadRefusal,
  exportRefusal,
  linkDecision,
  secondsUntil,
} from './domain/exports';
import { mountAdminExportRoutes } from './http/admin-export-routes';
import { EXPORT_MEMBER_STATUSES, mountMemberExportRoutes } from './http/member-export-routes';
import { createAdminExportStore } from './infrastructure/admin-export-store';
import { postgresMemberExportStore } from './infrastructure/member-export-store';

// MOD-16-API-03 without a database (P-0627, TRX-411; coordinator rulings of 16 Dec 2026, Q1–Q7):
// the export rules, the use case over a fake store, both route sets behind the real guards, the
// idempotency store and the rate limiter, and the stores' SQL over a recording connection. On
// PostgreSQL: privacy-exports.integration.test.ts and packages/db's change-set-0197.test.ts.

const MEMBER = '0190a8a4-0000-7000-8000-0000000000a1';
const SESSION = '0190a8a4-0000-7000-8000-0000000000a2';
const EXPORT_ID = '0190a8a4-0000-7000-8000-0000000000e1';
const REQUEST_ID = '0190a8a4-0000-7000-8000-0000000000f1';
const ADMIN = { adminId: '0190a8a4-0000-7000-8000-0000000000b1', sessionId: SESSION };
const NOW = new Date('2026-12-16T10:00:00.000Z');
const KEY = 'exports/scan-secret-storage-key.zip';
const SIGNED = 'https://exports.example.test/signed?X-Amz-Signature=deadbeefsignature';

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

const row = (over: Partial<MemberDataExport> = {}): MemberDataExport => ({
  id: EXPORT_ID,
  status: 'requested',
  requested_on: '2026-12-16',
  requested_at: NOW.toISOString(),
  ready_at: null,
  link_expires_at: null,
  downloaded_at: null,
  ...over,
});

const inSeconds = (seconds: number) => new Date(NOW.getTime() + seconds * 1000).toISOString();

// ---- domain ---------------------------------------------------------------------------------

describe('the export rules', () => {
  test('a link lives min(300 s, the seconds left until link_expires_at), never past it', () => {
    const ready = (left: number) => ({
      status: 'ready' as const,
      storageKey: KEY,
      linkExpiresAt: new Date(NOW.getTime() + left * 1000),
    });
    expect(DEFAULT_DOWNLOAD_URL_SECONDS).toBe(300);
    expect(linkDecision(ready(2 * 86_400), NOW, 300)).toEqual({
      ok: true,
      seconds: 300,
      storageKey: KEY,
    });
    expect(linkDecision(ready(120), NOW, 300)).toEqual({ ok: true, seconds: 120, storageKey: KEY });
    expect(linkDecision(ready(1.5), NOW, 300)).toEqual({ ok: true, seconds: 1, storageKey: KEY });
    expect(linkDecision(ready(0.5), NOW, 300)).toEqual({ ok: false, code: 'expired' });
    expect(linkDecision(ready(-60), NOW, 300)).toEqual({ ok: false, code: 'expired' });
  });

  test('not ready is illegal_state; expired is expired', () => {
    for (const status of ['requested', 'building', 'held', 'failed'] as const) {
      expect(linkDecision({ status, storageKey: null, linkExpiresAt: null }, NOW, 300)).toEqual({
        ok: false,
        code: 'illegal_state',
      });
    }
    expect(
      linkDecision({ status: 'ready', storageKey: null, linkExpiresAt: NOW }, NOW, 300),
    ).toEqual({ ok: false, code: 'illegal_state' });
    expect(
      linkDecision({ status: 'expired', storageKey: null, linkExpiresAt: null }, NOW, 300),
    ).toEqual({ ok: false, code: 'expired' });
  });

  test('GAP-MOD16-07 / TRX-063: held only while a web-form or e-mail request has no identity check', () => {
    expect(createdStatus({ source: 'web_form', identityVerifiedAt: null })).toBe('held');
    expect(createdStatus({ source: 'email', identityVerifiedAt: null })).toBe('held');
    expect(createdStatus({ source: 'web_form', identityVerifiedAt: NOW })).toBe('requested');
    expect(createdStatus({ source: 'app', identityVerifiedAt: null })).toBe('requested');
    expect(createdStatus({ source: 'admin', identityVerifiedAt: null })).toBe('requested');
  });

  test('ruling Q3: only an open access or export request naming a member has an export', () => {
    const open = { userId: MEMBER, status: 'open' };
    expect(exportRefusal({ ...open, kind: 'access' })).toBeNull();
    expect(exportRefusal({ ...open, kind: 'export', status: 'in_progress' })).toBeNull();
    expect(exportRefusal({ ...open, kind: 'export', userId: null })).not.toBeNull();
    for (const kind of ['rectify', 'erase_account', 'erase_sensitive', 'object']) {
      expect(exportRefusal({ ...open, kind })).not.toBeNull();
    }
    // Coordinator ruling, 16 Dec 2026: a closed (`completed`) or `rejected` request has none;
    // nor, from 0220 (P-0758, GAP-MOD16-45), a `withdrawn` one.
    for (const status of ['completed', 'rejected', 'withdrawn']) {
      expect(exportRefusal({ ...open, kind: 'access', status })).toBe('The request is closed.');
    }
  });

  test('the next allowed time in whole seconds; the definer’s refusals as problems', () => {
    expect(secondsUntil(new Date(NOW.getTime() + 1500), NOW)).toBe(2);
    expect(secondsUntil(NOW, NOW)).toBe(1);
    expect(downloadRefusal({ code: '55000', hint: 'expired' })).toBe('expired');
    expect(downloadRefusal({ cause: { code: '55000', hint: 'not_ready' } })).toBe('illegal_state');
    expect(downloadRefusal({ code: 'P0002' })).toBe('not_found');
    expect(downloadRefusal({ code: '42501' })).toBeNull();
    expect(downloadRefusal(new Error('boom'))).toBeNull();
  });

  test('TRX-005: every live status may export, the same list as the account routes', () => {
    expect([...EXPORT_MEMBER_STATUSES]).toEqual([...ANY_LIVE_STATUS]);
    expect(EXPORT_MEMBER_STATUSES).toContain('suspended');
    expect(EXPORT_MEMBER_STATUSES).toContain('banned');
    expect(EXPORT_MEMBER_STATUSES).not.toContain('deleted');
  });
});

// ---- use case -------------------------------------------------------------------------------

const fakeStore = (
  options: {
    request?: { created: MemberDataExport } | { nextAllowedAt: Date };
    latest?: LatestExport | null;
    refuse?: unknown;
  } = {},
) => {
  const recorded: string[] = [];
  const store: MemberExportStore = {
    request: () => Promise.resolve(options.request ?? { created: row() }),
    latest: () =>
      Promise.resolve(options.latest === undefined ? null : (options.latest?.row ?? null)),
    downloadLatest: <T>(memberId: string, decide: (latest: LatestExport) => T) => {
      if (!options.latest) return Promise.resolve(null);
      const value = decide(options.latest);
      if (options.refuse) {
        const code = downloadRefusal(options.refuse);
        return Promise.reject(code ? new ProblemError(code) : (options.refuse as Error));
      }
      recorded.push(memberId);
      return Promise.resolve(value);
    },
  };
  return { store, recorded };
};

const readyLatest = (leftSeconds: number): LatestExport => ({
  row: row({
    status: 'ready',
    ready_at: NOW.toISOString(),
    link_expires_at: inSeconds(leftSeconds),
  }),
  storageKey: KEY,
});

const signer = () => {
  const signed: { key: string; seconds: number }[] = [];
  const sign = (key: string, seconds: number) => {
    signed.push({ key, seconds });
    return { url: SIGNED };
  };
  return { sign, signed };
};

describe('the member export use case (rule 11, ruling Q1)', () => {
  test('a request answers the new row; a second the same day is 429 until the next day', async () => {
    const made = createMemberExports({
      store: fakeStore().store,
      sign: null,
      linkSeconds: 300,
      now: () => NOW,
    });
    expect(await made.request(MEMBER)).toEqual(row());
    const limited = createMemberExports({
      store: fakeStore({ request: { nextAllowedAt: new Date('2026-12-17T00:00:00.000Z') } }).store,
      sign: null,
      linkSeconds: 300,
      now: () => NOW,
    });
    const problem = await problemOf(limited.request(MEMBER));
    expect(problem.code).toBe('rate_limited');
    expect(problem.details).toEqual({ retry_after_seconds: 14 * 3600 });
  });

  test('the latest row, or 404', async () => {
    const none = createMemberExports({
      store: fakeStore().store,
      sign: null,
      linkSeconds: 300,
      now: () => NOW,
    });
    expect((await problemOf(none.latest(MEMBER))).code).toBe('not_found');
    const some = createMemberExports({
      store: fakeStore({ latest: readyLatest(60) }).store,
      sign: null,
      linkSeconds: 300,
    });
    expect((await some.latest(MEMBER)).status).toBe('ready');
  });

  test('the link lives storage.download_url_seconds, read on every link (P-0993)', async () => {
    const s = signer();
    let setting = 120;
    const exports = createMemberExports({
      store: fakeStore({ latest: readyLatest(2 * 86_400) }).store,
      sign: s.sign,
      linkSeconds: () => Promise.resolve(setting),
      now: () => NOW,
    });
    expect((await exports.downloadLink(MEMBER)).expires_at).toBe(inSeconds(120));
    setting = 60;
    expect((await exports.downloadLink(MEMBER)).expires_at).toBe(inSeconds(60));
    expect(s.signed.map((x) => x.seconds)).toEqual([120, 60]);
  });

  test('the link: signed for min(300, left) and recorded; refusals record nothing', async () => {
    const s = signer();
    const f = fakeStore({ latest: readyLatest(2 * 86_400) });
    const exports = createMemberExports({
      store: f.store,
      sign: s.sign,
      linkSeconds: DEFAULT_DOWNLOAD_URL_SECONDS,
      now: () => NOW,
    });
    expect(await exports.downloadLink(MEMBER)).toEqual({ url: SIGNED, expires_at: inSeconds(300) });
    expect(s.signed).toEqual([{ key: KEY, seconds: 300 }]);
    expect(f.recorded).toEqual([MEMBER]);

    const short = signer();
    const near = createMemberExports({
      store: fakeStore({ latest: readyLatest(42) }).store,
      sign: short.sign,
      linkSeconds: 300,
      now: () => NOW,
    });
    expect((await near.downloadLink(MEMBER)).expires_at).toBe(inSeconds(42));
    expect(short.signed[0]!.seconds).toBe(42);

    const cases: [LatestExport | null, ProblemError['code']][] = [
      [null, 'not_found'],
      [{ row: row(), storageKey: null }, 'illegal_state'],
      [{ row: row({ status: 'expired' }), storageKey: null }, 'expired'],
      [readyLatest(-5), 'expired'],
    ];
    for (const [latest, code] of cases) {
      const g = fakeStore({ latest });
      const e = createMemberExports({
        store: g.store,
        sign: s.sign,
        linkSeconds: 300,
        now: () => NOW,
      });
      expect((await problemOf(e.downloadLink(MEMBER))).code).toBe(code);
      expect(g.recorded).toEqual([]);
    }
    // The definer refuses between the read and the stamp (a purge ran): the same answers.
    const raced = fakeStore({
      latest: readyLatest(60),
      refuse: { code: '55000', hint: 'expired' },
    });
    const r = createMemberExports({
      store: raced.store,
      sign: s.sign,
      linkSeconds: 300,
      now: () => NOW,
    });
    expect((await problemOf(r.downloadLink(MEMBER))).code).toBe('expired');
  });

  test('no object storage: 503 before anything is read', async () => {
    let read = false;
    const store: MemberExportStore = {
      ...fakeStore().store,
      downloadLatest: () => {
        read = true;
        return Promise.resolve(null);
      },
    };
    const exports = createMemberExports({ store, sign: null, linkSeconds: 300 });
    expect((await problemOf(exports.downloadLink(MEMBER))).code).toBe('dependency_unavailable');
    expect(read).toBe(false);
  });
});

// ---- member routes --------------------------------------------------------------------------

const EXPORT_POLICY = {
  key: 'export.user',
  scope: 'account' as const,
  maxRequests: 1,
  windowSeconds: 86_400,
  lockoutSeconds: null,
  algorithm: 'sliding_window' as const,
  isActive: true,
};

const memberApp = async (
  exports: MemberExports | undefined,
  options: { status?: AccountStatus | null; recent?: boolean; limit?: boolean } = {},
) => {
  const { logger, lines } = recordingLogger();
  const ports: MemberAuthPorts = {
    tokens: {
      verify: (token) =>
        Promise.resolve(
          token === 'good' ? { memberId: MEMBER, sessionId: SESSION, clientKind: 'app' } : null,
        ),
    },
    denyList: { isDenied: () => Promise.resolve(false) },
    recentAuth: { isRecent: () => Promise.resolve(options.recent ?? true) },
    accountStatus: {
      statusOf: () => Promise.resolve(options.status === undefined ? 'active' : options.status),
    },
  };
  const policies = createPolicyStore(staticPolicySource(options.limit ? [EXPORT_POLICY] : []));
  await policies.reload();
  const rateLimits: RateLimits = { policies, limiter: createMemoryRateLimiter() };
  const app = createRouter().basePath('/v1');
  app.use('*', requestContext(logger));
  app.onError(errorHandler);
  app.notFound(notFoundHandler);
  mountMemberExportRoutes(app, {
    guards: createMemberGuards(ports),
    rateLimits,
    idempotency: createMemoryIdempotencyStore(),
    ...(exports ? { exports } : {}),
  });
  const call = (method: string, path: string, key: string | null = crypto.randomUUID()) =>
    app.request(`/v1${path}`, {
      method,
      headers: {
        authorization: 'Bearer good',
        'cf-connecting-ip': '192.0.2.44',
        ...(key ? { 'idempotency-key': key } : {}),
      },
    });
  return { call, lines };
};

describe('member routes', () => {
  test('POST /me/export: re-auth required (403), then 202 with the public fields only', async () => {
    const f = fakeStore();
    const exports = createMemberExports({ store: f.store, sign: null, linkSeconds: 300 });
    const stale = await (await memberApp(exports, { recent: false })).call('POST', '/me/export');
    expect(stale.status).toBe(403);
    expect(await stale.json()).toMatchObject({ reason: 'reauth_required' });
    const res = await (await memberApp(exports)).call('POST', '/me/export');
    expect(res.status).toBe(202);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual(row());
    expect(Object.keys(body)).not.toContain('storage_key');
  });

  test('POST /me/export needs an Idempotency-Key; a replay answers the first 202 and files nothing more', async () => {
    let filed = 0;
    const store: MemberExportStore = {
      ...fakeStore().store,
      request: () => {
        filed += 1;
        return Promise.resolve({ created: row() });
      },
    };
    const h = await memberApp(createMemberExports({ store, sign: null, linkSeconds: 300 }), {
      limit: true,
    });
    const missing = await h.call('POST', '/me/export', null);
    expect(missing.status).toBe(400);
    expect(await missing.json()).toMatchObject({ reason: 'idempotency_key_required' });
    const key = crypto.randomUUID();
    const first = await h.call('POST', '/me/export', key);
    const again = await h.call('POST', '/me/export', key);
    expect(first.status).toBe(202);
    expect(again.status).toBe(202);
    expect(await again.json()).toEqual(row());
    expect(filed).toBe(1);
    // A new key the same day: `export.user` (1 a day) answers 429 before the handler runs.
    const limited = await h.call('POST', '/me/export');
    expect(limited.status).toBe(429);
    expect(await limited.json()).toMatchObject({ reason: 'rate_limited' });
    expect(filed).toBe(1);
  });

  test('a second request the same day (the UNIQUE day) is 429 with the next allowed time', async () => {
    const store = fakeStore({
      request: { nextAllowedAt: new Date(Date.now() + 3_600_000) },
    }).store;
    const res = await (
      await memberApp(createMemberExports({ store, sign: null, linkSeconds: 300 }))
    ).call('POST', '/me/export');
    expect(res.status).toBe(429);
    const body = (await res.json()) as { reason: string; retry_after_seconds: number };
    expect(body.reason).toBe('rate_limited');
    expect(body.retry_after_seconds).toBeGreaterThan(3590);
    expect(body.retry_after_seconds).toBeLessThanOrEqual(3600);
    expect(res.headers.get('retry-after')).toBe(String(body.retry_after_seconds));
  });

  test('TRX-005: suspended, banned and deletion-pending members may export; a deleted one is signed out', async () => {
    const exports = createMemberExports({
      store: fakeStore({ latest: readyLatest(60) }).store,
      sign: null,
      linkSeconds: 300,
      now: () => NOW,
    });
    for (const status of ['suspended', 'banned', 'deletion_pending', 'onboarding'] as const) {
      const h = await memberApp(exports, { status });
      expect((await h.call('GET', '/me/export')).status).toBe(200);
      expect((await h.call('POST', '/me/export')).status).toBe(202);
    }
    expect(
      (await (await memberApp(exports, { status: 'deleted' })).call('GET', '/me/export')).status,
    ).toBe(401);
    expect(
      (await (await memberApp(exports, { status: null })).call('GET', '/me/export')).status,
    ).toBe(401);
  });

  test('GET /me/export: the latest row (no storage key), or 404', async () => {
    const some = await memberApp(
      createMemberExports({
        store: fakeStore({ latest: readyLatest(60) }).store,
        sign: null,
        linkSeconds: 300,
        now: () => NOW,
      }),
    );
    const res = await some.call('GET', '/me/export', null);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(KEY);
    expect(text).not.toContain('storage_key');
    const none = await memberApp(
      createMemberExports({ store: fakeStore().store, sign: null, linkSeconds: 300 }),
    );
    expect((await none.call('GET', '/me/export', null)).status).toBe(404);
  });

  test('POST /me/export/download-link: re-auth, no Idempotency-Key, a fresh link per call with no-store; the URL is never logged', async () => {
    const s = signer();
    const exports = createMemberExports({
      store: fakeStore({ latest: readyLatest(2 * 86_400) }).store,
      sign: s.sign,
      linkSeconds: 300,
      now: () => NOW,
    });
    expect(
      (await (await memberApp(exports, { recent: false })).call('POST', '/me/export/download-link'))
        .status,
    ).toBe(403);
    const h = await memberApp(exports);
    // Coordinator ruling, 16 Dec 2026: the route takes no key; a sent one is ignored.
    const res = await h.call('POST', '/me/export/download-link', null);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await res.json()) as { url: string; expires_at: string };
    expect(body.url).toBe(SIGNED);
    expect(Object.keys(body).sort()).toEqual(['expires_at', 'url']);
    // Each call mints its own link (the same header twice is not a replay).
    const key = crypto.randomUUID();
    expect((await h.call('POST', '/me/export/download-link', key)).status).toBe(200);
    expect((await h.call('POST', '/me/export/download-link', key)).status).toBe(200);
    expect(s.signed).toHaveLength(3);
    // The link is a bearer credential: not in any log line.
    const logged = JSON.stringify(h.lines);
    expect(logged).not.toContain('X-Amz-Signature');
    expect(logged).not.toContain(KEY);
  });

  test('POST /me/export/download-link refusals: 409 not ready, 410 expired, 404 none, 503 no storage', async () => {
    const s = signer();
    const cases: [LatestExport | null, number][] = [
      [{ row: row({ status: 'building' }), storageKey: null }, 409],
      [{ row: row({ status: 'expired' }), storageKey: null }, 410],
      [readyLatest(-1), 410],
      [null, 404],
    ];
    for (const [latest, status] of cases) {
      const h = await memberApp(
        createMemberExports({
          store: fakeStore({ latest }).store,
          sign: s.sign,
          linkSeconds: 300,
          now: () => NOW,
        }),
      );
      expect((await h.call('POST', '/me/export/download-link')).status).toBe(status);
    }
    const off = await memberApp(
      createMemberExports({
        store: fakeStore({ latest: readyLatest(60) }).store,
        sign: null,
        linkSeconds: 300,
      }),
    );
    expect((await off.call('POST', '/me/export/download-link')).status).toBe(503);
    expect(s.signed).toEqual([]);
  });

  test('unwired, the three routes answer 503 after their guards', async () => {
    const h = await memberApp(undefined);
    expect((await h.call('GET', '/me/export', null)).status).toBe(503);
    expect((await h.call('POST', '/me/export')).status).toBe(503);
    expect((await h.call('POST', '/me/export/download-link')).status).toBe(503);
    const stale = await memberApp(undefined, { recent: false });
    expect((await stale.call('POST', '/me/export')).status).toBe(403);
  });
});

// ---- admin routes ---------------------------------------------------------------------------

const adminRow = (over: Partial<AdminDataExport> = {}): AdminDataExport => ({
  id: EXPORT_ID,
  user_id: MEMBER,
  status: 'requested',
  requested_on: '2026-12-16',
  requested_at: NOW.toISOString(),
  ready_at: null,
  bytes: null,
  link_expires_at: null,
  downloaded_at: null,
  error: null,
  privacy_request_id: REQUEST_ID,
  privacy_request_ref: 'PR-12',
  ...over,
});

const adminApp = (
  store: AdminExportStore | undefined,
  options: { held?: string[]; reauth?: boolean } = {},
) => {
  const held = new Set(options.held ?? ['privacy.requests']);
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
  mountAdminExportRoutes(app, {
    guards: createAdminGuards(ports),
    idempotency: createMemoryIdempotencyStore(),
    ...(store ? { store } : {}),
  });
  const call = (
    method: string,
    path: string,
    body?: unknown,
    key: string | null = crypto.randomUUID(),
  ) =>
    app.request(`/admin/v1${path}`, {
      method,
      headers: {
        cookie: 'mm_admin=good',
        ...(key ? { 'idempotency-key': key } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return { call, scoped };
};

const REASON = { reason: 'DSAR from the web form, PR-12' };

describe('A36 Exports routes', () => {
  test('GET /privacy/exports passes the status filter and page; global guard; no storage key', async () => {
    const asked: unknown[] = [];
    const store: AdminExportStore = {
      list: (query) => {
        asked.push(query);
        return Promise.resolve({
          items: [adminRow({ status: 'ready', bytes: '1024' })],
          next_cursor: null,
          prev_cursor: null,
          has_more: false,
        });
      },
      createForRequest: () => Promise.reject(new Error('not used')),
      retry: () => Promise.reject(new Error('not used')),
    };
    const h = adminApp(store);
    const res = await h.call('GET', '/privacy/exports?status=ready&limit=25', undefined, null);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('storage_key');
    expect(asked[0]).toEqual({ limit: 25, status: 'ready' });
    await h.call('GET', '/privacy/exports?cursor=abc', undefined, null);
    expect(asked[1]).toEqual({ limit: 50, cursor: 'abc' });
    expect(h.scoped.every((s) => s === false)).toBe(true);
    expect((await h.call('GET', '/privacy/exports?status=gone', undefined, null)).status).toBe(422);
  });

  test('create: 201 new, 200 today’s row linked; 404 and 409 from the store; reason and key required', async () => {
    const outcomes = [
      { ok: true as const, created: true, value: adminRow({ status: 'held' }) },
      { ok: true as const, created: false, value: adminRow() },
      { ok: false as const, code: 'not_found' as const },
      { ok: false as const, code: 'illegal_state' as const, detail: 'No member account.' },
    ];
    const asked: unknown[] = [];
    const store: AdminExportStore = {
      list: () => Promise.reject(new Error('not used')),
      createForRequest: (context, id) => {
        asked.push({ id, reason: (context as { reason?: string }).reason });
        return Promise.resolve(outcomes.shift()!);
      },
      retry: () => Promise.reject(new Error('not used')),
    };
    const h = adminApp(store);
    const path = `/privacy/requests/${REQUEST_ID.toUpperCase()}/export`;
    expect((await h.call('POST', path, REASON)).status).toBe(201);
    expect((await h.call('POST', path, REASON)).status).toBe(200);
    expect((await h.call('POST', path, REASON)).status).toBe(404);
    const refused = await h.call('POST', path, REASON);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      reason: 'illegal_state',
      detail: 'No member account.',
    });
    expect(asked[0]).toEqual({ id: REQUEST_ID, reason: REASON.reason });
    expect((await h.call('POST', path, {})).status).toBe(422);
    expect((await h.call('POST', path, REASON, null)).status).toBe(400);
    expect(asked).toHaveLength(4);
  });

  test('retry: 200 from failed, 409 otherwise', async () => {
    const outcomes = [
      { ok: true as const, created: false, value: adminRow() },
      { ok: false as const, code: 'illegal_state' as const },
    ];
    const store: AdminExportStore = {
      list: () => Promise.reject(new Error('not used')),
      createForRequest: () => Promise.reject(new Error('not used')),
      retry: () => Promise.resolve(outcomes.shift()!),
    };
    const h = adminApp(store);
    expect((await h.call('POST', `/privacy/exports/${EXPORT_ID}/retry`, REASON)).status).toBe(200);
    expect((await h.call('POST', `/privacy/exports/${EXPORT_ID}/retry`, REASON)).status).toBe(409);
  });

  test('without privacy.requests 403; without a fresh step-up 403 reauth_required; unwired 503', async () => {
    const none = adminApp(undefined, { held: ['users.read'] });
    const refused = await none.call('GET', '/privacy/exports', undefined, null);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ reason: 'permission' });
    expect((await none.call('POST', `/privacy/exports/${EXPORT_ID}/retry`, REASON)).status).toBe(
      403,
    );
    const stale = adminApp(undefined, { reauth: false });
    const asked = await stale.call('POST', `/privacy/requests/${REQUEST_ID}/export`, REASON);
    expect(asked.status).toBe(403);
    expect(await asked.json()).toMatchObject({ reason: 'reauth_required' });
    expect(
      (await adminApp(undefined).call('GET', '/privacy/exports', undefined, null)).status,
    ).toBe(503);
  });
});

// ---- stores over a recording connection ------------------------------------------------------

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

const STORED = {
  id: EXPORT_ID,
  status: 'ready' as const,
  requested_on: '2026-12-16',
  requested_at: '2026-12-16 09:00:00+00',
  ready_at: '2026-12-16 09:30:00+00',
  link_expires_at: '2026-12-23 09:30:00+00',
  downloaded_at: null,
};

describe('the stores, as SQL', () => {
  test('member request: one INSERT of the member’s own id, no conflict error, never the key', async () => {
    const made = recordingDatabase('member', (text) =>
      text.includes('INSERT INTO data_export_requests') ? [STORED] : [],
    );
    const result = await postgresMemberExportStore(made.database).request(MEMBER);
    expect(result).toEqual({
      created: {
        ...STORED,
        requested_at: '2026-12-16T09:00:00.000Z',
        ready_at: '2026-12-16T09:30:00.000Z',
        link_expires_at: '2026-12-23T09:30:00.000Z',
      },
    });
    const insert = made.seen.find((q) => q.text.includes('INSERT INTO data_export_requests'))!;
    expect(insert.text).toContain('ON CONFLICT (user_id, requested_on) DO NOTHING');
    expect(insert.text).not.toContain('storage_key');
    expect(insert.params).toContain(MEMBER);

    const day = recordingDatabase('member', (text) =>
      text.includes('next_at') ? [{ next_at: '2026-12-17 00:00:00+00' }] : [],
    );
    expect(await postgresMemberExportStore(day.database).request(MEMBER)).toEqual({
      nextAllowedAt: new Date('2026-12-17T00:00:00.000Z'),
    });
  });

  test('member latest never selects the key; the link read does, then stamps through the definer', async () => {
    const read = recordingDatabase('member', (text) =>
      text.includes('FROM data_export_requests') ? [STORED] : [],
    );
    const store = postgresMemberExportStore(read.database);
    expect((await store.latest(MEMBER))?.status).toBe('ready');
    expect(read.seen.at(-1)!.text).not.toContain('storage_key');

    const link = recordingDatabase('member', (text) =>
      text.includes('FROM data_export_requests') ? [{ ...STORED, storage_key: KEY }] : [],
    );
    const seenKey: (string | null)[] = [];
    await postgresMemberExportStore(link.database).downloadLatest(MEMBER, (latest) => {
      seenKey.push(latest.storageKey);
      expect(Object.keys(latest.row)).not.toContain('storage_key');
      return 'signed';
    });
    expect(seenKey).toEqual([KEY]);
    const stamp = link.seen.at(-1)!;
    expect(stamp.text).toContain('record_export_download');
    expect(stamp.params).toEqual([MEMBER, EXPORT_ID]);

    const refused = recordingDatabase('member', (text) => {
      if (text.includes('record_export_download')) {
        return Object.assign(new Error('expired'), { code: '55000', hint: 'expired' });
      }
      return text.includes('FROM data_export_requests') ? [{ ...STORED, storage_key: KEY }] : [];
    });
    const problem = await problemOf(
      postgresMemberExportStore(refused.database).downloadLatest(MEMBER, () => 'signed'),
    );
    expect(problem.code).toBe('expired');
  });

  test('the admin list: the status filter, the request’s reference, never the storage key', async () => {
    const list = recordingDatabase('admin', (text) =>
      text.includes('FROM data_export_requests')
        ? [
            {
              ...STORED,
              user_id: MEMBER,
              bytes: '2048',
              error: null,
              privacy_request_id: REQUEST_ID,
              privacy_request_ref: 'PR-12',
              cursor_key: '2026-12-16T09:00:00.000000Z',
            },
          ]
        : [],
    );
    const page = await createAdminExportStore(list.database).list({ limit: 25, status: 'ready' });
    expect(page.items[0]).toMatchObject({ bytes: '2048', privacy_request_ref: 'PR-12' });
    const q = list.seen.at(-1)!;
    expect(q.text).not.toContain('storage_key');
    expect(q.text).toContain('privacy_requests.public_ref');
    expect(q.params).toContain('ready');
  });
});

/** An admin connection that records SQL and audit inserts (a system context: no permission read). */
const auditedDatabase = (answer: (text: string) => Row[]) => {
  const seen: string[] = [];
  const audits: Record<string, unknown>[] = [];
  const execute = (query: SQL) => {
    const { sql: text } = dialect.sqlToQuery(query);
    seen.push(text);
    return Promise.resolve(answer(text));
  };
  const insert = () => ({
    values: (values: Record<string, unknown>) => ({
      returning: () => {
        audits.push(values);
        return Promise.resolve([{ id: audits.length, createdAt: NOW, chainSeq: null }]);
      },
    }),
  });
  const tx = { execute, insert };
  const db = { execute, transaction: <T>(fn: (t: typeof tx) => Promise<T>) => fn(tx) };
  return {
    database: { db, surface: 'admin', appEnv: 'local' } as unknown as Database,
    seen,
    audits,
  };
};

const SYSTEM = { actorKind: 'system' as const, reason: 'scan' };
const EXPORT_ROW = {
  ...STORED,
  status: 'held',
  user_id: MEMBER,
  bytes: null,
  error: null,
  privacy_request_id: REQUEST_ID,
  privacy_request_ref: 'PR-12',
};

describe('the admin writes, as SQL', () => {
  const request = (over: Row = {}) => ({
    id: REQUEST_ID,
    user_id: MEMBER,
    kind: 'export',
    source: 'web_form',
    status: 'open',
    identity_verified_at: null,
    ...over,
  });

  test('create: a held export for an unverified web-form request, audited; no legal hold read', async () => {
    const d = auditedDatabase((text) => {
      if (text.includes('FROM privacy_requests WHERE')) return [request()];
      if (text.includes('INSERT INTO data_export_requests')) return [{ id: EXPORT_ID }];
      if (text.includes('FROM data_export_requests')) return [EXPORT_ROW];
      return [];
    });
    const result = await createAdminExportStore(d.database).createForRequest(SYSTEM, REQUEST_ID);
    expect(result).toMatchObject({ ok: true, created: true, value: { status: 'held' } });
    const insert = d.seen.find((t) => t.includes('INSERT INTO data_export_requests'))!;
    expect(insert).toContain('ON CONFLICT (user_id, requested_on) DO NOTHING');
    expect(d.seen.join('\n')).not.toContain('legal_hold');
    expect(d.seen.join('\n')).not.toContain('storage_key');
    expect(d.audits).toHaveLength(1);
    expect(d.audits[0]).toMatchObject({
      action: 'privacy.export.create',
      targetType: 'data_export_requests',
      targetId: EXPORT_ID,
    });
  });

  test('create: today’s row is linked (Q4); one serving another request is 409', async () => {
    const linkTo = (linked: string | null) =>
      auditedDatabase((text) => {
        if (text.includes('FROM privacy_requests WHERE')) return [request({ source: 'app' })];
        if (text.includes('INSERT INTO data_export_requests')) return [];
        if (text.includes('requested_on = CURRENT_DATE')) {
          return [{ id: EXPORT_ID, status: 'requested', privacy_request_id: linked }];
        }
        if (text.includes('FROM data_export_requests'))
          return [{ ...EXPORT_ROW, status: 'requested' }];
        return [];
      });
    const free = linkTo(null);
    expect(
      await createAdminExportStore(free.database).createForRequest(SYSTEM, REQUEST_ID),
    ).toMatchObject({ ok: true, created: false });
    expect(
      free.seen.some((t) => t.includes('UPDATE data_export_requests SET privacy_request_id')),
    ).toBe(true);
    expect(free.audits[0]).toMatchObject({ action: 'privacy.export.create' });
    const taken = linkTo('0190a8a4-0000-7000-8000-0000000000f9');
    expect(
      await createAdminExportStore(taken.database).createForRequest(SYSTEM, REQUEST_ID),
    ).toMatchObject({ ok: false, code: 'illegal_state' });
    expect(taken.audits).toEqual([]);
  });

  test('create refusals: unknown 404; another kind, no member, or a completed or rejected request 409; nothing written', async () => {
    for (const [found, code] of [
      [[], 'not_found'],
      [[request({ kind: 'rectify' })], 'illegal_state'],
      [[request({ user_id: null })], 'illegal_state'],
      [[request({ status: 'completed' })], 'illegal_state'],
      [[request({ status: 'rejected' })], 'illegal_state'],
    ] as const) {
      const d = auditedDatabase((text) =>
        text.includes('FROM privacy_requests WHERE') ? [...found] : [],
      );
      expect(
        await createAdminExportStore(d.database).createForRequest(SYSTEM, REQUEST_ID),
      ).toMatchObject({ ok: false, code });
      expect(d.seen.some((t) => t.includes('INSERT INTO data_export_requests'))).toBe(false);
      expect(d.audits).toEqual([]);
    }
  });

  test('retry: failed → requested with the error cleared, audited; any other state 409; unknown 404', async () => {
    const retryOn = (status: string | null) =>
      auditedDatabase((text) => {
        if (text.includes('SELECT status::text AS status, error')) {
          return status ? [{ status, error: 'zip failed' }] : [];
        }
        if (text.includes('FROM data_export_requests'))
          return [{ ...EXPORT_ROW, status: 'requested' }];
        return [];
      });
    const failed = retryOn('failed');
    expect(await createAdminExportStore(failed.database).retry(SYSTEM, EXPORT_ID)).toMatchObject({
      ok: true,
      value: { status: 'requested' },
    });
    expect(failed.seen.some((t) => t.includes("SET status = 'requested', error = NULL"))).toBe(
      true,
    );
    expect(failed.audits[0]).toMatchObject({ action: 'privacy.export.retry' });
    for (const [status, code] of [
      ['ready', 'illegal_state'],
      ['requested', 'illegal_state'],
      [null, 'not_found'],
    ] as const) {
      const d = retryOn(status);
      expect(await createAdminExportStore(d.database).retry(SYSTEM, EXPORT_ID)).toMatchObject({
        ok: false,
        code,
      });
      expect(d.audits).toEqual([]);
    }
  });
});
