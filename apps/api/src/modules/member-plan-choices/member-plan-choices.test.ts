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

  test('hide_until: the end the lapse will set, never past 90 days from the save (P-1380)', () => {
    const near = new Date(NOW.getTime() + 32 * DAY);
    const far = new Date(NOW.getTime() + 120 * DAY);
    expect([
      hideUntilOf(near, NOW).toISOString(),
      hideUntilOf(far, NOW).toISOString(),
      LAPSE_HIDE_CEILING_DAYS,
    ]).toEqual([near.toISOString(), new Date(NOW.getTime() + 90 * DAY).toISOString(), 90]);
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
    // As `lapse_hide_end`: from + 90 days.
    hideEnd: (from) => Promise.resolve(new Date(from.getTime() + 90 * DAY).toISOString()),
    ownMedia: (ids) =>
      Promise.resolve(ids.map((m, i) => ({ id: m, kind: 'photo' as const, main: i === 0 }))),
    mainPhoto: () => Promise.resolve(id(10)),
    ownOpenConversations: (ids) => Promise.resolve([...ids]),
    savedLapseChoice: () => Promise.resolve(null),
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
    savedCountries: () => Promise.resolve([]),
    homeCountry: () => Promise.resolve('NG'),
    completeGoldStep: (step) => {
      writes.push(`step:${step}`);
      return Promise.resolve();
    },
    upgradeSteps: () => Promise.resolve([]),
    openPendingAction: () => Promise.resolve(null),
    completePendingAction: (actionId) => {
      writes.push(`completed:${actionId}`);
      return Promise.resolve();
    },
    replacePendingAction: (input) => {
      writes.push(`pending:${input.gate}:${input.kind}:${input.targetUserId ?? '-'}`);
      return Promise.resolve({
        id: id(30),
        kind: input.kind,
        gate: input.gate,
        target_user_id: input.targetUserId,
        target_ref: input.targetRef,
        created_at: NOW.toISOString(),
        expires_at: NOW.toISOString(),
      });
    },
    targetAvailable: () => Promise.resolve(true),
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
      // P-1155: the member's cached deck lists dropped after a saved country list.
      deckChanged: (memberId) => (writes.push(`deck:${memberId}`), Promise.resolve()),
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

  test('P-1380: the save stores the end the lapse will set, asked from the period end, held to 90 days from now', async () => {
    const asked: string[] = [];
    const saved: unknown[] = [];
    const { service } = fakeStore({
      // A key of 0 held to 1 day, as lapse_hide_end does: the end is a day after the lapse.
      hideEnd: (from) => (
        asked.push(from.toISOString()),
        Promise.resolve(new Date(from.getTime() + DAY).toISOString())
      ),
      replaceLapseChoice: (row) => (saved.push(row.hideUntil), Promise.resolve({} as never)),
    });
    await service.saveLapseChoices(MEMBER, input);
    expect(asked).toEqual([new Date(NOW.getTime() + DAY).toISOString()]);
    // Ahead of the lapse (NOW + 1 day), so the lapse reads the choice.
    expect(saved).toEqual([new Date(NOW.getTime() + 2 * DAY)]);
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
        fakeStore({ hideEnd: () => Promise.resolve(null) }).service.saveLapseChoices(MEMBER, input),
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
    expect(writes).toEqual(['countries:GH,KE', 'step:international', `deck:${MEMBER}`]);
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

// P-0938 (TRX-713, GAP-MOD10-116): the member's own country is not international.
describe('saveInternational: the member’s own country (P-0938)', () => {
  test('refused on its own entry, before anything is written', async () => {
    const { service, writes } = fakeStore();
    expect([
      await problem(service.saveInternational(MEMBER, ['GH', 'NG'])),
      await problem(service.saveInternational(MEMBER, ['NG'])),
      writes,
    ]).toEqual(['validation:countries.1:not_allowed', 'validation:countries.0:not_allowed', []]);
  });

  test('a member with no country set, or another country, saves as before', async () => {
    const unset = fakeStore({ homeCountry: () => Promise.resolve(null) });
    const abroad = fakeStore({ homeCountry: () => Promise.resolve('GB') });
    expect([
      await problem(unset.service.saveInternational(MEMBER, ['NG'])),
      await problem(abroad.service.saveInternational(MEMBER, ['NG', 'GH'])),
    ]).toEqual(['ok', 'ok']);
  });

  test('over HTTP: 422 validation with not_allowed on that entry', async () => {
    const { service } = fakeStore();
    const res = await send(app(service), 'PUT', '/me/international', { countries: ['GH', 'NG'] });
    const body = (await res.json()) as { errors?: { path: string; code: string }[] };
    expect([res.status, body.errors?.[0]?.path, body.errors?.[0]?.code]).toEqual([
      422,
      'countries.1',
      'not_allowed',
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
        token === 'good'
          ? { memberId: MEMBER, sessionId: 's', clientKind: 'app' }
          : // P-0919: a billing web app session.
            token === 'good-web'
            ? { memberId: MEMBER, sessionId: 'w', clientKind: 'web' }
            : null,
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

// P-0877 (TRX-652; GAP-MOD10-01): D15's steps and the paywall's pending action.
describe('the upgrade routes (P-0877)', () => {
  const get = (root: ReturnType<typeof app>, query: string, token = 'good') =>
    root.request(`/v1/upgrade${query}`, { headers: { Authorization: `Bearer ${token}` } });
  const action = { kind: 'open_chat', gate: 'premium', target_user_id: id(41) };

  test('sign-in first; a suspended member is refused; then 503 without the service', async () => {
    expect([
      (await get(app(), '?plan=premium', 'bad')).status,
      (await get(app(undefined, 'suspended'), '?plan=premium')).status,
      (await get(app(), '?plan=premium')).status,
      (await send(app(), 'POST', '/pending-actions', action, 'bad')).status,
      (await send(app(undefined, 'suspended'), 'POST', '/pending-actions', action)).status,
      (await send(app(), 'POST', '/pending-actions', action)).status,
    ]).toEqual([401, 403, 503, 401, 403, 503]);
  });

  test('200 with the flow and 201 with the action; the contract refuses a bad plan, kind or gate with 422', async () => {
    const { service } = fakeStore();
    const root = app(service);
    const flow = await get(root, '?plan=gold');
    expect(flow.status).toBe(200);
    expect(((await flow.json()) as { next: string }).next).toBe('international');
    expect((await send(root, 'POST', '/pending-actions', action)).status).toBe(201);
    expect([
      (await get(root, '?plan=free')).status,
      (await get(root, '')).status,
      (await send(root, 'POST', '/pending-actions', { ...action, gate: 'black_badge' })).status,
      (await send(root, 'POST', '/pending-actions', { ...action, kind: 'wave' })).status,
      (await send(root, 'POST', '/pending-actions', { ...action, extra: 1 })).status,
    ]).toEqual([422, 422, 422, 422, 422]);
  });

  test("P-0919 (review of #888): over HTTP, a web session leaves a held plan's action open; an app session completes it", async () => {
    const open = {
      id: id(40),
      kind: 'open_chat' as const,
      gate: 'premium' as const,
      target_user_id: id(41),
      target_ref: null,
      created_at: NOW.toISOString(),
      expires_at: NOW.toISOString(),
    };
    const { service, writes } = fakeStore({
      standing: () => Promise.resolve({ role: 'SUPER', verified: true }),
      openPendingAction: () => Promise.resolve(open),
    });
    const root = app(service);
    const web = await get(root, '?plan=premium', 'good-web');
    expect(web.status).toBe(200);
    expect(((await web.json()) as { pending_action: { kind: string } }).pending_action.kind).toBe(
      'open_chat',
    );
    expect(writes).toEqual([]);
    expect((await get(root, '?plan=premium')).status).toBe(200);
    expect(writes).toEqual([`completed:${id(40)}`]);
  });
});

describe('upgrade (GET /v1/upgrade)', () => {
  const open = {
    id: id(40),
    kind: 'open_chat' as const,
    gate: 'premium' as const,
    target_user_id: id(41),
    target_ref: null,
    created_at: NOW.toISOString(),
    expires_at: NOW.toISOString(),
  };

  test('an unverified member gets 403 entitlement, pointed at the Black Badge', async () => {
    const { service } = fakeStore({
      standing: () => Promise.resolve({ role: 'BASIC', verified: false }),
    });
    const error = (await service
      .upgrade(MEMBER, 'premium', 'app')
      .catch((e: unknown) => e)) as ProblemError;
    expect([error.code, (error.details as { upsell?: string }).upsell]).toEqual([
      'entitlement',
      'B0',
    ]);
  });

  test('Premium: the five steps in order, done from upgrade_progress, pay never before the plan', async () => {
    const { service, writes } = fakeStore({
      upgradeSteps: () => Promise.resolve(['career', 'lifestyle', 'pay']),
      openPendingAction: () => Promise.resolve(open),
    });
    const view = await service.upgrade(MEMBER, 'premium', 'app');
    expect(view).toEqual({
      plan: 'premium',
      held: false,
      steps: [
        { step: 'lifestyle', done: true },
        { step: 'career', done: true },
        { step: 'preferences', done: false },
        { step: 'media', done: false },
        { step: 'pay', done: false },
      ],
      next: 'preferences',
      pending_action: {
        kind: 'open_chat',
        gate: 'premium',
        target_user_id: id(41),
        target_ref: null,
        created_at: NOW.toISOString(),
        expires_at: NOW.toISOString(),
      },
      media_limits: { photos: 3, clips: 1 },
    });
    // Not held: the action waits, uncompleted.
    expect(writes).toEqual([]);
  });

  test('Gold: international, safety_briefing, media, pay; all but pay done leaves pay next', async () => {
    const { service } = fakeStore({
      upgradeSteps: () => Promise.resolve(['international', 'safety_briefing', 'media']),
    });
    const view = await service.upgrade(MEMBER, 'gold', 'app');
    expect([view.steps.map((s) => `${s.step}:${s.done}`), view.next]).toEqual([
      ['international:true', 'safety_briefing:true', 'media:true', 'pay:false'],
      'pay',
    ]);
  });

  test('P-0919 (GAP-MOD10-110): a web read shows the open action of a held plan and leaves it open; only the app completes it', async () => {
    const { service, writes } = fakeStore({
      standing: () => Promise.resolve({ role: 'SUPER', verified: true }),
      openPendingAction: () => Promise.resolve(open),
    });
    const web = await service.upgrade(MEMBER, 'premium', 'web');
    expect([web.held, web.pending_action?.kind]).toEqual([true, 'open_chat']);
    expect(writes).toEqual([]);
    await service.upgrade(MEMBER, 'premium', 'app');
    expect(writes).toEqual([`completed:${id(40)}`]);
  });

  test('a held plan: no steps, and the open action delivered once (completed by this read)', async () => {
    const { service, writes } = fakeStore({
      standing: () => Promise.resolve({ role: 'SUPER', verified: true }),
      openPendingAction: () => Promise.resolve(open),
    });
    const premium = await service.upgrade(MEMBER, 'premium', 'app');
    expect([premium.held, premium.steps, premium.next, premium.pending_action?.kind]).toEqual([
      true,
      [],
      null,
      'open_chat',
    ]);
    expect(writes).toEqual([`completed:${id(40)}`]);
    // A Premium member does not hold Gold.
    const classic = fakeStore({
      standing: () => Promise.resolve({ role: 'CLASSIC', verified: true }),
    });
    expect((await classic.service.upgrade(MEMBER, 'gold', 'app')).held).toBe(false);
    expect((await classic.service.upgrade(MEMBER, 'premium', 'app')).held).toBe(true);
  });
});

describe('upgrade media_limits (P-0926, GAP-MOD10-113)', () => {
  // role_entitlements by role, as seeded: Premium's role CLASSIC 6 and 3, Gold's SUPER 20 and
  // (here) no clip limit.
  const byRole = (role: string) =>
    Promise.resolve(
      role === 'CLASSIC'
        ? { photos: 6, clips: 3, conversations: null }
        : role === 'SUPER'
          ? { photos: 20, clips: null, conversations: null }
          : { photos: 1, clips: 0, conversations: 0 },
    );

  test('each plan answers its own role’s photo and clip slots; null is no limit; held or not', async () => {
    const asked: string[] = [];
    const limitsOf = (role: string) => {
      asked.push(role);
      return byRole(role);
    };
    const active = fakeStore({ limitsOf });
    const premium = await active.service.upgrade(MEMBER, 'premium', 'app');
    const gold = await active.service.upgrade(MEMBER, 'gold', 'app');
    const holder = fakeStore({
      standing: () => Promise.resolve({ role: 'SUPER', verified: true }),
      limitsOf,
    });
    const held = await holder.service.upgrade(MEMBER, 'gold', 'web');
    expect({
      premium: premium.media_limits,
      gold: gold.media_limits,
      held: [held.held, held.media_limits],
      asked,
      writes: [...active.writes, ...holder.writes],
    }).toEqual({
      premium: { photos: 6, clips: 3 },
      gold: { photos: 20, clips: null },
      held: [true, { photos: 20, clips: null }],
      asked: ['CLASSIC', 'SUPER', 'SUPER'],
      writes: [],
    });
  });

  test('over HTTP the view carries media_limits', async () => {
    const { service } = fakeStore({ limitsOf: byRole });
    const res = await app(service).request('/v1/upgrade?plan=gold', {
      headers: { Authorization: 'Bearer good' },
    });
    expect([res.status, ((await res.json()) as { media_limits: unknown }).media_limits]).toEqual([
      200,
      { photos: 20, clips: null },
    ]);
  });
});

describe('recordPendingAction (POST /v1/pending-actions)', () => {
  const fieldOf = async (run: Promise<unknown>) => {
    const error = (await run.catch((e: unknown) => e)) as ProblemError;
    const details = error.details as { errors?: { path: string; code: string }[] } | undefined;
    return details?.errors ? `${details.errors[0]!.path}:${details.errors[0]!.code}` : error.code;
  };

  test('each gate takes its own kinds; a member is named where the kind needs one', async () => {
    const { service, writes } = fakeStore();
    const saved = await service.recordPendingAction(MEMBER, {
      kind: 'open_chat',
      gate: 'premium',
      target_user_id: id(41),
    });
    expect(saved).toMatchObject({ kind: 'open_chat', gate: 'premium', target_user_id: id(41) });
    await service.recordPendingAction(MEMBER, { kind: 'go_international', gate: 'gold' });
    expect(writes).toEqual([
      `pending:premium:open_chat:${id(41)}`,
      'pending:gold:go_international:-',
    ]);
    expect([
      await fieldOf(
        service.recordPendingAction(MEMBER, {
          kind: 'direct_spec',
          gate: 'premium',
          target_user_id: id(41),
        }),
      ),
      await fieldOf(
        service.recordPendingAction(MEMBER, { kind: 'like', gate: 'gold', target_user_id: id(41) }),
      ),
      await fieldOf(service.recordPendingAction(MEMBER, { kind: 'like', gate: 'premium' })),
      await fieldOf(
        service.recordPendingAction(MEMBER, {
          kind: 'go_international',
          gate: 'gold',
          target_user_id: id(41),
        }),
      ),
    ]).toEqual([
      'kind:not_allowed',
      'kind:not_allowed',
      'target_user_id:required',
      'target_user_id:not_allowed',
    ]);
  });

  test('a member not available (blocked, inactive, oneself) is 404; an unverified member 403', async () => {
    const hidden = fakeStore({ targetAvailable: () => Promise.resolve(false) });
    expect(
      await fieldOf(
        hidden.service.recordPendingAction(MEMBER, {
          kind: 'like',
          gate: 'premium',
          target_user_id: id(41),
        }),
      ),
    ).toBe('not_found');
    expect(hidden.writes).toEqual([]);
    const unverified = fakeStore({
      standing: () => Promise.resolve({ role: 'BASIC', verified: false }),
    });
    expect(
      await fieldOf(
        unverified.service.recordPendingAction(MEMBER, {
          kind: 'like',
          gate: 'premium',
          target_user_id: id(41),
        }),
      ),
    ).toBe('entitlement');
  });
});

// P-0900 (TRX-675): BL6's read-back.
describe('readLapseChoices (GET /v1/me/lapse-choices)', () => {
  const saved: LapseChoiceRow = {
    subscription_id: id(1),
    to_role: 'ACTIVE',
    kept_media_ids: [id(10)],
    kept_conversation_ids: [],
    hide_until: new Date(NOW.getTime() + 5 * DAY).toISOString(),
    saved_at: NOW.toISOString(),
  };

  test('no lapse coming is 409, as the PUT', async () => {
    const { service } = fakeStore({ lapsingSubscription: () => Promise.resolve(null) });
    const error = (await service.readLapseChoices(MEMBER).catch((e: unknown) => e)) as ProblemError;
    expect(error.code).toBe('illegal_state');
  });

  test('without a choice: the role after the lapse, its limits, and the hide end the lapse will set (P-1380)', async () => {
    const { service, writes } = fakeStore();
    expect(await service.readLapseChoices(MEMBER)).toEqual({
      subscription_id: id(1),
      lapse_at: new Date(NOW.getTime() + DAY).toISOString(),
      to_role: 'ACTIVE',
      limits: { photos: 3, clips: 1, conversations: 0 },
      choice: null,
      // The period end plus the hide days, as the lapse will set it (lapse_hide_end).
      hide_until: new Date(NOW.getTime() + DAY + 90 * DAY).toISOString(),
    });
    // A read writes nothing and takes no lock.
    expect(writes).toEqual([]);
  });

  test("P-1380: with a saved choice the date shown is still the one the lapse sets, not the choice's; with the key unset, null", async () => {
    const asked: string[] = [];
    const withChoice = fakeStore({
      savedLapseChoice: () => Promise.resolve(saved),
      hideEnd: (from) => (
        asked.push(from.toISOString()),
        Promise.resolve(new Date(from.getTime() + 90 * DAY).toISOString())
      ),
    });
    expect(await withChoice.service.readLapseChoices(MEMBER)).toMatchObject({
      choice: saved,
      hide_until: new Date(NOW.getTime() + DAY + 90 * DAY).toISOString(),
    });
    // Asked from the period end, the lapse.
    expect(asked).toEqual([new Date(NOW.getTime() + DAY).toISOString()]);
    const unset = fakeStore({ hideEnd: () => Promise.resolve(null) });
    expect((await unset.service.readLapseChoices(MEMBER)).hide_until).toBeNull();
  });

  test('the route: sign-in first, a suspended member refused, 503 without the service, then 200', async () => {
    const get = (root: ReturnType<typeof app>, token = 'good') =>
      root.request('/v1/me/lapse-choices', { headers: { Authorization: `Bearer ${token}` } });
    expect([
      (await get(app(), 'bad')).status,
      (await get(app(undefined, 'suspended'))).status,
      (await get(app())).status,
      (await get(app(fakeStore().service))).status,
    ]).toEqual([401, 403, 503, 200]);
  });
});

// P-0922 (TRX-697, GAP-MOD10-112): GD2's read-back.
describe('readInternational (GET /v1/me/international)', () => {
  test('none saved is an empty list; saved countries come back in order; a read writes nothing', async () => {
    const empty = fakeStore();
    const saved = fakeStore({ savedCountries: () => Promise.resolve(['KE', 'GH']) });
    expect([
      await empty.service.readInternational(MEMBER),
      await saved.service.readInternational(MEMBER),
      empty.writes,
      saved.writes,
    ]).toEqual([{ countries: [] }, { countries: ['KE', 'GH'] }, [], []]);
  });

  test('the PUT’s access: a Gold member reads; an unverified non-Gold member is refused', async () => {
    const gold = fakeStore({ standing: () => Promise.resolve({ role: 'SUPER', verified: false }) });
    const basic = fakeStore({
      standing: () => Promise.resolve({ role: 'BASIC', verified: false }),
      savedCountries: () => Promise.resolve(['GH']),
    });
    expect([
      await problem(gold.service.readInternational(MEMBER)),
      await problem(basic.service.readInternational(MEMBER)),
    ]).toEqual(['ok', 'entitlement']);
  });

  test('the route: sign-in first, a suspended member refused, 503 without the service, 200 with the list, 403 when unverified', async () => {
    const get = (root: ReturnType<typeof app>, token = 'good') =>
      root.request('/v1/me/international', { headers: { Authorization: `Bearer ${token}` } });
    const saved = fakeStore({ savedCountries: () => Promise.resolve(['GH']) }).service;
    const basic = fakeStore({
      standing: () => Promise.resolve({ role: 'BASIC', verified: false }),
    }).service;
    const ok = await get(app(saved));
    expect([
      (await get(app(), 'bad')).status,
      (await get(app(undefined, 'suspended'))).status,
      (await get(app())).status,
      ok.status,
      await ok.json(),
      (await get(app(basic))).status,
    ]).toEqual([401, 403, 503, 200, { countries: ['GH'] }, 403]);
  });
});
