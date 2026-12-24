import { describe, expect, test } from 'bun:test';
import {
  createSecurityAlerts,
  type AlertRow,
  type AlertsRepository,
  type RaisedAlert,
  type RespondOutcome,
} from './security-alerts';

// The use case's own paths, with a fake repository: what happens when a rule or the stream
// fails, and how each refusal of the repository is answered. The database paths are in
// security-alerts.test.ts at the module root.

const caller = { ip: '192.0.2.1', userAgent: null };
const alert: RaisedAlert = { id: 'a1', rule: 'spray', adminId: null, recipients: ['m1'] };
const row = (over: Partial<AlertRow> = {}): AlertRow => ({
  id: 'a1',
  rule: 'new_country',
  adminId: 'x1',
  ip: null,
  ipPrefix: null,
  country: null,
  city: null,
  evidence: {},
  status: 'open',
  respondedBy: null,
  respondedAt: null,
  incidentId: null,
  createdAt: new Date(0),
  ...over,
});

const fakeRepo = (over: Partial<AlertsRepository> = {}): AlertsRepository => ({
  afterFailure: () => Promise.resolve([alert]),
  afterSignIn: () => Promise.resolve([]),
  find: () => Promise.resolve(row()),
  manages: () => Promise.resolve(false),
  list: (_q, filter) =>
    Promise.resolve({
      items: [row({ adminId: filter.adminId ?? null })],
      next_cursor: null,
      prev_cursor: null,
      has_more: false,
    }),
  respond: () => Promise.resolve({ ok: true, alert: row(), endedSessionIds: [] }),
  ...over,
});

const noState = { voidPending: () => Promise.resolve() };

describe('security alerts use case (MOD-01-API-09 (a))', () => {
  test('a rule that throws is logged and the sign-in goes on', async () => {
    const warnings: string[] = [];
    const alerts = createSecurityAlerts({
      repository: fakeRepo({ afterSignIn: () => Promise.reject(new Error('db down')) }),
      state: noState,
      logger: { warn: (message) => warnings.push(message) },
    });
    await alerts.signInAlerts.afterSignIn({
      caller,
      adminId: 'x1',
      sessionId: 's1',
      at: new Date(),
    });
    expect(warnings).toEqual(['security alert rule failed']);
  });

  test('a stream that fails is logged; the alert stands', async () => {
    const warnings: string[] = [];
    const alerts = createSecurityAlerts({
      repository: fakeRepo(),
      state: noState,
      alertRaised: () => Promise.reject(new Error('relay down')),
      logger: { warn: (message) => warnings.push(message) },
    });
    await alerts.signInAlerts.afterFailure({ caller, adminId: null });
    expect(warnings).toEqual(['security alert not announced']);
  });

  test('a viewer without admins.manage sees only their own alerts', async () => {
    const alerts = createSecurityAlerts({ repository: fakeRepo(), state: noState });
    const query = { limit: 25, sort: 'created_at:desc' } as const;
    expect((await alerts.list('me', query, {})).items[0]!.adminId).toBe('me');
    expect((await alerts.list('me', query, { adminId: 'other' })).items).toEqual([]);
  });

  test('each refusal of the repository has its answer', async () => {
    const answer = async (reason: Extract<RespondOutcome, { ok: false }>['reason']) =>
      createSecurityAlerts({
        repository: fakeRepo({ respond: () => Promise.resolve({ ok: false, reason }) }),
        state: noState,
      }).respond({ caller, adminId: 'x1', sessionId: 's1' }, 'a1', 'not_me');
    expect(await answer('not_found')).toEqual({ ok: false, code: 'not_found' });
    expect(await answer('answered')).toEqual({ ok: false, code: 'illegal_state' });
    expect(await answer('no_admin')).toEqual({ ok: false, code: 'illegal_state' });
    expect(await answer('lock_setting_missing')).toEqual({
      ok: false,
      code: 'dependency_unavailable',
    });
    const gone = createSecurityAlerts({
      repository: fakeRepo({ find: () => Promise.resolve(null) }),
      state: noState,
    });
    expect(await gone.respond({ caller, adminId: 'x1', sessionId: 's1' }, 'a1', 'not_me')).toEqual({
      ok: false,
      code: 'not_found',
    });
    expect(await gone.access('x1', 'a1')).toEqual({ ok: false, code: 'not_found' });
  });
});
