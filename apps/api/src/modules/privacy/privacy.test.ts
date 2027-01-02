import type { Database } from '@1minitman/db';
import { describe, expect, test } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import {
  createAdminGuards,
  createMemberGuards,
  type AdminAuthPorts,
  type AccountStatus,
  type AdminCheck,
  type MemberAuthPorts,
} from '../../platform/auth';
import { ProblemError } from '../../platform/errors';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../platform/http/problem';
import { createRouter } from '../../platform/http/router';
import type { Logger } from '../../platform/logger';
import {
  createMemberConsents,
  privacyVersionFrom,
  type MemberConsents,
} from './application/member-consents';
import type {
  AdminConsentReads,
  MemberConsentStore,
  MemberConsentTx,
  SensitiveConsentRow,
} from './application/ports';
import {
  askedSwitches,
  isSensitiveKind,
  slaDays,
  switchStep,
  type ConsentAction,
} from './domain/consents';
import { mountAdminConsentRoutes } from './http/admin-consent-routes';
import { mountMemberConsentRoutes } from './http/member-consent-routes';
import { createAdminConsentReads } from './infrastructure/admin-consent-store';
import { postgresMemberConsentStore } from './infrastructure/member-consent-store';

// MOD-16-API-02 without a database: the switch rules, the use case over a fake store, both route
// sets behind the real guards, and the two stores' SQL over a recording connection. Rules 9 and 10
// on PostgreSQL are in privacy-consents.integration.test.ts.

const MEMBER = '0190a8a4-0000-7000-8000-0000000000a1';
const SESSION = '0190a8a4-0000-7000-8000-0000000000a2';
const ADMIN = { adminId: '0190a8a4-0000-7000-8000-0000000000b1', sessionId: SESSION };
const DUE = new Date('2027-01-14T10:00:00.000Z');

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

// ---- domain ---------------------------------------------------------------------------------

describe('the switch rules (rule 10, GAP-MOD16-26)', () => {
  test('true grants unless granted; false withdraws only a grant', () => {
    expect(switchStep(true, undefined)).toBe('grant');
    expect(switchStep(true, 'withdrawn')).toBe('grant');
    expect(switchStep(true, 'granted')).toBe('none');
    expect(switchStep(false, 'granted')).toBe('withdraw');
    expect(switchStep(false, 'withdrawn')).toBe('none');
    expect(switchStep(false, undefined)).toBe('none');
  });

  test('only the switches named, genotype before faith', () => {
    expect(askedSwitches({ faith: false, genotype: true })).toEqual([
      { kind: 'genotype', wanted: true },
      { kind: 'faith', wanted: false },
    ]);
    expect(askedSwitches({})).toEqual([]);
    expect(isSensitiveKind('faith')).toBe(true);
    expect(isSensitiveKind('marketing')).toBe(false);
  });

  test('the SLA is a whole number of days in bounds, else refused', () => {
    expect(slaDays(30)).toBe(30);
    for (const bad of [0, -1, 3651, 1.5, '30', null, undefined]) expect(slaDays(bad)).toBeNull();
  });
});

// ---- use case -------------------------------------------------------------------------------

interface FakeState {
  locale: string | null;
  sla: unknown;
  current: Partial<Record<'genotype' | 'faith', ConsentAction>>;
  erasures: Partial<Record<'genotype' | 'faith', Date>>;
  locked: boolean;
  status: AccountStatus;
  marketing: ConsentAction | undefined;
}

const fakeStore = (over: Partial<FakeState> = {}) => {
  const state: FakeState = {
    locale: 'fr',
    sla: 30,
    current: {},
    erasures: {},
    locked: true,
    status: 'active',
    marketing: undefined,
    ...over,
  };
  const inserted: SensitiveConsentRow[] = [];
  const opened: { kind: string; days: number }[] = [];
  const tx: MemberConsentTx = {
    lockAccount: () =>
      Promise.resolve(state.locked ? { locale: state.locale ?? 'en', status: state.status } : null),
    currentSensitive: () => Promise.resolve({ ...state.current }),
    currentMarketing: () => Promise.resolve(state.marketing),
    insertConsent: (row) => {
      inserted.push(row);
      return Promise.resolve();
    },
    openErasures: () => Promise.resolve({ ...state.erasures }),
    openErasure: (kind, days) => {
      opened.push({ kind, days });
      return Promise.resolve(DUE);
    },
  };
  const store: MemberConsentStore = {
    locale: () => Promise.resolve(state.locale),
    eraseSlaDays: () => Promise.resolve(state.sla),
    inTransaction: (_memberId, run) => run(tx),
    read: () =>
      Promise.resolve({
        current: [],
        items: [],
        next_cursor: null,
        prev_cursor: null,
        has_more: false,
      }),
  };
  return { store, inserted, opened };
};

const ORIGIN = { ip: '192.0.2.10', userAgent: 'test-agent' };

describe('setSensitive (rule 10)', () => {
  test('a withdrawal writes a withdrawn row and opens one erasure due in the SLA days', async () => {
    const f = fakeStore({ current: { genotype: 'granted', faith: 'granted' } });
    const versions: string[] = [];
    const consents = createMemberConsents({
      store: f.store,
      privacyVersion: (locale) => {
        versions.push(locale);
        return Promise.resolve('1.2');
      },
    });
    const states = await consents.setSensitive(MEMBER, { genotype: false }, ORIGIN);
    expect(versions).toEqual(['fr']);
    expect(f.inserted).toEqual([
      { kind: 'genotype', action: 'withdrawn', version: '1.2', ...ORIGIN },
    ]);
    expect(f.opened).toEqual([{ kind: 'genotype', days: 30 }]);
    expect(states).toEqual({
      genotype: { granted: false, erase_by: DUE.toISOString() },
      faith: { granted: true, erase_by: null },
    });
  });

  test('a grant writes a granted row; a switch already in its state writes nothing', async () => {
    const f = fakeStore({ current: { faith: 'granted' } });
    const consents = createMemberConsents({
      store: f.store,
      privacyVersion: () => Promise.resolve('1.0'),
    });
    const states = await consents.setSensitive(MEMBER, { genotype: true, faith: true }, ORIGIN);
    expect(f.inserted.map((r) => [r.kind, r.action])).toEqual([['genotype', 'granted']]);
    expect(f.opened).toEqual([]);
    expect(states.genotype.granted).toBe(true);
    expect(states.faith.granted).toBe(true);
  });

  test('withdrawing with nothing granted, or already withdrawn, writes nothing', async () => {
    const f = fakeStore({ current: { faith: 'withdrawn' } });
    const consents = createMemberConsents({
      store: f.store,
      privacyVersion: () => Promise.resolve('1.0'),
    });
    const states = await consents.setSensitive(MEMBER, { genotype: false, faith: false }, ORIGIN);
    expect(f.inserted).toEqual([]);
    expect(f.opened).toEqual([]);
    expect(states).toEqual({
      genotype: { granted: false, erase_by: null },
      faith: { granted: false, erase_by: null },
    });
  });

  test('an open erasure is reused (GAP-MOD16-27) and stays after a new grant (GAP-MOD16-28)', async () => {
    const earlier = new Date('2027-01-01T00:00:00.000Z');
    const f = fakeStore({ current: { faith: 'granted' }, erasures: { faith: earlier } });
    const consents = createMemberConsents({
      store: f.store,
      privacyVersion: () => Promise.resolve('1.0'),
    });
    const withdrawn = await consents.setSensitive(MEMBER, { faith: false }, ORIGIN);
    expect(f.opened).toEqual([]);
    expect(withdrawn.faith).toEqual({ granted: false, erase_by: earlier.toISOString() });
    const g = fakeStore({ current: { faith: 'withdrawn' }, erasures: { faith: earlier } });
    const regranted = await createMemberConsents({
      store: g.store,
      privacyVersion: () => Promise.resolve('1.0'),
    }).setSensitive(MEMBER, { faith: true }, ORIGIN);
    expect(regranted.faith).toEqual({ granted: true, erase_by: earlier.toISOString() });
  });

  test('refusals: no switch 422; gone account 401; no Privacy version or SLA 503', async () => {
    const ok = () => Promise.resolve('1.0');
    expect(
      (
        await problemOf(
          createMemberConsents({ store: fakeStore().store, privacyVersion: ok }).setSensitive(
            MEMBER,
            {},
            ORIGIN,
          ),
        )
      ).code,
    ).toBe('validation');
    expect(
      (
        await problemOf(
          createMemberConsents({
            store: fakeStore({ locale: null }).store,
            privacyVersion: ok,
          }).setSensitive(MEMBER, { faith: true }, ORIGIN),
        )
      ).code,
    ).toBe('unauthenticated');
    expect(
      (
        await problemOf(
          createMemberConsents({
            store: fakeStore({ locked: false }).store,
            privacyVersion: ok,
          }).setSensitive(MEMBER, { faith: true }, ORIGIN),
        )
      ).code,
    ).toBe('unauthenticated');
    expect(
      (
        await problemOf(
          createMemberConsents({
            store: fakeStore().store,
            privacyVersion: () => Promise.resolve(null),
          }).setSensitive(MEMBER, { faith: true }, ORIGIN),
        )
      ).code,
    ).toBe('dependency_unavailable');
    expect(
      (
        await problemOf(
          createMemberConsents({
            store: fakeStore({ sla: 'thirty' }).store,
            privacyVersion: ok,
          }).setSensitive(MEMBER, { faith: true }, ORIGIN),
        )
      ).code,
    ).toBe('dependency_unavailable');
  });

  test('read is the store’s read of the member', async () => {
    const consents = createMemberConsents({
      store: fakeStore().store,
      privacyVersion: () => Promise.resolve('1.0'),
    });
    expect(await consents.read(MEMBER, { limit: 25 })).toMatchObject({ current: [], items: [] });
  });

  test('privacyVersionFrom: the served version, null when none, other failures passed on', async () => {
    const asked: [string, string][] = [];
    const read = privacyVersionFrom((kind, locale) => {
      asked.push([kind, locale]);
      return Promise.resolve({ version: '2.1' });
    });
    expect(await read('pcm')).toBe('2.1');
    expect(asked).toEqual([['privacy', 'pcm']]);
    expect(
      await privacyVersionFrom(() => Promise.reject(new ProblemError('not_found')))('en'),
    ).toBeNull();
    const down = privacyVersionFrom(() => Promise.reject(new Error('down')));
    await expect(down('en')).rejects.toThrow('down');
  });
});

describe('setMarketing (P-1485, GAP-MOD16-73)', () => {
  const marketing = (over: Partial<FakeState> = {}) => {
    const f = fakeStore(over);
    const versions: string[] = [];
    const consents = createMemberConsents({
      store: f.store,
      privacyVersion: (locale) => {
        versions.push(locale);
        return Promise.resolve('1.3');
      },
    });
    return { ...f, consents, versions };
  };

  test('a grant writes a granted marketing row with the served Privacy version', async () => {
    const m = marketing({ marketing: 'withdrawn' });
    expect(await m.consents.setMarketing(MEMBER, true, ORIGIN)).toEqual({ granted: true });
    expect(m.versions).toEqual(['fr']);
    expect(m.inserted).toEqual([
      { kind: 'marketing', action: 'granted', version: '1.3', ...ORIGIN },
    ]);
    expect(m.opened).toEqual([]);
  });

  test('a withdrawal writes a withdrawn row and opens no erasure', async () => {
    const m = marketing({ marketing: 'granted' });
    expect(await m.consents.setMarketing(MEMBER, false, ORIGIN)).toEqual({ granted: false });
    expect(m.inserted).toEqual([
      { kind: 'marketing', action: 'withdrawn', version: '1.3', ...ORIGIN },
    ]);
    expect(m.opened).toEqual([]);
  });

  test('a switch already in its state writes nothing', async () => {
    for (const [current, wanted, granted] of [
      ['granted', true, true],
      ['withdrawn', false, false],
      [undefined, false, false],
    ] as const) {
      const m = marketing({ marketing: current });
      expect(await m.consents.setMarketing(MEMBER, wanted, ORIGIN)).toEqual({ granted });
      expect(m.inserted).toEqual([]);
    }
  });

  test('a withdrawal is never refused by status; a grant needs active or restricted', async () => {
    for (const status of ['suspended', 'banned', 'deletion_pending', 'onboarding'] as const) {
      const out = marketing({ status, marketing: 'granted' });
      expect(await out.consents.setMarketing(MEMBER, false, ORIGIN)).toEqual({ granted: false });
      expect(out.inserted.map((r) => r.action)).toEqual(['withdrawn']);

      const into = marketing({ status, marketing: 'withdrawn' });
      const refused = await problemOf(into.consents.setMarketing(MEMBER, true, ORIGIN));
      expect(refused.code).toBe(
        status === 'deletion_pending'
          ? 'deletion_state'
          : status === 'onboarding'
            ? 'onboarding_incomplete'
            : 'suspended',
      );
      expect(into.inserted).toEqual([]);
    }
    const restricted = marketing({ status: 'restricted' });
    expect(await restricted.consents.setMarketing(MEMBER, true, ORIGIN)).toEqual({ granted: true });
  });

  test('refusals: gone account 401; no Privacy version 503', async () => {
    expect(
      (await problemOf(marketing({ locale: null }).consents.setMarketing(MEMBER, false, ORIGIN)))
        .code,
    ).toBe('unauthenticated');
    expect(
      (await problemOf(marketing({ locked: false }).consents.setMarketing(MEMBER, false, ORIGIN)))
        .code,
    ).toBe('unauthenticated');
    const f = fakeStore();
    const none = createMemberConsents({
      store: f.store,
      privacyVersion: () => Promise.resolve(null),
    });
    expect((await problemOf(none.setMarketing(MEMBER, false, ORIGIN))).code).toBe(
      'dependency_unavailable',
    );
    expect(f.inserted).toEqual([]);
  });
});

// ---- member routes --------------------------------------------------------------------------

const memberApp = (
  consents: MemberConsents | undefined,
  logger: Logger,
  status: AccountStatus = 'active',
) => {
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
    recentAuth: { isRecent: () => Promise.resolve(true) },
    accountStatus: { statusOf: () => Promise.resolve(status) },
  };
  const app = createRouter().basePath('/v1');
  app.use('*', requestContext(logger));
  app.onError(errorHandler);
  app.notFound(notFoundHandler);
  mountMemberConsentRoutes(app, {
    guards: createMemberGuards(ports),
    ...(consents ? { consents } : {}),
  });
  return (
    method: string,
    path: string,
    body?: unknown,
    token = 'good',
    headers: Record<string, string> = {},
  ) =>
    app.request(`/v1${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        'user-agent': 'Mozilla/5.0 (iPhone) test',
        'cf-connecting-ip': '192.0.2.44',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
};

describe('member routes', () => {
  test('GET /me/consents passes the page to the store and answers its read', async () => {
    const reads: unknown[] = [];
    const consents = {
      read: (memberId: string, query: unknown) => {
        reads.push([memberId, query]);
        return Promise.resolve({
          current: [],
          items: [],
          next_cursor: null,
          prev_cursor: null,
          has_more: false,
        });
      },
      setSensitive: () => Promise.reject(new Error('not used')),
    } as unknown as MemberConsents;
    const call = memberApp(consents, recordingLogger().logger);
    const res = await call('GET', '/me/consents?limit=25');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ current: [], items: [], has_more: false });
    expect(reads).toEqual([[MEMBER, { limit: 25 }]]);
    await call('GET', '/me/consents?cursor=abc');
    expect(reads[1]).toEqual([MEMBER, { limit: 50, cursor: 'abc' }]);
    expect((await call('GET', '/me/consents', undefined, 'bad')).status).toBe(401);
    expect((await call('GET', '/me/consents?limit=7')).status).toBe(422);
  });

  test('PUT /me/privacy/sensitive: the switches, the address and agent; nothing about them logged', async () => {
    const { logger, lines } = recordingLogger();
    const f = fakeStore({ current: { genotype: 'granted' } });
    const call = memberApp(
      createMemberConsents({ store: f.store, privacyVersion: () => Promise.resolve('1.0') }),
      logger,
    );
    const res = await call('PUT', '/me/privacy/sensitive', { genotype: false });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      genotype: { granted: false, erase_by: DUE.toISOString() },
      faith: { granted: false, erase_by: null },
    });
    expect(f.inserted).toEqual([
      {
        kind: 'genotype',
        action: 'withdrawn',
        version: '1.0',
        ip: '192.0.2.44',
        userAgent: 'Mozilla/5.0 (iPhone) test',
      },
    ]);
    // The coordinator's ruling: the only line is the generic request line, with no switch,
    // state, kind or date in it.
    const text = JSON.stringify(lines);
    for (const word of ['genotype', 'faith', 'granted', 'withdrawn', 'erase', '2027']) {
      expect(text).not.toContain(word);
    }
    expect(lines.map((l) => l.message)).toEqual(['request']);
  });

  // P-1332 (TRX-1106): values made of address characters that are not addresses are not kept.
  test('PUT /me/privacy/sensitive keeps no address for a malformed one, and answers as before', async () => {
    const f = fakeStore({ current: { genotype: 'granted', faith: 'granted' } });
    const call = memberApp(
      createMemberConsents({ store: f.store, privacyVersion: () => Promise.resolve('1.0') }),
      recordingLogger().logger,
    );
    const bad = ['1.2.3', '999.1.1.1', '1.2.3.4.5', 'abc', '::g', 'fe80::1%eth0'];
    for (const ip of bad) {
      const res = await call('PUT', '/me/privacy/sensitive', { faith: false }, 'good', {
        'cf-connecting-ip': ip,
      });
      expect(res.status).toBe(200);
    }
    expect(f.inserted.map((row) => row.ip)).toEqual(bad.map(() => null));
    const good = await call('PUT', '/me/privacy/sensitive', { genotype: false }, 'good', {
      'cf-connecting-ip': '2001:db8::7',
    });
    expect(good.status).toBe(200);
    expect(f.inserted.at(-1)?.ip).toBe('2001:db8::7');
  });

  test('PUT /me/privacy/sensitive refuses an empty, extra or non-boolean body', async () => {
    const f = fakeStore();
    const call = memberApp(
      createMemberConsents({ store: f.store, privacyVersion: () => Promise.resolve('1.0') }),
      recordingLogger().logger,
    );
    for (const body of [{}, { genotype: 'aa' }, { faith: true, answer: 'christian' }]) {
      expect((await call('PUT', '/me/privacy/sensitive', body)).status).toBe(422);
    }
    expect(f.inserted).toEqual([]);
  });

  test('unwired, every route answers 503 after the guard', async () => {
    const call = memberApp(undefined, recordingLogger().logger);
    expect((await call('GET', '/me/consents')).status).toBe(503);
    expect((await call('PUT', '/me/privacy/sensitive', { faith: true })).status).toBe(503);
    expect((await call('PUT', '/me/privacy/sensitive', { faith: true }, 'bad')).status).toBe(401);
    expect((await call('PUT', '/me/privacy/marketing', { marketing: false })).status).toBe(503);
    const out = await call('PUT', '/me/privacy/marketing', { marketing: false }, 'bad');
    expect(out.status).toBe(401);
  });

  test('PUT /me/privacy/marketing: the switch, the address and agent; a bad body 422', async () => {
    const f = fakeStore({ marketing: 'granted' });
    const call = memberApp(
      createMemberConsents({ store: f.store, privacyVersion: () => Promise.resolve('1.0') }),
      recordingLogger().logger,
    );
    const res = await call('PUT', '/me/privacy/marketing', { marketing: false });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ granted: false });
    expect(f.inserted).toEqual([
      {
        kind: 'marketing',
        action: 'withdrawn',
        version: '1.0',
        ip: '192.0.2.44',
        userAgent: 'Mozilla/5.0 (iPhone) test',
      },
    ]);
    for (const body of [{}, { marketing: 'yes' }, { marketing: true, genotype: true }]) {
      expect((await call('PUT', '/me/privacy/marketing', body)).status).toBe(422);
    }
    expect(f.inserted).toHaveLength(1);
  });

  test('PUT /me/privacy/marketing: the guard admits every signed-in status, so a suspended member withdraws', async () => {
    for (const status of ['suspended', 'banned', 'deletion_pending'] as const) {
      const f = fakeStore({ marketing: 'granted', status });
      const call = memberApp(
        createMemberConsents({ store: f.store, privacyVersion: () => Promise.resolve('1.0') }),
        recordingLogger().logger,
        status,
      );
      const res = await call('PUT', '/me/privacy/marketing', { marketing: false });
      expect(res.status).toBe(200);
      expect(f.inserted.map((r) => r.action)).toEqual(['withdrawn']);
      // The sensitive switches keep the default guard.
      expect((await call('PUT', '/me/privacy/sensitive', { faith: false })).status).not.toBe(200);
    }
    for (const status of ['onboarding', 'deleted'] as const) {
      const call = memberApp(
        createMemberConsents({
          store: fakeStore({ marketing: 'granted' }).store,
          privacyVersion: () => Promise.resolve('1.0'),
        }),
        recordingLogger().logger,
        status,
      );
      expect((await call('PUT', '/me/privacy/marketing', { marketing: false })).status).not.toBe(
        200,
      );
    }
  });
});

// ---- admin route ----------------------------------------------------------------------------

const adminApp = (
  reads: AdminConsentReads | undefined,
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
  mountAdminConsentRoutes(app, {
    guards: createAdminGuards(ports),
    ...(reads ? { reads } : {}),
  });
  const call = (path: string) =>
    app.request(`/admin/v1${path}`, { headers: { cookie: 'mm_admin=good' } });
  return { app, call, scoped };
};

describe('GET /admin/v1/privacy/consents', () => {
  const VALUE = {
    aggregates: [
      { kind: 'faith' as const, version: '1.0', action: 'withdrawn' as const, members: 2 },
    ],
    member: null,
  };

  test('passes the filters; global guard (not scoped); unknown member 404', async () => {
    const asked: unknown[] = [];
    const reads: AdminConsentReads = {
      read: (query) => {
        asked.push(query);
        return Promise.resolve(
          query.userId === '0190a8a4-0000-7000-8000-00000000dead'
            ? { ok: false, code: 'not_found' }
            : { ok: true, value: VALUE },
        );
      },
    };
    const h = adminApp(reads);
    const res = await h.call(
      `/privacy/consents?user_id=${MEMBER.toUpperCase()}&kind=faith&limit=25`,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(VALUE);
    expect(asked[0]).toEqual({ limit: 25, userId: MEMBER, kind: 'faith' });
    await h.call('/privacy/consents?cursor=xyz');
    expect(asked[1]).toEqual({ limit: 50, cursor: 'xyz' });
    expect(h.scoped.every((s) => s === false)).toBe(true);
    expect(
      (await h.call('/privacy/consents?user_id=0190a8a4-0000-7000-8000-00000000dead')).status,
    ).toBe(404);
    expect((await h.call('/privacy/consents?kind=answers')).status).toBe(422);
  });

  // A plain request on the full path, which contract-freeze (c) finds statically.
  test('the full path answers the aggregates', async () => {
    const h = adminApp({ read: () => Promise.resolve({ ok: true, value: VALUE }) });
    const res = await h.app.request('/admin/v1/privacy/consents', {
      headers: { cookie: 'mm_admin=good' },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(VALUE);
  });

  test('without privacy.requests 403; without a fresh step-up 403 reauth_required; unwired 503', async () => {
    const reads: AdminConsentReads = { read: () => Promise.resolve({ ok: true, value: VALUE }) };
    const none = await adminApp(reads, { held: ['users.read'] }).call('/privacy/consents');
    expect(none.status).toBe(403);
    expect(await none.json()).toMatchObject({ reason: 'permission' });
    const stale = await adminApp(reads, { reauth: false }).call('/privacy/consents');
    expect(stale.status).toBe(403);
    expect(await stale.json()).toMatchObject({ reason: 'reauth_required' });
    expect((await adminApp(undefined).call('/privacy/consents')).status).toBe(503);
  });
});

// ---- stores over a recording connection ------------------------------------------------------

type Row = Record<string, unknown>;
const dialect = new PgDialect();

const recordingDatabase = (surface: 'member' | 'admin', answer: (text: string) => Row[]) => {
  const seen: { text: string; params: unknown[] }[] = [];
  const execute = (query: SQL) => {
    const { sql: text, params } = dialect.sqlToQuery(query);
    seen.push({ text, params });
    return Promise.resolve(answer(text));
  };
  const db = {
    execute,
    transaction: <T>(fn: (tx: { execute: typeof execute }) => Promise<T>) => fn({ execute }),
  };
  return { database: { db, surface, appEnv: 'local' } as unknown as Database, seen };
};

const CREATED = '2026-12-15 10:00:00.123+00';

const answers = (text: string): Row[] => {
  if (text.includes('FROM remote_config')) return [{ value: 30 }];
  if (text.includes('INSERT INTO privacy_requests')) return [{ due_at: DUE.toISOString() }];
  if (text.includes('FROM privacy_requests')) return [{ field: 'faith', due_at: DUE }];
  if (text.includes('SELECT kind::text AS kind, version')) {
    return [{ kind: 'faith', version: '1.0', action: 'withdrawn', members: '3' }];
  }
  if (text.includes('kind::text AS kind, action::text AS action FROM v_current_consents')) {
    return [
      { kind: 'genotype', action: 'granted' },
      { kind: 'marketing', action: 'granted' },
    ];
  }
  if (text.includes('FROM v_current_consents c')) {
    return [
      { kind: 'faith', action: 'withdrawn', version: '1.0', document: null, created_at: CREATED },
      {
        kind: 'terms',
        action: 'granted',
        version: '1.0',
        document: { kind: 'terms', version: '1.0', locale: 'en' },
        created_at: CREATED,
      },
    ];
  }
  if (text.includes('FROM consent_records')) {
    return [
      {
        id: '0190a8a4-0000-7000-8000-00000000c001',
        kind: 'faith',
        action: 'withdrawn',
        version: '1.0',
        document: null,
        screen_code: 'LG6',
        ip: '198.18.44.91',
        user_agent: 'Mozilla/5.0 (Linux; Android 14) Chrome/120.0.0.0 Mobile',
        created_at: CREATED,
        cursor_key: CREATED,
      },
    ];
  }
  if (text.includes('SELECT 1 AS one FROM users')) return [{ one: 1 }];
  if (text.includes('SELECT action::text AS action FROM v_current_consents')) {
    return [{ action: 'withdrawn' }];
  }
  if (text.includes('FROM users')) return [{ locale: 'pcm', status: 'suspended' }];
  return [];
};

describe('the stores, as SQL', () => {
  test('the member store: locale, SLA, the locked transaction and its writes', async () => {
    const { database, seen } = recordingDatabase('member', answers);
    const store = postgresMemberConsentStore(database);
    expect(await store.locale(MEMBER)).toBe('pcm');
    expect(await store.eraseSlaDays()).toBe(30);
    const out = await store.inTransaction(MEMBER, async (tx) => {
      expect(await tx.lockAccount()).toEqual({ locale: 'pcm', status: 'suspended' });
      expect(await tx.currentSensitive()).toEqual({ genotype: 'granted' });
      expect(await tx.currentMarketing()).toBe('withdrawn');
      await tx.insertConsent({
        kind: 'genotype',
        action: 'withdrawn',
        version: '1.0',
        ip: null,
        userAgent: null,
      });
      expect(await tx.openErasures()).toEqual({ faith: DUE });
      return tx.openErasure('genotype', 30);
    });
    expect(out).toEqual(DUE);
    const texts = seen.map((s) => s.text);
    expect(texts.some((t) => t.includes('FOR UPDATE'))).toBe(true);
    const marketing = seen.find((s) => s.text.startsWith('SELECT action::text AS action'))!;
    expect(marketing.params).toEqual([MEMBER, 'marketing']);
    expect(texts.some((t) => t.includes('INSERT INTO consent_records'))).toBe(true);
    const request = seen.find((s) => s.text.includes('INSERT INTO privacy_requests'))!;
    expect(request.text).toContain("'app'");
    expect(request.params).toEqual(
      expect.arrayContaining([MEMBER, 'erase_sensitive', 'genotype', 30]),
    );
    // Append-only and answer-free: no UPDATE or DELETE of the ledger, no read of the answers.
    expect(texts.some((t) => /UPDATE consent_records|DELETE FROM consent_records/.test(t))).toBe(
      false,
    );
    expect(texts.some((t) => t.includes('profile_answers'))).toBe(false);
  });

  test('the member read: current with erase_by on a sensitive kind only, one history page', async () => {
    const { database, seen } = recordingDatabase('member', answers);
    const read = await postgresMemberConsentStore(database).read(MEMBER, { limit: 25 });
    expect(read.current).toEqual([
      {
        kind: 'faith',
        action: 'withdrawn',
        version: '1.0',
        document: null,
        created_at: new Date(CREATED).toISOString(),
        erase_by: DUE.toISOString(),
      },
      {
        kind: 'terms',
        action: 'granted',
        version: '1.0',
        document: { kind: 'terms', version: '1.0', locale: 'en' },
        created_at: new Date(CREATED).toISOString(),
        erase_by: null,
      },
    ]);
    expect(read.items).toHaveLength(1);
    expect(read.items[0]).not.toHaveProperty('ip');
    expect(read.items[0]).not.toHaveProperty('user_agent');
    expect(read.has_more).toBe(false);
    expect(seen.some((s) => s.text.includes('profile_answers'))).toBe(false);
  });

  test('the admin read: counts only without a member; the member with masked address', async () => {
    const { database, seen } = recordingDatabase('admin', answers);
    const reads = createAdminConsentReads(database);
    expect(await reads.read({ limit: 50, kind: 'faith' })).toEqual({
      ok: true,
      value: {
        aggregates: [{ kind: 'faith', version: '1.0', action: 'withdrawn', members: 3 }],
        member: null,
      },
    });
    const one = await reads.read({ limit: 50, userId: MEMBER, kind: 'faith' });
    if (!one.ok) throw new Error('expected a read');
    expect(one.value.member?.history.items[0]).toMatchObject({
      ip: '198.18.*.*',
      user_agent: 'Chrome on Android',
      screen_code: 'LG6',
    });
    expect(one.value.member?.current[0]?.erase_by).toBe(DUE.toISOString());
    const text = JSON.stringify(one);
    expect(text).not.toContain('198.18.44.91');
    expect(seen.some((s) => s.text.includes('profile_answers'))).toBe(false);

    const gone = recordingDatabase('admin', (t) =>
      t.includes('SELECT 1 AS one FROM users') ? [] : answers(t),
    );
    expect(
      await createAdminConsentReads(gone.database).read({ limit: 50, userId: MEMBER }),
    ).toEqual({
      ok: false,
      code: 'not_found',
    });
  });
});
