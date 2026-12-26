import { describe, expect, test } from 'bun:test';
import { createAdminGuards, denyAllAdminAuthPorts, type AdminAuthPorts } from '../../platform/auth';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import { createMemoryIdempotencyStore } from '../../platform/idempotency';
import { createLogger } from '../../platform/logger';
import { mountBanRoutes } from './http/ban-routes';
import {
  memberBanExecutor,
  memberDuplicateExecutor,
  memberUnbanExecutor,
  type BanExecutorDeps,
} from './infrastructure/ban-executors';
import { noopBillingPort } from './infrastructure/billing-port';

// MOD-05-API-06 (P-0402): the routes ask for approval (202) after scope and body checks; the
// executors read back only well-formed stored changes. PostgreSQL: bans.integration.test.ts.

const ADMIN = '0190a000-0000-7000-8000-000000000402';
const SESSION = '0190a000-0000-7000-8000-000000000403';
const M1 = '0190a000-0000-7000-8000-0000000004a1';
const M2 = '0190a000-0000-7000-8000-0000000004a2';
const R1 = '0190a000-0000-7000-8000-0000000004b1';
const reason = 'Synthetic reason for a ban';

const allow: AdminAuthPorts = {
  ...denyAllAdminAuthPorts(),
  // P-1042: the guard's reason step is proved in reason-check.integration.test.ts.
  reason: () => Promise.resolve({ allow: true as const }),
  session: () =>
    Promise.resolve({ allow: true, principal: { adminId: ADMIN, sessionId: SESSION } as never }),
  status: () => Promise.resolve({ allow: true }),
  permission: () => Promise.resolve({ allow: true }),
  scope: () => Promise.resolve({ allow: true }),
  ip: () => Promise.resolve({ allow: true }),
  reauth: () => Promise.resolve({ allow: true }),
};

const harness = (
  options: { outOfScope?: string[]; refuse?: boolean; reauth?: boolean; held?: string[] } = {},
) => {
  const asked: {
    action: string;
    targetId: string;
    change: unknown;
    reason: string;
    approverId?: string;
  }[] = [];
  const scoped: string[] = [];
  const app = createRouter();
  app.use('*', requestContext(createLogger('error')));
  app.onError(errorHandler);
  app.notFound(notFoundHandler);
  const admin = createRouter().basePath('/admin/v1') as Router;
  mountBanRoutes(admin, {
    guards: createAdminGuards({
      ...allow,
      ...(options.reauth === false
        ? { reauth: () => Promise.resolve({ allow: false, code: 'reauth_required' as const }) }
        : {}),
      ...(options.held
        ? {
            permission: ({ permission }: { permission: string }) =>
              Promise.resolve(
                options.held!.includes(permission)
                  ? { allow: true as const }
                  : {
                      allow: false as const,
                      code: 'permission' as const,
                      details: { permission },
                    },
              ),
          }
        : {}),
    }),
    idempotency: createMemoryIdempotencyStore(),
    approvals: {
      request: (_actor, input) => {
        asked.push(input as (typeof asked)[number]);
        return Promise.resolve(
          options.refuse
            ? ({ ok: false, code: 'illegal_state', details: { detail: 'already banned' } } as never)
            : ({
                ok: true,
                approvalId: '0190a000-0000-7000-8000-0000000004c1',
                expiresAt: new Date('2026-12-15T10:00:00Z'),
              } as never),
        );
      },
    },
    scope: {
      inScope: (_admin, permission, id) => {
        scoped.push(`${permission} ${id}`);
        // An entry is a member id (every permission) or "<permission> <id>" (that one only).
        const out = options.outOfScope ?? [];
        return Promise.resolve(!out.includes(id) && !out.includes(`${permission} ${id}`));
      },
    },
  });
  app.route('/', admin);
  const send = (path: string, body: unknown) =>
    app.request(`/admin/v1${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() },
      body: JSON.stringify(body),
    });
  return { asked, scoped, send };
};

describe('routes', () => {
  test('a ban request is 202 with the approval, asking for exactly the reason code', async () => {
    const { asked, scoped, send } = harness();
    const res = await send(`/members/${M1}/bans`, {
      reason,
      reason_code: 'harassment',
      approver_id: M2,
    });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({
      approval_id: '0190a000-0000-7000-8000-0000000004c1',
      status: 'pending',
      expires_at: '2026-12-15T10:00:00.000Z',
    });
    expect(asked).toEqual([
      {
        action: 'member.ban',
        targetId: M1,
        change: { reason_code: 'harassment' },
        reason,
        approverId: M2,
      },
    ]);
    expect(scoped).toEqual([`users.ban ${M1}`]);
  });

  test('an unban targets the ban and names its member', async () => {
    const { asked, send } = harness();
    expect((await send(`/members/${M1}/bans/${R1}/lift`, { reason })).status).toBe(202);
    expect(asked[0]).toMatchObject({
      action: 'member.unban',
      targetId: R1,
      change: { member_id: M1 },
    });
  });

  test('a duplicate checks both accounts against users.merge and closes close_id', async () => {
    const { asked, scoped, send } = harness();
    const res = await send('/members/duplicates/resolve', {
      reason,
      keep_id: M1,
      close_id: M2,
      outcome: 'ban_evasion',
      reason_code: 'harassment',
    });
    expect(res.status).toBe(202);
    // A ban-evasion close is a ban: users.ban over the closed account too (GAP-MOD05-21).
    expect(scoped).toEqual([`users.merge ${M2}`, `users.merge ${M1}`, `users.ban ${M2}`]);
    expect(asked[0]).toMatchObject({
      action: 'member.duplicate.resolve',
      targetId: M2,
      change: { keep_id: M1, outcome: 'ban_evasion', reason_code: 'harassment' },
    });
  });

  test('GAP-MOD05-21: ban evasion needs users.ban as the ban route does; innocent needs users.merge only', async () => {
    const evasion = {
      reason,
      keep_id: M1,
      close_id: M2,
      outcome: 'ban_evasion',
      reason_code: 'harassment',
    };
    // users.merge without users.ban: 403 with the missing key, before scope, and nothing asked.
    const mergeOnly = harness({ held: ['users.merge'] });
    const refused = await mergeOnly.send('/members/duplicates/resolve', evasion);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ reason: 'permission', permission: 'users.ban' });
    expect(mergeOnly.asked).toEqual([]);
    expect(mergeOnly.scoped).toEqual([]);
    // The same admin closes an innocent duplicate as before.
    const innocent = await mergeOnly.send('/members/duplicates/resolve', {
      ...evasion,
      outcome: 'innocent',
      reason_code: undefined,
    });
    expect(innocent.status).toBe(202);
    expect(mergeOnly.scoped).toEqual([`users.merge ${M2}`, `users.merge ${M1}`]);
    expect(mergeOnly.asked).toHaveLength(1);
    // users.ban held, but not over the account closed: 404, as the ban route (rule 2).
    const outside = harness({
      held: ['users.merge', 'users.ban'],
      outOfScope: [`users.ban ${M2}`],
    });
    expect((await outside.send('/members/duplicates/resolve', evasion)).status).toBe(404);
    expect(outside.asked).toEqual([]);
    // A holder of both is asked as before.
    const both = harness({ held: ['users.merge', 'users.ban'] });
    expect((await both.send('/members/duplicates/resolve', evasion)).status).toBe(202);
    expect(both.asked[0]).toMatchObject({ action: 'member.duplicate.resolve', targetId: M2 });
    // users.ban without users.merge: still refused, on users.merge.
    const banOnly = harness({ held: ['users.ban'] });
    const noMerge = await banOnly.send('/members/duplicates/resolve', evasion);
    expect(noMerge.status).toBe(403);
    expect(await noMerge.json()).toMatchObject({ permission: 'users.merge' });
    expect(banOnly.asked).toEqual([]);
  });

  test('bodies: same account twice, a ban without a reason code, a missing reason', async () => {
    const { asked, send } = harness();
    for (const body of [
      { reason, keep_id: M1, close_id: M1, outcome: 'innocent' },
      { reason, keep_id: M1, close_id: M2, outcome: 'ban_evasion' },
      { keep_id: M1, close_id: M2, outcome: 'innocent' },
    ]) {
      expect((await send('/members/duplicates/resolve', body)).status).toBe(422);
    }
    expect((await send(`/members/${M1}/bans`, { reason })).status).toBe(422);
    expect(asked).toEqual([]);
  });

  test('outside scope is 404 and nothing is asked (rule 2), for either duplicate account', async () => {
    const one = harness({ outOfScope: [M1] });
    expect(
      (await one.send(`/members/${M1}/bans`, { reason, reason_code: 'harassment' })).status,
    ).toBe(404);
    const two = harness({ outOfScope: [M1] });
    const res = await two.send('/members/duplicates/resolve', {
      reason,
      keep_id: M1,
      close_id: M2,
      outcome: 'innocent',
    });
    expect(res.status).toBe(404);
    expect([...one.asked, ...two.asked]).toEqual([]);
  });

  test('the engine’s refusal is the answer; no step-up is 403', async () => {
    const refused = harness({ refuse: true });
    expect(
      (await refused.send(`/members/${M1}/bans`, { reason, reason_code: 'harassment' })).status,
    ).toBe(409);
    const noReauth = harness({ reauth: false });
    expect(
      (await noReauth.send(`/members/${M1}/bans`, { reason, reason_code: 'harassment' })).status,
    ).toBe(403);
    expect(noReauth.asked).toEqual([]);
  });

  test('without the engine every route answers 503', async () => {
    const app = createRouter();
    app.use('*', requestContext(createLogger('error')));
    app.onError(errorHandler);
    const admin = createRouter().basePath('/admin/v1') as Router;
    mountBanRoutes(admin, {
      guards: createAdminGuards(allow),
      idempotency: createMemoryIdempotencyStore(),
    });
    app.route('/', admin);
    const headers = {
      'content-type': 'application/json',
      'idempotency-key': crypto.randomUUID(),
    };
    const ban = await app.request(`/admin/v1/members/${M1}/bans`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ reason, reason_code: 'harassment' }),
    });
    const lift = await app.request(`/admin/v1/members/${M1}/bans/${R1}/lift`, {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': crypto.randomUUID() },
      body: JSON.stringify({ reason }),
    });
    const resolve = await app.request('/admin/v1/members/duplicates/resolve', {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': crypto.randomUUID() },
      body: JSON.stringify({
        reason,
        keep_id: M1,
        close_id: M2,
        outcome: 'ban_evasion',
        reason_code: 'harassment',
      }),
    });
    // Without the engine, every ban route answers 503 to a valid request.
    expect([ban.status, lift.status, resolve.status]).toEqual([503, 503, 503]);
  });
});

describe('stored changes', () => {
  const deps: BanExecutorDeps = {
    sessions: { revoke: () => Promise.resolve([]) },
    deny: { deny: () => Promise.resolve() },
    signal: { changed: () => Promise.resolve(), entitlementsChanged: () => Promise.resolve() },
    billing: noopBillingPort,
    logger: { warn: () => undefined },
    appEnv: 'local',
  };

  test('only a well-formed change is executed', () => {
    const ban = memberBanExecutor(deps);
    expect(ban.parse({ reason_code: 'harassment' })).toEqual({ reason_code: 'harassment' });
    for (const bad of [null, {}, { reason_code: 'Bad Code' }, { reason_code: 3 }])
      expect(ban.parse(bad)).toBeNull();
    const unban = memberUnbanExecutor(deps);
    expect(unban.parse({ member_id: M1 })).toEqual({ member_id: M1 });
    expect(unban.parse({ member_id: 'x' })).toBeNull();
    const duplicate = memberDuplicateExecutor(deps);
    expect(duplicate.parse({ keep_id: M1, outcome: 'innocent' })).toEqual({
      keep_id: M1,
      outcome: 'innocent',
    });
    expect(
      duplicate.parse({ keep_id: M1, outcome: 'ban_evasion', reason_code: 'harassment' }),
    ).toEqual({
      keep_id: M1,
      outcome: 'ban_evasion',
      reason_code: 'harassment',
    });
    for (const bad of [
      { keep_id: M1, outcome: 'ban_evasion' },
      { keep_id: M1, outcome: 'merge' },
      { keep_id: 'x', outcome: 'innocent' },
      null,
    ]) {
      expect(duplicate.parse(bad)).toBeNull();
    }
  });

  test('each executor names its verb, permission and target', () => {
    expect(
      [memberBanExecutor(deps), memberUnbanExecutor(deps), memberDuplicateExecutor(deps)].map(
        (e) => [e.action, e.permissionKey, e.targetType],
      ),
    ).toEqual([
      ['member.ban', 'users.ban', 'user'],
      ['member.unban', 'users.ban', 'account_restriction'],
      ['member.duplicate.resolve', 'users.merge', 'user'],
    ]);
  });
});
