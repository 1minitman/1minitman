import { describe, expect, test } from 'bun:test';
import { createMemberGuards, type MemberAuthPorts } from '../../platform/auth';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import { createLogger } from '../../platform/logger';
import { createAppealService } from './application/appeals';
import { createStandingService } from './application/standing';
import type {
  AppealRow,
  LegalPendingItem,
  RestrictionRow,
  StandingStore,
  StandingTx,
} from './application/standing-ports';
import {
  actionsFor,
  appealUntil,
  appealWindowOpen,
  mostSevere,
  positiveInt,
  type AccountStatus,
} from './domain/standing';
import { createAccountSignal, entitlementCacheKey } from './infrastructure/account-signal';
import { mountStandingRoutes, STANDING_STATUSES } from './http/member-standing-routes';
import { createMemoryIdempotencyStore } from '../../platform/idempotency';

// MOD-05-API-07 (P-0394): standing, appeals (rule 19), the account signal and TRX-005's
// allow-list, without a database. The PostgreSQL side is standing.integration.test.ts.

const MEMBER = '0190a000-0000-7000-8000-000000000394';
const SESSION = '0190a000-0000-7000-8000-000000000395';
const R1 = '0190a000-0000-7000-8000-0000000003a1';
const R2 = '0190a000-0000-7000-8000-0000000003a2';
const NOW = new Date('2026-12-12T10:00:00.000Z');
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 86_400_000).toISOString();

const restriction = (over: Partial<RestrictionRow> = {}): RestrictionRow => ({
  id: R1,
  kind: 'suspended',
  scope: ['new_conversations'],
  ends_at: '2026-12-19T10:00:00.000Z',
  lifted_at: null,
  created_at: daysAgo(1),
  member_message_key: 'sanction.suspended.harassment',
  reason_category: 'harassment',
  paid_days_credited: 0,
  ...over,
});

interface State {
  status: AccountStatus | null;
  live: RestrictionRow[];
  lifted: RestrictionRow | null;
  own: RestrictionRow[];
  appeals: Map<string, AppealRow>;
  config: Record<string, unknown>;
  inserts: { restrictionId: string; text: string; slaHours: number }[];
  /** Simulates a concurrent appeal committing between the check and the insert. */
  raceOnInsert?: boolean;
  /** What the legal port answers (MOD-16-API-01b), and whom it was asked about. */
  legalPending: LegalPendingItem[];
  legalAsked: string[];
  legalFails: boolean;
  logged: string[];
}

const harness = (over: Partial<State> = {}) => {
  const state: State = {
    status: 'suspended',
    live: [restriction()],
    lifted: null,
    own: [restriction()],
    appeals: new Map(),
    config: { 'appeals.window_days': 30, 'appeals.sla_hours': 48 },
    inserts: [],
    legalPending: [],
    legalAsked: [],
    legalFails: false,
    logged: [],
    ...over,
  };
  const tx: StandingTx = {
    status: () => Promise.resolve(state.status),
    liveRestrictions: () => Promise.resolve(state.live),
    lastLifted: () => Promise.resolve(state.lifted),
    restriction: (id) => Promise.resolve(state.own.find((row) => row.id === id) ?? null),
    appealOf: (id) => Promise.resolve(state.appeals.get(id) ?? null),
    config: (key) => Promise.resolve(state.config[key]),
    insertAppeal: (restrictionId, text, slaHours) => {
      state.inserts.push({ restrictionId, text, slaHours });
      if (state.raceOnInsert) return Promise.resolve(null);
      const appeal: AppealRow = {
        public_ref: `A-${200 + state.appeals.size}`,
        status: 'submitted',
      };
      state.appeals.set(restrictionId, appeal);
      return Promise.resolve(appeal);
    },
    // MOD-09-API-05 (P-0502): none of these in MOD-05-API-07's cases.
    ageCheck: () => Promise.resolve(null),
    warnings: () => Promise.resolve([]),
    warning: () => Promise.resolve(null),
    appealOfAction: () => Promise.resolve(null),
    insertActionAppeal: () => Promise.resolve(null),
    ownEvidence: () => Promise.resolve([]),
    attachEvidence: () => Promise.resolve(),
  };
  const store: StandingStore = { inTransaction: (_member, run) => run(tx) };
  return {
    state,
    standing: createStandingService({
      store,
      legal: {
        pendingFor: (memberId) => {
          state.legalAsked.push(memberId);
          if (state.legalFails) return Promise.reject(new Error('legal store down'));
          return Promise.resolve({ pending: state.legalPending });
        },
      },
      logger: {
        ...createLogger('error'),
        error: (message: string) => {
          state.logged.push(message);
        },
      },
      now: () => NOW,
    }),
    appeals: createAppealService({ store, now: () => NOW }),
  };
};

const problemOf = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (error) {
    return error as { code: string; details: Record<string, unknown> };
  }
  throw new Error('expected a problem');
};

describe('domain', () => {
  test('the most severe live sanction is shown; the newest wins a tie', () => {
    const rows = [
      restriction({ id: 'a', kind: 'restricted', created_at: daysAgo(0) }),
      restriction({ id: 'b', kind: 'banned', created_at: daysAgo(5) }),
      restriction({ id: 'c', kind: 'suspended', created_at: daysAgo(1) }),
    ];
    expect(mostSevere(rows)?.id).toBe('b');
    expect(
      mostSevere([
        restriction({ id: 'old', kind: 'restricted', created_at: daysAgo(3) }),
        restriction({ id: 'new', kind: 'restricted', created_at: daysAgo(1) }),
      ])?.id,
    ).toBe('new');
    expect(mostSevere([])).toBeNull();
  });

  test('config values fall back unless they are whole numbers of at least 1', () => {
    expect(positiveInt(14, 30)).toBe(14);
    for (const bad of [0, -1, 1.5, '14', null, undefined]) expect(positiveInt(bad, 30)).toBe(30);
  });

  test('the appeal window closes exactly window_days after the sanction', () => {
    const created = daysAgo(30);
    expect(appealUntil(created, 30).toISOString()).toBe(NOW.toISOString());
    expect(appealWindowOpen(created, 30, NOW)).toBe(false);
    expect(appealWindowOpen(created, 30, new Date(NOW.getTime() - 1))).toBe(true);
  });

  test('actions follow the account state; appeal leads when allowed', () => {
    expect(actionsFor('banned', true)).toEqual(['appeal', 'export', 'help', 'sign_out']);
    expect(actionsFor('suspended', false)).toEqual(['export', 'help', 'sign_out']);
    expect(actionsFor('restricted', true)).toEqual(['appeal', 'help', 'delete']);
    expect(actionsFor('active', false)).toEqual(['delete']);
    // GAP-MOD16-33 (P-0801): delete only where POST /v1/me/deletion answers.
    for (const status of ['suspended', 'banned', 'onboarding', 'deletion_pending'] as const) {
      expect(actionsFor(status, false)).not.toContain('delete');
    }
  });
});

describe('GET /v1/me/account-status (service)', () => {
  test('a suspended member sees the sanction, the window and the reply promise', async () => {
    const { standing } = harness({
      config: { 'appeals.window_days': 14, 'appeals.sla_hours': 72 },
    });
    expect(await standing.read(MEMBER)).toEqual({
      status: 'suspended',
      restriction: {
        id: R1,
        kind: 'suspended',
        scope: ['new_conversations'],
        ends_at: '2026-12-19T10:00:00.000Z',
        message_key: 'sanction.suspended.harassment',
        reason_category: 'harassment',
      },
      appeal: null,
      can_appeal: true,
      appeal_until: appealUntil(daysAgo(1), 14).toISOString(),
      appeal_reply_hours: 72,
      credited_days: 0,
      actions: ['appeal', 'export', 'help', 'sign_out'],
      // MOD-09-API-05 (P-0502): no age check and no warning here.
      age_check: null,
      warnings: [],
      legal: { pending: [] },
    });
  });

  test('an appealed sanction shows the appeal and no appeal action', async () => {
    const { standing } = harness({
      appeals: new Map([[R1, { public_ref: 'A-200', status: 'in_review' }]]),
    });
    const view = await standing.read(MEMBER);
    expect(view.appeal).toEqual({ public_ref: 'A-200', status: 'in_review' });
    expect(view.can_appeal).toBe(false);
    expect(view.actions).not.toContain('appeal');
  });

  test('past the window there is no appeal; seeded defaults apply when config is missing', async () => {
    const { standing } = harness({
      live: [restriction({ created_at: daysAgo(31) })],
      config: {},
    });
    const view = await standing.read(MEMBER);
    expect(view.can_appeal).toBe(false);
    expect(view.appeal_reply_hours).toBe(48);
    expect(view.appeal_until).toBe(appealUntil(daysAgo(31), 30).toISOString());
  });

  test('a cleared member sees the days credited back while the lift is recent', async () => {
    const lifted = restriction({ id: R2, lifted_at: daysAgo(2), paid_days_credited: 5 });
    const { standing } = harness({ status: 'active', live: [], lifted });
    expect(await standing.read(MEMBER)).toMatchObject({
      status: 'active',
      restriction: null,
      appeal: null,
      can_appeal: false,
      appeal_until: null,
      credited_days: 5,
      actions: ['delete'],
    });
    const old = harness({
      status: 'active',
      live: [],
      lifted: { ...lifted, lifted_at: daysAgo(40) },
    });
    expect((await old.standing.read(MEMBER)).credited_days).toBe(0);
  });

  test('an account that is gone mid-request is session_expired', async () => {
    const { standing } = harness({ status: null });
    expect((await problemOf(standing.read(MEMBER))).code).toBe('session_expired');
  });
});

describe('POST /v1/appeals (service, rule 19)', () => {
  test('an appeal of an own live sanction is stored with the SLA', async () => {
    const { appeals, state } = harness({ config: { 'appeals.sla_hours': 24 } });
    expect(await appeals.submit(MEMBER, { restriction_id: R1, text: 'It was not me.' })).toEqual({
      public_ref: 'A-200',
      status: 'submitted',
    });
    expect(state.inserts).toEqual([{ restrictionId: R1, text: 'It was not me.', slaHours: 24 }]);
  });

  test('another member’s sanction is not_found', async () => {
    const { appeals, state } = harness({ own: [] });
    expect((await problemOf(appeals.submit(MEMBER, { restriction_id: R1, text: 'x' }))).code).toBe(
      'not_found',
    );
    expect(state.inserts).toEqual([]);
  });

  test('a second appeal is already_requested, also when a concurrent one wins', async () => {
    const first = harness({
      appeals: new Map([[R1, { public_ref: 'A-200', status: 'submitted' }]]),
    });
    expect(
      (await problemOf(first.appeals.submit(MEMBER, { restriction_id: R1, text: 'again' }))).code,
    ).toBe('already_requested');
    expect(first.state.inserts).toEqual([]);
    const race = harness({ raceOnInsert: true });
    expect(
      (await problemOf(race.appeals.submit(MEMBER, { restriction_id: R1, text: 'race' }))).code,
    ).toBe('already_requested');
  });

  test('past the window is window_closed with the closing time', async () => {
    const created = daysAgo(31);
    const { appeals, state } = harness({ own: [restriction({ created_at: created })] });
    const problem = await problemOf(appeals.submit(MEMBER, { restriction_id: R1, text: 'late' }));
    expect(problem.code).toBe('window_closed');
    expect(problem.details.until).toBe(appealUntil(created, 30).toISOString());
    expect(state.inserts).toEqual([]);
  });

  test('a lifted sanction inside the window can still be appealed', async () => {
    const { appeals } = harness({ own: [restriction({ lifted_at: daysAgo(0) })] });
    expect((await appeals.submit(MEMBER, { restriction_id: R1, text: 'ok' })).status).toBe(
      'submitted',
    );
  });

  test('an appeal of a restriction keeps to appeals.restricted_text_max (AS1)', async () => {
    const own = [restriction({ kind: 'restricted' })];
    const limited = harness({ own, config: { 'appeals.restricted_text_max': 10 } });
    const problem = await problemOf(
      limited.appeals.submit(MEMBER, { restriction_id: R1, text: 'x'.repeat(11) }),
    );
    expect(problem.code).toBe('validation');
    expect(problem.details.errors).toEqual([
      { path: 'text', code: 'too_long', message: 'At most 10 characters.' },
    ]);
    expect(limited.state.inserts).toEqual([]);
    const exact = harness({ own, config: { 'appeals.restricted_text_max': 10 } });
    expect(
      (await exact.appeals.submit(MEMBER, { restriction_id: R1, text: 'x'.repeat(10) })).status,
    ).toBe('submitted');
    const seeded = harness({ own, config: {} });
    expect(
      (
        await problemOf(
          seeded.appeals.submit(MEMBER, { restriction_id: R1, text: 'x'.repeat(601) }),
        )
      ).code,
    ).toBe('validation');
    // An emoji is one character, as the database and the client count it.
    const emoji = harness({ own, config: { 'appeals.restricted_text_max': 10 } });
    expect(
      (await emoji.appeals.submit(MEMBER, { restriction_id: R1, text: '🙂'.repeat(10) })).status,
    ).toBe('submitted');
    // A suspension's appeal is held to the column's 1500 only (the contract).
    const suspended = harness({ config: { 'appeals.restricted_text_max': 10 } });
    expect(
      (await suspended.appeals.submit(MEMBER, { restriction_id: R1, text: 'x'.repeat(11) })).status,
    ).toBe('submitted');
  });
});

describe('account signal', () => {
  const recorder = (fail?: 'del' | 'publish') => {
    const calls: string[] = [];
    const warnings: string[] = [];
    const signal = createAccountSignal({
      del: (key) => {
        calls.push(`del ${key}`);
        return fail === 'del' ? Promise.reject(new Error('down')) : Promise.resolve(1);
      },
      publishToUser: (member, frame) => {
        calls.push(`publish ${member} ${frame.type} ${JSON.stringify(frame.data)}`);
        return fail === 'publish' ? Promise.reject(new Error('down')) : Promise.resolve();
      },
      logger: { warn: (message) => void warnings.push(message) },
    });
    return { calls, warnings, signal };
  };

  test('clears the cached entitlements, then sends both events', async () => {
    const { calls, warnings, signal } = recorder();
    await signal.changed(MEMBER, 'suspended');
    expect(calls).toEqual([
      `del ${entitlementCacheKey(MEMBER)}`,
      `publish ${MEMBER} account.restricted {"status":"suspended"}`,
      `publish ${MEMBER} entitlements.changed {}`,
    ]);
    expect(entitlementCacheKey(MEMBER)).toBe(`ent:${MEMBER}`);
    expect(warnings).toEqual([]);
  });

  test('never sends before the cache is cleared, and never rejects', async () => {
    const down = recorder('del');
    await down.signal.changed(MEMBER, 'active');
    expect(down.calls).toEqual([`del ent:${MEMBER}`]);
    expect(down.warnings).toEqual(['account signal failed']);
    const relay = recorder('publish');
    await relay.signal.changed(MEMBER, 'active');
    expect(relay.warnings).toEqual(['account signal failed']);
  });

  test('a slow Redis times out instead of holding the caller', async () => {
    const warnings: string[] = [];
    const signal = createAccountSignal({
      del: () => new Promise(() => undefined),
      publishToUser: () => Promise.resolve(),
      logger: { warn: (message) => void warnings.push(message) },
      timeoutMs: 5,
    });
    await signal.changed(MEMBER, 'banned');
    expect(warnings).toEqual(['account signal failed']);
  });
});

describe('routes and TRX-005', () => {
  const appWith = (status: AccountStatus | null, services = harness()) => {
    const ports: MemberAuthPorts = {
      tokens: {
        verify: (token) =>
          Promise.resolve(
            token === 'good' ? { memberId: MEMBER, sessionId: SESSION, clientKind: 'app' } : null,
          ),
      },
      denyList: { isDenied: () => Promise.resolve(false) },
      recentAuth: { isRecent: () => Promise.resolve(false) },
      accountStatus: { statusOf: () => Promise.resolve(status) },
    };
    const app = createRouter();
    app.use('*', requestContext(createLogger('error')));
    app.onError(errorHandler);
    app.notFound(notFoundHandler);
    const v1 = createRouter().basePath('/v1') as Router;
    mountStandingRoutes(v1, {
      guards: createMemberGuards(ports),
      idempotency: createMemoryIdempotencyStore(),
      standing: services.standing,
      appeals: services.appeals,
    });
    app.route('/', v1);
    return app;
  };
  const get = (app: ReturnType<typeof appWith>, token = 'good') =>
    app.request('/v1/me/account-status', { headers: { authorization: `Bearer ${token}` } });
  const post = (app: ReturnType<typeof appWith>, body: unknown, key?: string) =>
    app.request('/v1/appeals', {
      method: 'POST',
      headers: {
        authorization: 'Bearer good',
        'content-type': 'application/json',
        ...(key ? { 'idempotency-key': key } : {}),
      },
      body: JSON.stringify(body),
    });

  test('P-1172: an appeal takes an optional Idempotency-Key; a keyed retry gets the first appeal', async () => {
    const app = appWith('restricted');
    const body = { restriction_id: R1, text: 'Please look again.' };
    const key = crypto.randomUUID();
    const first = await post(app, body, key);
    expect(first.status).toBe(201);
    const again = await post(app, body, key);
    expect(again.status).toBe(201);
    expect(await again.json()).toEqual(await first.json());
    // With no key a second appeal is refused as before.
    const bare = await post(app, body);
    expect(bare.status).toBe(409);
    expect(await bare.json()).toMatchObject({ reason: 'already_requested' });
    // No token: refused by the guard before the key is looked at.
    const anonymous = await app.request('/v1/appeals', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': key },
      body: JSON.stringify(body),
    });
    expect(anonymous.status).toBe(401);
  });

  test('every status but deleted reaches both routes (suspended and banned included)', async () => {
    expect(STANDING_STATUSES).not.toContain('deleted');
    for (const status of [
      'suspended',
      'banned',
      'restricted',
      'active',
      'deletion_pending',
    ] as const) {
      expect((await get(appWith(status))).status).toBe(200);
      expect(
        (await post(appWith(status), { restriction_id: R1, text: 'Please look again.' })).status,
      ).toBe(201);
    }
    expect((await get(appWith('deleted'))).status).not.toBe(200);
  });

  test('a suspended or banned member is refused with the account state on other member routes', async () => {
    for (const status of ['suspended', 'banned'] as const) {
      const app = appWith(status);
      const guards = createMemberGuards({
        tokens: {
          verify: () =>
            Promise.resolve({ memberId: MEMBER, sessionId: SESSION, clientKind: 'app' }),
        },
        denyList: { isDenied: () => Promise.resolve(false) },
        recentAuth: { isRecent: () => Promise.resolve(false) },
        accountStatus: { statusOf: () => Promise.resolve(status) },
      });
      app.get('/v1/elsewhere', guards.requireMember(), (c) => c.text('ok'));
      const refused = await app.request('/v1/elsewhere', {
        headers: { authorization: 'Bearer good' },
      });
      expect(refused.status).toBe(403);
      expect(((await refused.json()) as { reason: string }).reason).toBe('suspended');
      expect((await get(app)).status).toBe(200);
    }
  });

  test('no token is 401', async () => {
    expect((await get(appWith('suspended'), 'bad')).status).toBe(401);
  });

  test('the problems map to their statuses', async () => {
    const res = await post(appWith('suspended'), { restriction_id: R1, text: 'first' });
    expect(await res.json()).toEqual({ public_ref: 'A-200', status: 'submitted' });
    const services = harness({
      appeals: new Map([[R1, { public_ref: 'A-200', status: 'submitted' }]]),
    });
    const again = await post(appWith('suspended', services), { restriction_id: R1, text: 'again' });
    expect(again.status).toBe(409);
    expect(((await again.json()) as { reason: string }).reason).toBe('already_requested');
    const late = harness({ own: [restriction({ created_at: daysAgo(40) })] });
    expect(
      (await post(appWith('suspended', late), { restriction_id: R1, text: 'late' })).status,
    ).toBe(410);
    expect(
      (await post(appWith('suspended'), { restriction_id: R2, text: 'not mine' })).status,
    ).toBe(404);
  });

  test('text outside 1–1500 and unknown fields are 422', async () => {
    const app = appWith('suspended');
    for (const body of [
      { restriction_id: R1, text: '   ' },
      { restriction_id: R1, text: 'x'.repeat(1501) },
      { restriction_id: 'nope', text: 'x' },
      { restriction_id: R1, text: 'x', extra: true },
    ]) {
      expect((await post(app, body)).status).toBe(422);
    }
  });

  // MOD-16-API-01b (GAP-MOD16-22; GAP-MOD16-02, TRX-037): the read-only legal block.
  test('the legal block carries the pending versions, and is empty when none is due', async () => {
    const pending: LegalPendingItem[] = [
      {
        kind: 'terms',
        version: '2.0',
        reaccept_from: '2026-12-01T00:00:00.000Z',
        effective_at: '2026-12-15T00:00:00.000Z',
        blocking: true,
      },
      {
        kind: 'privacy',
        version: '1.1',
        reaccept_from: '2026-12-10T00:00:00.000Z',
        effective_at: '2026-12-24T00:00:00.000Z',
        blocking: false,
      },
    ];
    for (const status of ['active', 'banned'] as const) {
      const services = harness({ status, live: [], legalPending: pending });
      const res = await get(appWith(status, services));
      expect(res.status).toBe(200);
      const body = (await res.json()) as { status: string; legal: unknown };
      expect(body.status).toBe(status);
      expect(body.legal).toEqual({ pending });
      expect(services.state.legalAsked).toEqual([MEMBER]);
    }
    const none = await get(appWith('active', harness({ status: 'active', live: [] })));
    expect(((await none.json()) as { legal: unknown }).legal).toEqual({ pending: [] });
  });

  test('a legal read that fails answers the standing with legal null, logged at error level', async () => {
    for (const status of ['active', 'banned'] as const) {
      const services = harness({ status, live: [], legalFails: true });
      const res = await get(appWith(status, services));
      expect(res.status).toBe(200);
      const body = (await res.json()) as { status: string; legal: unknown; actions: unknown };
      expect(body.status).toBe(status);
      expect(body.actions).toBeDefined();
      expect(body.legal).toBeNull();
      expect(services.state.logged).toEqual([
        'account status legal block unavailable, answering legal: null',
      ]);
    }
  });

  test('a gone account fails before the legal block is read', async () => {
    const services = harness({ status: null });
    expect((await problemOf(services.standing.read(MEMBER))).code).toBe('session_expired');
    expect(services.state.legalAsked).toEqual([]);
  });

  test('without services both routes answer 503', async () => {
    const ports: MemberAuthPorts = {
      tokens: {
        verify: () => Promise.resolve({ memberId: MEMBER, sessionId: SESSION, clientKind: 'app' }),
      },
      denyList: { isDenied: () => Promise.resolve(false) },
      recentAuth: { isRecent: () => Promise.resolve(false) },
      accountStatus: { statusOf: () => Promise.resolve('banned') },
    };
    const app = createRouter();
    app.use('*', requestContext(createLogger('error')));
    app.onError(errorHandler);
    const v1 = createRouter().basePath('/v1') as Router;
    mountStandingRoutes(v1, {
      guards: createMemberGuards(ports),
      idempotency: createMemoryIdempotencyStore(),
    });
    app.route('/', v1);
    expect((await get(app as never)).status).toBe(503);
    expect((await post(app as never, { restriction_id: R1, text: 'x' })).status).toBe(503);
  });
});
