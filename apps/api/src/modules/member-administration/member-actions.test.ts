import { describe, expect, test } from 'bun:test';
import { createAdminGuards, denyAllAdminAuthPorts, type AdminAuthPorts } from '../../platform/auth';
import { ProblemError } from '../../platform/errors';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import { createMemoryIdempotencyStore } from '../../platform/idempotency';
import { createLogger } from '../../platform/logger';
import type { AccountSignal } from './application/account-signal';
import { createMemberActions } from './application/member-actions';
import type { Actor, MemberActionStore } from './application/member-actions-ports';
import {
  changedFields,
  grantEndsInFuture,
  nicknameFromFirstName,
  uniqueIds,
} from './domain/member-actions';
import { noopBillingPort } from './infrastructure/billing-port';
import { createAccountSignal } from './infrastructure/account-signal';
import { mountMemberActionRoutes } from './http/member-action-routes';

// MOD-05-API-04 (P-0399): the non-sanction member actions without a database: scope first
// (rule 2), rule 17's future end, the bulk limit, what happens after commit, and the routes'
// permission, idempotency and body rules (rule 8). PostgreSQL: member-actions.integration.test.ts.

const ADMIN = '0190a000-0000-7000-8000-000000000399';
const SESSION = '0190a000-0000-7000-8000-00000000039a';
const M1 = '0190a000-0000-7000-8000-0000000003b1';
const M2 = '0190a000-0000-7000-8000-0000000003b2';
const NOW = new Date('2026-12-12T10:00:00.000Z');
const actor: Actor = {
  actorKind: 'admin',
  adminId: ADMIN,
  permissionKey: 'users.update',
  reason: 'Member asked',
};

const problemOf = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (error) {
    if (error instanceof ProblemError) return error;
    throw error;
  }
  throw new Error('expected a problem');
};

const harness = (
  options: {
    outOfScope?: string[];
    denyFails?: boolean;
    billingFails?: boolean;
    bulkMax?: number;
  } = {},
) => {
  const calls: string[] = [];
  const store: MemberActionStore = {
    rectify: (_a, id, change) => (
      calls.push(`rectify ${id} ${Object.keys(change).join(',')}`),
      Promise.resolve(Object.keys(change))
    ),
    resetNickname: (_a, id) => (calls.push(`nickname ${id}`), Promise.resolve(['nickname'])),
    clearContent: (_a, id, fields, code) => (
      calls.push(`clear ${id} ${fields.join(',')} ${code}`),
      Promise.resolve([...fields])
    ),
    hideProfile: (_a, id) => (
      calls.push(`hide ${id}`),
      Promise.resolve(['is_hidden', 'hidden_reason'])
    ),
    revokeSessions: (_a, id) => {
      calls.push(`revoke ${id}`);
      if (id === M2) return Promise.reject(new ProblemError('not_found'));
      return Promise.resolve(['s1', 's2']);
    },
    grant: (_a, id, plan) => (
      calls.push(`grant ${id} ${plan}`),
      Promise.resolve({ grant_id: '0190a000-0000-7000-8000-0000000003c1', role: 'CLASSIC' })
    ),
    credit: (_a, id, days) => (
      calls.push(`credit ${id} ${days}`),
      Promise.resolve({ credit_id: '0190a000-0000-7000-8000-0000000003c2' })
    ),
    bulkMax: () => Promise.resolve(options.bulkMax ?? 50),
    requestReverification: (_a, id, input) => (
      calls.push(`reverify ${id} ${input.reasonCode}`),
      Promise.resolve({
        request_id: '0190a000-0000-7000-8000-0000000003d1',
        case_id: '0190a000-0000-7000-8000-0000000003d2',
        application_id: '0190a000-0000-7000-8000-0000000003d3',
      })
    ),
  };
  const signal: AccountSignal = {
    changed: (id, status) => (calls.push(`signal ${id} ${status}`), Promise.resolve()),
    entitlementsChanged: (id) => (calls.push(`entitlements ${id}`), Promise.resolve()),
  };
  const warnings: string[] = [];
  const actions = createMemberActions({
    store,
    scope: {
      inScope: (adminId, permission, id) => {
        calls.push(`scope ${permission} ${id}`);
        return Promise.resolve(adminId === ADMIN && !(options.outOfScope ?? []).includes(id));
      },
    },
    sessions: {
      deny: (ids) => {
        calls.push(`deny ${ids.join(',')}`);
        return options.denyFails ? Promise.reject(new Error('down')) : Promise.resolve();
      },
    },
    signal,
    billing: options.billingFails
      ? { ...noopBillingPort, applyCredit: () => Promise.reject(new Error('down')) }
      : noopBillingPort,
    logger: { warn: (message) => void warnings.push(message) },
    now: () => NOW,
  });
  return { actions, calls, warnings };
};

describe('domain', () => {
  test('a reset nickname is the first name cut to 20; one letter is too short', () => {
    expect(nicknameFromFirstName('  Adaeze  ')).toBe('Adaeze');
    expect(nicknameFromFirstName('Oluwatobiloba Adeyemi-Long')).toBe('Oluwatobiloba Adeyem');
    expect(nicknameFromFirstName('A')).toBeNull();
    expect(nicknameFromFirstName('Ab')).toBe('Ab');
  });

  test('changed fields leave out equal and absent values', () => {
    expect(
      changedFields<Record<string, unknown>>(
        { a: 1, b: 'x', c: null },
        { a: 1, b: 'y', c: undefined },
      ),
    ).toEqual(['b']);
    expect(changedFields<Record<string, unknown>>({ a: 'x', b: null }, { b: 'z' })).toEqual(['b']);
  });

  test('a grant must end after now; ids are taken once', () => {
    expect(grantEndsInFuture('2026-12-12T10:00:00.001Z', NOW)).toBe(true);
    expect(grantEndsInFuture('2026-12-12T10:00:00.000Z', NOW)).toBe(false);
    expect(uniqueIds(['a', 'b', 'a'])).toEqual(['a', 'b']);
  });
});

describe('service', () => {
  test('every action checks the member against the route permission first (rule 2)', async () => {
    const { actions, calls } = harness({ outOfScope: [M1] });
    const attempts = [
      actions.rectify(actor, M1, { locale: 'fr' }),
      actions.resetNickname(actor, M1),
      actions.clearContent(actor, M1, ['bio'], 'harassment'),
      actions.hideProfile(actor, M1),
      actions.revokeSessions(actor, M1),
      actions.grant(actor, M1, 'premium', '2027-01-01T00:00:00.000Z'),
      actions.credit(actor, M1, 7, 'goodwill'),
      actions.requestReverification(actor, M1, { reasonCode: 'face_mismatch' }),
    ];
    for (const attempt of attempts) expect((await problemOf(attempt)).code).toBe('not_found');
    expect(calls).toEqual([
      `scope users.update ${M1}`,
      `scope users.update ${M1}`,
      `scope users.update ${M1}`,
      `scope users.restrict ${M1}`,
      `scope sessions.revoke ${M1}`,
      `scope entitlements.grant ${M1}`,
      `scope entitlements.grant ${M1}`,
      `scope users.reverify ${M1}`,
    ]);
  });

  test('MOD-06 rule 23: re-verification is asked under users.reverify and answers the open request', async () => {
    const { actions, calls } = harness();
    expect(
      await actions.requestReverification(actor, M1, { reasonCode: 'face_mismatch', note: 'n' }),
    ).toEqual({
      request_id: '0190a000-0000-7000-8000-0000000003d1',
      case_id: '0190a000-0000-7000-8000-0000000003d2',
      application_id: '0190a000-0000-7000-8000-0000000003d3',
      member_id: M1,
      status: 'open',
    });
    expect(calls).toEqual([`scope users.reverify ${M1}`, `reverify ${M1} face_mismatch`]);
  });

  test('changes name what changed; content fields are taken once', async () => {
    const { actions, calls } = harness();
    expect(await actions.rectify(actor, M1, { first_name: 'Ada', country: 'GH' })).toEqual({
      member_id: M1,
      changed: ['first_name', 'country'],
    });
    expect(
      (await actions.clearContent(actor, M1, ['bio', 'bio', 'employer'], 'harassment')).changed,
    ).toEqual(['bio', 'employer']);
    expect(calls).toContain(`clear ${M1} bio,employer harassment`);
    expect((await actions.hideProfile(actor, M1)).changed).toEqual(['is_hidden', 'hidden_reason']);
    expect((await actions.resetNickname(actor, M1)).changed).toEqual(['nickname']);
  });

  test('revoked sessions are denied after commit; a deny-list failure is logged, not thrown', async () => {
    const { actions, calls } = harness();
    expect(await actions.revokeSessions(actor, M1)).toEqual({ member_id: M1, revoked: 2 });
    expect(calls.slice(-2)).toEqual([`revoke ${M1}`, 'deny s1,s2']);
    const down = harness({ denyFails: true });
    expect((await down.actions.revokeSessions(actor, M1)).revoked).toBe(2);
    expect(down.warnings).toEqual(['member sessions revoke: deny list failed']);
  });

  test('bulk revoke: at most admin.bulk_action_max, duplicates once, out of scope and unknown are not_found', async () => {
    const { actions } = harness({ outOfScope: ['0190a000-0000-7000-8000-0000000003b3'] });
    expect(
      await actions.revokeSessionsBulk(actor, [M1, M1, M2, '0190a000-0000-7000-8000-0000000003b3']),
    ).toEqual({
      results: [
        { member_id: M1, outcome: 'revoked', revoked: 2 },
        { member_id: M2, outcome: 'not_found', revoked: 0 },
        { member_id: '0190a000-0000-7000-8000-0000000003b3', outcome: 'not_found', revoked: 0 },
      ],
    });
    const small = harness({ bulkMax: 2 });
    const problem = await problemOf(
      small.actions.revokeSessionsBulk(actor, [M1, M2, '0190a000-0000-7000-8000-0000000003b3']),
    );
    expect(problem.code).toBe('validation');
    expect(small.calls.filter((call) => call.startsWith('revoke'))).toEqual([]);
    expect((await small.actions.revokeSessionsBulk(actor, [M1, M1, M2])).results).toHaveLength(2);
  });

  test('a grant must end in the future (rule 17), then tells the member’s clients', async () => {
    const { actions, calls } = harness();
    const past = await problemOf(actions.grant(actor, M1, 'gold', '2026-12-12T10:00:00.000Z'));
    expect(past.code).toBe('validation');
    expect(calls).toEqual([]);
    expect(await actions.grant(actor, M1, 'gold', '2027-01-01T00:00:00Z')).toEqual({
      grant_id: '0190a000-0000-7000-8000-0000000003c1',
      plan: 'gold',
      ends_at: '2027-01-01T00:00:00.000Z',
      role: 'CLASSIC',
    });
    expect(calls.slice(-2)).toEqual([`grant ${M1} gold`, `entitlements ${M1}`]);
  });

  test('a credit is recorded and left unapplied by the billing no-op; a billing failure is logged', async () => {
    const { actions } = harness();
    expect(await actions.credit(actor, M1, 7, 'service_issue')).toEqual({
      credit_id: '0190a000-0000-7000-8000-0000000003c2',
      days: 7,
      applied: false,
    });
    const down = harness({ billingFails: true });
    expect((await down.actions.credit(actor, M1, 3, 'goodwill')).applied).toBe(false);
    expect(down.warnings).toEqual(['member credit: billing did not apply it']);
  });
});

describe('account signal: entitlements only', () => {
  test('clears the cache, then sends entitlements.changed alone; failures are logged', async () => {
    const calls: string[] = [];
    const warnings: string[] = [];
    const signal = createAccountSignal({
      del: (key) => (calls.push(`del ${key}`), Promise.resolve(1)),
      publishToUser: (id, frame) => (calls.push(`publish ${id} ${frame.type}`), Promise.resolve()),
      logger: { warn: (message) => void warnings.push(message) },
    });
    await signal.entitlementsChanged(M1);
    expect(calls).toEqual([`del ent:${M1}`, `publish ${M1} entitlements.changed`]);
    const failing = createAccountSignal({
      del: () => Promise.reject(new Error('down')),
      publishToUser: () => Promise.resolve(),
      logger: { warn: (message) => void warnings.push(message) },
    });
    await failing.entitlementsChanged(M1);
    expect(warnings).toEqual(['account signal failed']);
  });
});

describe('routes', () => {
  let denyGrants = true;
  /** Permissions the admin does not hold (P-0967: the route must ask for users.reverify). */
  let denied: string[] = [];
  const allow: AdminAuthPorts = {
    ...denyAllAdminAuthPorts(),
    // P-1042: the guard's reason step is proved in reason-check.integration.test.ts.
    reason: () => Promise.resolve({ allow: true as const }),
    session: () =>
      Promise.resolve({ allow: true, principal: { adminId: ADMIN, sessionId: SESSION } as never }),
    status: () => Promise.resolve({ allow: true }),
    permission: ({ permission }) =>
      Promise.resolve(
        (denyGrants && permission === 'entitlements.grant') || denied.includes(permission)
          ? { allow: false, code: 'permission' as const, details: { permission } }
          : { allow: true },
      ),
    scope: () => Promise.resolve({ allow: true }),
    ip: () => Promise.resolve({ allow: true }),
    reauth: () => Promise.resolve({ allow: true }),
  };
  const appWith = (actions = harness().actions) => {
    const app = createRouter();
    app.use('*', requestContext(createLogger('error')));
    app.onError(errorHandler);
    app.notFound(notFoundHandler);
    const admin = createRouter().basePath('/admin/v1') as Router;
    mountMemberActionRoutes(admin, {
      guards: createAdminGuards(allow),
      idempotency: createMemoryIdempotencyStore(),
      actions,
    });
    app.route('/', admin);
    return app;
  };
  const send = (
    app: ReturnType<typeof appWith>,
    method: string,
    path: string,
    body: unknown,
    withKey = true,
  ) =>
    app.request(`/admin/v1${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(withKey ? { 'idempotency-key': crypto.randomUUID() } : {}),
      },
      body: JSON.stringify(body),
    });
  const reason = 'Member asked by e-mail';

  test('each action answers with its result', async () => {
    const app = appWith();
    // One plain call per route, so the contract freeze's scan sees each operation requested.
    const statuses = {
      rectify: (await send(app, 'PATCH', `/members/${M1}`, { reason, locale: 'fr' })).status,
      nickname: (await send(app, 'POST', `/members/${M1}/nickname/reset`, { reason })).status,
      clear: (
        await send(app, 'POST', `/members/${M1}/content/clear`, {
          reason,
          fields: ['bio'],
          reason_code: 'harassment',
        })
      ).status,
      hide: (await send(app, 'POST', `/members/${M1}/profile/hide`, { reason })).status,
      revoke: (await send(app, 'POST', `/members/${M1}/sessions/revoke`, { reason })).status,
      bulkRevoke: (
        await send(app, 'POST', '/members/sessions/revoke', { reason, member_ids: [M1] })
      ).status,
      reverify: (
        await send(app, 'POST', `/members/${M1}/reverification`, {
          reason,
          reason_code: 'face_mismatch',
        })
      ).status,
    };
    expect(statuses).toEqual({
      rectify: 200,
      nickname: 200,
      clear: 200,
      hide: 200,
      revoke: 200,
      bulkRevoke: 200,
      reverify: 201,
    });
  });

  test('rule 8: no birth date, no member text, and an empty rectify are refused', async () => {
    const app = appWith();
    for (const body of [
      { reason, birth_date: '1990-01-01' },
      { reason, bio: 'new text' },
      { reason },
      { reason, nickname: 'Zed' },
    ]) {
      expect((await send(app, 'PATCH', `/members/${M1}`, body)).status).toBe(422);
    }
    for (const body of [
      { reason, fields: ['bio'], reason_code: 'harassment', bio: 'replacement' },
      { reason, fields: ['nickname'], reason_code: 'harassment' },
      { reason, fields: [], reason_code: 'harassment' },
    ]) {
      expect((await send(app, 'POST', `/members/${M1}/content/clear`, body)).status).toBe(422);
    }
  });

  test('a reason is required, and so is an Idempotency-Key', async () => {
    const app = appWith();
    expect((await send(app, 'POST', `/members/${M1}/profile/hide`, {})).status).toBe(422);
    expect((await send(app, 'POST', `/members/${M1}/profile/hide`, { reason: 'x' })).status).toBe(
      422,
    );
    const missing = await send(app, 'POST', `/members/${M1}/profile/hide`, { reason }, false);
    expect(missing.status).toBe(400);
  });

  test('a replay with the same key returns the first answer and changes nothing again', async () => {
    const services = harness();
    const app = appWith(services.actions);
    const headers = {
      'content-type': 'application/json',
      'idempotency-key': crypto.randomUUID(),
    };
    const init = { method: 'POST', headers, body: JSON.stringify({ reason }) };
    const first = await app.request(`/admin/v1/members/${M1}/sessions/revoke`, init);
    const second = await app.request(`/admin/v1/members/${M1}/sessions/revoke`, init);
    expect(second.status).toBe(first.status);
    expect(await second.json()).toEqual(await first.json());
    expect(services.calls.filter((call) => call.startsWith('revoke'))).toHaveLength(1);
  });

  test('with entitlements.grant, a grant is 201 and a credit is 201 unapplied', async () => {
    denyGrants = false;
    try {
      const app = appWith();
      const grant = await send(app, 'POST', `/members/${M1}/grants`, {
        reason,
        plan: 'premium',
        ends_at: '2027-01-01T00:00:00Z',
      });
      expect(grant.status).toBe(201);
      expect(await grant.json()).toMatchObject({ plan: 'premium', role: 'CLASSIC' });
      const credit = await send(app, 'POST', `/members/${M1}/credits`, {
        reason,
        days: 3,
        credit_reason: 'goodwill',
      });
      expect(credit.status).toBe(201);
      expect(await credit.json()).toMatchObject({ days: 3, applied: false });
      const tooMany = await send(app, 'POST', `/members/${M1}/credits`, {
        reason,
        days: 367,
        credit_reason: 'goodwill',
      });
      expect(tooMany.status).toBe(422);
    } finally {
      denyGrants = true;
    }
  });

  test('a permission the admin lacks is 403 and the action never runs', async () => {
    const services = harness();
    const app = appWith(services.actions);
    const grant = await send(app, 'POST', `/members/${M1}/grants`, {
      reason,
      plan: 'gold',
      ends_at: '2027-01-01T00:00:00Z',
    });
    expect(grant.status).toBe(403);
    const credit = await send(app, 'POST', `/members/${M1}/credits`, {
      reason,
      days: 3,
      credit_reason: 'goodwill',
    });
    expect(credit.status).toBe(403);
    expect(services.calls).toEqual([]);
  });

  test('a member outside scope is 404, not 403 (rule 2)', async () => {
    const app = appWith(harness({ outOfScope: [M1] }).actions);
    expect((await send(app, 'POST', `/members/${M1}/profile/hide`, { reason })).status).toBe(404);
  });

  test('MOD-06 rule 23: asking to re-verify needs users.reverify; users.read alone is 403', async () => {
    const app = appWith();
    const ask = () =>
      send(app, 'POST', `/members/${M1}/reverification`, { reason, reason_code: 'face_mismatch' });
    denied = ['users.reverify'];
    try {
      const refused = await ask();
      expect(refused.status).toBe(403);
      expect(((await refused.json()) as { permission?: string }).permission).toBe('users.reverify');
    } finally {
      denied = [];
    }
    expect((await ask()).status).toBe(201);
  });

  test('without the module every route answers 503', async () => {
    const app = createRouter();
    app.use('*', requestContext(createLogger('error')));
    app.onError(errorHandler);
    const admin = createRouter().basePath('/admin/v1') as Router;
    mountMemberActionRoutes(admin, {
      guards: createAdminGuards(allow),
      idempotency: createMemoryIdempotencyStore(),
    });
    app.route('/', admin);
    expect(
      (await send(app as never, 'POST', `/members/${M1}/profile/hide`, { reason })).status,
    ).toBe(503);
  });
});
