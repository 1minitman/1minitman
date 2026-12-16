import { describe, expect, test } from 'bun:test';
import { createMemberGuards, type MemberAuthPorts } from '../../platform/auth';
import { ProblemError } from '../../platform/errors';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import { createLogger } from '../../platform/logger';
import type {
  BriefingAckRow,
  LapseChoiceRow,
  LapseLimits,
  MemberPlanChoicesTx,
} from './application/ports';
import {
  checkLapseChoices,
  createMemberPlanChoices,
  fits,
  hideUntilOf,
  LAPSE_HIDE_CEILING_DAYS,
  mountMemberPlanChoicesRoutes,
  type MemberPlanChoices,
} from './index';

// MOD-10-API-07 (P-0514) without a database: the routes (sign-in, 503 without the service, the
// contract's body checks), and every branch of the service against a fake store. The SQL side is
// proven in member-plan-choices.integration.test.ts and change-set-0120.test.ts.

const MEMBER = '0190a000-0000-7000-8000-000000000514';
const id = (n: number) => `0190a000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const DAY = 86_400_000;
const NOW = new Date('2026-12-14T12:00:00.000Z');

const problem = async (promise: Promise<unknown>) => {
  try {
    await promise;
    return 'ok';
  } catch (error) {
    if (!(error instanceof ProblemError)) throw error;
    const errors = (error.details as { errors?: { path: string; code: string }[] }).errors;
    return errors ? `${error.code}:${errors[0]!.path}:${errors[0]!.code}` : error.code;
  }
};

describe('lapse rules', () => {
  test('fits: null is no limit', () => {
    expect([fits(3, 3), fits(4, 3), fits(1000, null), fits(0, 0), fits(1, 0)]).toEqual([
      true,
      false,
      true,
      true,
      false,
    ]);
  });

  test('hide_until: the lapse plus the hide days, never past 90 days from the save', () => {
    const soon = new Date(NOW.getTime() + 2 * DAY);
    const late = new Date(NOW.getTime() + 30 * DAY);
    expect([
      hideUntilOf(soon, 30, NOW).toISOString(),
      hideUntilOf(late, 90, NOW).toISOString(),
      LAPSE_HIDE_CEILING_DAYS,
    ]).toEqual([
      new Date(soon.getTime() + 30 * DAY).toISOString(),
      new Date(NOW.getTime() + 90 * DAY).toISOString(),
      90,
    ]);
  });

  test('the main photo is kept; photos, clips and conversations fit the new role', () => {
    const limits: LapseLimits = { photos: 3, clips: 1, conversations: 0 };
    const kept = { photos: 3, clips: 1, conversations: 0, mainKept: true };
    const outcome = (over: Partial<typeof kept>, lim = limits) => {
      try {
        checkLapseChoices({ ...kept, ...over }, lim);
        return 'ok';
      } catch (error) {
        const e = (error as ProblemError).details as { errors: { path: string; code: string }[] };
        return `${e.errors[0]!.path}:${e.errors[0]!.code}`;
      }
    };
    expect([
      outcome({}),
      outcome({ mainKept: false }),
      outcome({ photos: 4 }),
      outcome({ clips: 2 }),
      outcome({ conversations: 1 }),
      outcome({ conversations: 99 }, { ...limits, conversations: null }),
    ]).toEqual([
      'ok',
      'kept_media_ids:required',
      'kept_media_ids:out_of_range',
      'kept_media_ids:out_of_range',
      'kept_conversation_ids:out_of_range',
      'ok',
    ]);
  });
});

/** A fake store whose answers each test overrides; it records the writes. */
const fakeStore = (over: Partial<MemberPlanChoicesTx> = {}) => {
  const writes: string[] = [];
  const choice: LapseChoiceRow = {
    subscription_id: id(1),
    to_role: 'ACTIVE',
    kept_media_ids: [],
    kept_conversation_ids: [],
    hide_until: NOW.toISOString(),
    saved_at: NOW.toISOString(),
  };
  const ack = (version: number): BriefingAckRow => ({
    briefing_version: version,
    cards_viewed: [1, 2, 3, 4],
    acknowledged_at: NOW.toISOString(),
    expires_at: NOW.toISOString(),
  });
  const tx: MemberPlanChoicesTx = {
    lockMedia: () => {
      writes.push('lock');
      return Promise.resolve();
    },
    lapsingSubscription: () =>
      Promise.resolve({ id: id(1), plan: 'premium', lapseAt: new Date(NOW.getTime() + DAY) }),
    roleAfterLapse: () => Promise.resolve('ACTIVE'),
    limitsOf: () => Promise.resolve({ photos: 3, clips: 1, conversations: 0 }),
    hideExtrasDays: () => Promise.resolve(90),
    ownMedia: (ids) =>
      Promise.resolve(ids.map((m, i) => ({ id: m, kind: 'photo' as const, main: i === 0 }))),
    mainPhoto: () => Promise.resolve(id(10)),
    ownOpenConversations: (ids) => Promise.resolve([...ids]),
    replaceLapseChoice: (row) => {
      writes.push(`choice:${row.toRole}:${row.hideUntil.toISOString()}`);
      return Promise.resolve({ ...choice, kept_media_ids: [...row.keptMediaIds] });
    },
    standing: () => Promise.resolve({ role: 'ACTIVE', verified: true }),
    goldCountryCap: () => Promise.resolve(5),
    internationalCountries: (codes) => Promise.resolve(codes.filter((c) => c !== 'XX')),
    replaceCountries: (codes) => {
      writes.push(`countries:${codes.join(',')}`);
      return Promise.resolve([...codes]);
    },
    completeGoldStep: (step) => {
      writes.push(`step:${step}`);
      return Promise.resolve();
    },
    briefingRefreshMonths: () => Promise.resolve(6),
    liveBriefingAck: () => Promise.resolve(null),
    insertBriefingAck: (input) => {
      writes.push(`ack:${input.version}:${input.months}`);
      return Promise.resolve(ack(input.version));
    },
    ...over,
  };
  return {
    writes,
    service: createMemberPlanChoices({
      store: { inTransaction: (_member, run) => run(tx) },
      now: () => NOW,
    }),
  };
};

describe('saveLapseChoices', () => {
  const input = { kept_media_ids: [id(10)], kept_conversation_ids: [] };

  test('saved under the media lock with the new role and the capped hide date', async () => {
    const { service, writes } = fakeStore();
    const saved = await service.saveLapseChoices(MEMBER, input);
    expect({ kept: saved.kept_media_ids, writes }).toEqual({
      kept: [id(10)],
      writes: ['lock', `choice:ACTIVE:${new Date(NOW.getTime() + 90 * DAY).toISOString()}`],
    });
  });

  test('refusals: no lapse coming, no hide days, not own media or chat, main photo dropped', async () => {
    const outcomes = [
      await problem(
        fakeStore({ lapsingSubscription: () => Promise.resolve(null) }).service.saveLapseChoices(
          MEMBER,
          input,
        ),
      ),
      await problem(
        fakeStore({ hideExtrasDays: () => Promise.resolve(null) }).service.saveLapseChoices(
          MEMBER,
          input,
        ),
      ),
      await problem(
        fakeStore({ ownMedia: () => Promise.resolve([]) }).service.saveLapseChoices(MEMBER, input),
      ),
      await problem(
        fakeStore({ ownOpenConversations: () => Promise.resolve([]) }).service.saveLapseChoices(
          MEMBER,
          { ...input, kept_conversation_ids: [id(20)] },
        ),
      ),
      await problem(
        fakeStore().service.saveLapseChoices(MEMBER, { ...input, kept_media_ids: [id(11)] }),
      ),
      await problem(
        fakeStore({ mainPhoto: () => Promise.resolve(null) }).service.saveLapseChoices(MEMBER, {
          ...input,
          kept_media_ids: [id(11)],
        }),
      ),
    ];
    expect(outcomes).toEqual([
      'illegal_state',
      'dependency_unavailable',
      'not_found',
      'not_found',
      'validation:kept_media_ids:required',
      'ok',
    ]);
  });

  test('clips and conversations count against the new role', async () => {
    const clips = fakeStore({
      ownMedia: (ids) =>
        Promise.resolve(
          ids.map((m, i) => ({ id: m, kind: i === 0 ? 'photo' : 'clip', main: i === 0 }) as const),
        ),
    });
    expect([
      await problem(
        clips.service.saveLapseChoices(MEMBER, {
          ...input,
          kept_media_ids: [id(10), id(12), id(13)],
        }),
      ),
      await problem(
        fakeStore().service.saveLapseChoices(MEMBER, { ...input, kept_conversation_ids: [id(20)] }),
      ),
    ]).toEqual([
      'validation:kept_media_ids:out_of_range',
      'validation:kept_conversation_ids:out_of_range',
    ]);
  });
});

describe('saveInternational (GD2)', () => {
  test('a verified member saves; the Gold step is recorded; the list comes back', async () => {
    const { service, writes } = fakeStore();
    expect(await service.saveInternational(MEMBER, ['GH', 'KE'])).toEqual({
      countries: ['GH', 'KE'],
    });
    expect(writes).toEqual(['countries:GH,KE', 'step:international']);
  });

  test('a Gold member saves; an unverified non-Gold member is refused', async () => {
    const gold = fakeStore({ standing: () => Promise.resolve({ role: 'SUPER', verified: false }) });
    const basic = fakeStore({
      standing: () => Promise.resolve({ role: 'BASIC', verified: false }),
    });
    expect([
      await problem(gold.service.saveInternational(MEMBER, ['GH'])),
      await problem(basic.service.saveInternational(MEMBER, ['GH'])),
      basic.writes,
    ]).toEqual(['ok', 'entitlement', []]);
  });

  test('over the Gold cap, a closed market, or no cap set', async () => {
    expect([
      await problem(
        fakeStore({ goldCountryCap: () => Promise.resolve(2) }).service.saveInternational(MEMBER, [
          'GH',
          'KE',
          'ZA',
        ]),
      ),
      await problem(fakeStore().service.saveInternational(MEMBER, ['GH', 'XX'])),
      await problem(
        fakeStore({ goldCountryCap: () => Promise.resolve(null) }).service.saveInternational(
          MEMBER,
          ['GH'],
        ),
      ),
      await problem(fakeStore().service.saveInternational(MEMBER, [])),
    ]).toEqual([
      'validation:countries:out_of_range',
      'validation:countries:not_allowed',
      'dependency_unavailable',
      'ok',
    ]);
  });
});

describe('acknowledgeBriefing (GD3)', () => {
  const all = { cards_viewed: [4, 3, 2, 1], briefing_version: 2 };

  test('all four cards: a tick for the refresh months; the Gold step is recorded', async () => {
    const { service, writes } = fakeStore();
    expect((await service.acknowledgeBriefing(MEMBER, all)).briefing_version).toBe(2);
    expect(writes).toEqual(['ack:2:6', 'step:safety_briefing']);
  });

  test('a live tick of the same version is answered again (idempotent)', async () => {
    const live: BriefingAckRow = {
      briefing_version: 2,
      cards_viewed: [1, 2, 3, 4],
      acknowledged_at: '2026-12-01T00:00:00.000Z',
      expires_at: '2027-06-01T00:00:00.000Z',
    };
    const { service, writes } = fakeStore({ liveBriefingAck: () => Promise.resolve(live) });
    expect(await service.acknowledgeBriefing(MEMBER, all)).toEqual(live);
    expect(writes).toEqual(['step:safety_briefing']);
  });

  test('fewer than four cards, an unverified member, no refresh months', async () => {
    expect([
      await problem(
        fakeStore().service.acknowledgeBriefing(MEMBER, { ...all, cards_viewed: [1, 2, 3] }),
      ),
      await problem(
        fakeStore({
          standing: () => Promise.resolve({ role: 'PENDING_REVIEW', verified: false }),
        }).service.acknowledgeBriefing(MEMBER, all),
      ),
      await problem(
        fakeStore({
          briefingRefreshMonths: () => Promise.resolve(null),
        }).service.acknowledgeBriefing(MEMBER, all),
      ),
    ]).toEqual(['validation:cards_viewed:required', 'entitlement', 'dependency_unavailable']);
  });
});

const ports = (status: string): MemberAuthPorts => ({
  tokens: {
    verify: (token) =>
      Promise.resolve(
        token === 'good' ? { memberId: MEMBER, sessionId: 's', clientKind: 'app' } : null,
      ),
  },
  denyList: { isDenied: () => Promise.resolve(false) },
  recentAuth: { isRecent: () => Promise.resolve(false) },
  accountStatus: { statusOf: () => Promise.resolve(status as never) },
});

const app = (billing?: MemberPlanChoices, status = 'active') => {
  const root = createRouter();
  root.use('*', requestContext(createLogger('error')));
  root.onError(errorHandler);
  root.notFound(notFoundHandler);
  const v1 = createRouter().basePath('/v1') as Router;
  mountMemberPlanChoicesRoutes(v1, {
    guards: createMemberGuards(ports(status)),
    ...(billing ? { choices: billing } : {}),
  });
  root.route('/', v1);
  return root;
};

const send = (
  root: ReturnType<typeof app>,
  method: string,
  path: string,
  body: unknown,
  token = 'good',
) =>
  root.request(`/v1${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });

describe('the routes', () => {
  const calls = [
    ['PUT', '/me/lapse-choices', { kept_media_ids: [id(10)], kept_conversation_ids: [] }],
    ['PUT', '/me/international', { countries: ['GH'] }],
    ['POST', '/me/safety-briefing/ack', { cards_viewed: [1, 2, 3, 4], briefing_version: 1 }],
  ] as const;

  test('sign-in first; a suspended member is refused; then 503 without the service', async () => {
    const seen: number[] = [];
    for (const [method, path, body] of calls) {
      seen.push((await send(app(), method, path, body, 'bad')).status);
      seen.push((await send(app(undefined, 'suspended'), method, path, body)).status);
      seen.push((await send(app(), method, path, body)).status);
    }
    expect(seen).toEqual([401, 403, 503, 401, 403, 503, 401, 403, 503]);
  });

  test('each answers its service result; the contract refuses bad bodies with 422', async () => {
    const { service } = fakeStore();
    const root = app(service);
    const ok: number[] = [];
    for (const [method, path, body] of calls)
      ok.push((await send(root, method, path, body)).status);
    const bad = [
      (await send(root, 'PUT', '/me/international', { countries: ['GH', 'GH'] })).status,
      (await send(root, 'PUT', '/me/international', { countries: ['gh'] })).status,
      (await send(root, 'PUT', '/me/lapse-choices', { kept_media_ids: [id(10)] })).status,
      (
        await send(root, 'POST', '/me/safety-briefing/ack', {
          cards_viewed: [1, 5],
          briefing_version: 1,
        })
      ).status,
      (
        await send(root, 'POST', '/me/safety-briefing/ack', {
          cards_viewed: [1],
          briefing_version: 0,
        })
      ).status,
    ];
    expect({ ok, bad }).toEqual({ ok: [200, 200, 200], bad: [422, 422, 422, 422, 422] });
  });
});
