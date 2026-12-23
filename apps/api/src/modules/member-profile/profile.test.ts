import { describe, expect, test } from 'bun:test';
import type { EntitlementResolver } from '@1minitman/entitlements';
import { createMemberGuards, type MemberAuthPorts } from '../../platform/auth';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import { createLogger } from '../../platform/logger';
import type { AbuseRuleEvaluator } from '../member-identity';
import { createProfileService, strengthPlanOf } from './application/profile';
import type { ProfileRow, ProfileStore, ProfileTx, StrengthPlan } from './application/ports';
import type { ProfileChange } from './domain/profile';
import { DEFAULT_STRENGTH_WEIGHTS } from '@1minitman/db';
import { mountProfileRoutes } from './http/profile-routes';

const MEMBER = '0190a000-0000-7000-8000-000000000384';
const SESSION = '0190a000-0000-7000-8000-000000000385';
const NOW = new Date('2026-12-12T10:00:00.000Z');

const baseRow = (): ProfileRow => ({
  nickname: 'Ade',
  nickname_is_default: false,
  nickname_changed_at: '2026-12-01T10:00:00.000Z',
  intention: 'long_term',
  bio: null,
  height_cm: null,
  relationship_history: null,
  job_title: null,
  employer: null,
  show_employer: false,
  industry_id: null,
  profile_strength: 0,
  premium_sections_done: [],
  version: 3,
  languages: [],
});

const harness = (options: { row?: ProfileRow | null; blocked?: string } = {}) => {
  const state = {
    row: options.row === undefined ? baseRow() : options.row,
    strength: 0,
    plans: [] as StrengthPlan[],
    checks: [] as { surface: string; text: string }[],
    steps: [] as string[],
  };
  const tx: ProfileTx = {
    locale: () => Promise.resolve('en'),
    profile: () => Promise.resolve(state.row ? { ...state.row } : null),
    mediaSlots: () => Promise.resolve([]),
    promptPositions: () => Promise.resolve([1, 3]),
    upgradeProgress: () => Promise.resolve({ premium: ['lifestyle'], gold: [] }),
    completeUpgradeSteps: (steps) => {
      state.steps.push(...steps.map((s) => `${s.flow}:${s.step}`));
      return Promise.resolve();
    },
    strengthInputs: (plan) => {
      state.plans.push(plan);
      return Promise.resolve({
        approvedPhotos: 0,
        photosMax: plan.photosMax,
        livePrompts: 2,
        hasVoicePrompt: false,
        hasBio: Boolean(state.row?.bio),
        vibes: 0,
        languages: state.row?.languages.length ?? 0,
        openSpecSets: 10,
        answeredSpecSets: 0,
      });
    },
    config: (key) =>
      Promise.resolve(
        key === 'profile.strength_weights'
          ? DEFAULT_STRENGTH_WEIGHTS
          : key === 'nickname.change_cooldown_days'
            ? 21
            : undefined,
      ),
    knownLanguages: (codes) => Promise.resolve(new Set(codes.filter((code) => code !== 'xx'))),
    industryExists: (id) => Promise.resolve(id <= 27),
    update: (expected, change: ProfileChange) => {
      if (!state.row) return Promise.resolve({ outcome: 'missing' as const });
      if (state.row.version !== expected) return Promise.resolve({ outcome: 'stale' as const });
      const { languages, ...columns } = change;
      state.row = { ...state.row, ...columns, version: state.row.version + 1 } as ProfileRow;
      if (languages) state.row.languages = [...languages];
      return Promise.resolve({ outcome: 'updated' as const, version: state.row.version });
    },
    writeStrength: (score) => {
      state.strength = score;
      if (state.row) state.row.profile_strength = score;
      return Promise.resolve();
    },
  };
  const store: ProfileStore = { inTransaction: (_member, run) => run(tx) };
  const abuse: AbuseRuleEvaluator = {
    evaluate: (check) => {
      state.checks.push({ surface: check.surface, text: check.text });
      const blocked = options.blocked !== undefined && check.text.includes(options.blocked);
      return Promise.resolve({
        matches: blocked
          ? [{ ruleId: 'r1', key: 'contact_details', action: 'block_inline' as const }]
          : [],
        blocked,
      });
    },
  };
  const entitlements: EntitlementResolver = {
    resolve: () =>
      Promise.resolve({
        role: 'BASIC',
        plan: 'free',
        isVerified: true,
        isRestricted: false,
        entitlements: { 'media.photos_max': 1, 'profile.premium_sections': false },
      } as never),
  };
  const service = createProfileService({ store, entitlements, abuse, now: () => NOW });
  return { state, service };
};

const ports: MemberAuthPorts = {
  tokens: {
    verify: (token) =>
      Promise.resolve(
        token === 'good' ? { memberId: MEMBER, sessionId: SESSION, clientKind: 'app' } : null,
      ),
  },
  denyList: { isDenied: () => Promise.resolve(false) },
  recentAuth: { isRecent: () => Promise.resolve(false) },
  accountStatus: { statusOf: () => Promise.resolve('active') },
};

const appWith = (service?: ReturnType<typeof harness>['service']) => {
  const app = createRouter();
  app.use('*', requestContext(createLogger('error')));
  app.onError(errorHandler);
  app.notFound(notFoundHandler);
  const v1 = createRouter().basePath('/v1') as Router;
  mountProfileRoutes(v1, {
    guards: createMemberGuards(ports),
    ...(service ? { profile: service } : {}),
  });
  app.route('/', v1);
  return app;
};

const patch = (
  app: ReturnType<typeof appWith>,
  body: unknown,
  headers: Record<string, string> = { 'If-Match': '"3"' },
) =>
  app.request('/v1/me/profile', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer good', ...headers },
    body: JSON.stringify(body),
  });

const problem = async (res: Response) =>
  (await res.json()) as { reason: string; errors?: { path: string; code: string }[] };

describe('readOwn: the blocks GET /v1/me adds', () => {
  test('profile with its next nickname change, strength hint, prompts summary and upgrade progress', async () => {
    const h = harness({ row: { ...baseRow(), bio: 'Hello' } });
    const own = await h.service.readOwn(MEMBER);
    expect(own.prompts).toEqual({ count: 2, positions: [1, 3] });
    expect(own.upgrade_progress).toEqual({ premium: ['lifestyle'], gold: [] });
    expect(own.media).toEqual([]);
    expect(own.profile?.nickname_next_change_at).toBe('2026-12-22T10:00:00.000Z');
    expect(own.profile?.strength_hint).toEqual(['photos', 'specs']);
    expect(h.state.plans[0]).toEqual({ photosMax: 1, premiumSections: false });
  });

  test('no next change while the nickname is the default or the cooldown has passed', async () => {
    const fresh = await harness({
      row: { ...baseRow(), nickname_is_default: true },
    }).service.readOwn(MEMBER);
    expect(fresh.profile?.nickname_next_change_at).toBeNull();
    const old = await harness({
      row: { ...baseRow(), nickname_changed_at: '2026-10-01T00:00:00.000Z' },
    }).service.readOwn(MEMBER);
    expect(old.profile?.nickname_next_change_at).toBeNull();
  });

  test('a member with no profile yet gets profile null', async () => {
    expect((await harness({ row: null }).service.readOwn(MEMBER)).profile).toBeNull();
  });
});

describe('strengthPlanOf', () => {
  test('unlimited photos count as the target of 3', async () => {
    const entitlements = {
      resolve: () =>
        Promise.resolve({
          entitlements: { 'media.photos_max': null, 'profile.premium_sections': true },
        } as never),
    } as EntitlementResolver;
    expect(await strengthPlanOf(entitlements, MEMBER)).toEqual({
      photosMax: 3,
      premiumSections: true,
    });
    const none = { resolve: () => Promise.resolve(null) } as EntitlementResolver;
    expect(await strengthPlanOf(none, MEMBER)).toEqual({ photosMax: 3, premiumSections: false });
  });
});

describe('PATCH /v1/me/profile', () => {
  test('writes the fields, moves the version on, recomputes strength and sends the new ETag (rule 1)', async () => {
    const h = harness();
    const res = await patch(appWith(h.service), {
      bio: 'Hello',
      intention: 'friends',
      languages: ['en', 'yo'],
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('ETag')).toBe('"4"');
    const body = (await res.json()) as ProfileRow & { strength_hint: string[] };
    expect(body).toMatchObject({
      bio: 'Hello',
      intention: 'friends',
      languages: ['en', 'yo'],
      version: 4,
    });
    // bio 15 + prompts 2/3 × 15 = 10 + languages 5 = 30
    expect(h.state.strength).toBe(30);
    expect(body.profile_strength).toBe(30);
    // No career field: P2 is not done (P-0877).
    expect(h.state.steps).toEqual([]);
  });

  test('P-0877: a job title, industry or employer completes the Premium flow’s career step; clearing one does not', async () => {
    const cleared = harness();
    expect((await patch(appWith(cleared.service), { job_title: null })).status).toBe(200);
    expect(cleared.state.steps).toEqual([]);
    const titled = harness();
    expect((await patch(appWith(titled.service), { job_title: 'Engineer' })).status).toBe(200);
    expect(titled.state.steps).toEqual(['premium:career']);
  });

  test('a missing If-Match is 428 and changes nothing', async () => {
    const h = harness();
    const res = await patch(appWith(h.service), { bio: 'Hello' }, {});
    expect(res.status).toBe(428);
    expect((await problem(res)).reason).toBe('precondition_required');
    expect(h.state.row?.version).toBe(3);
  });

  test('a stale, weak or non-version If-Match is 412 and changes nothing', async () => {
    for (const tag of ['"2"', 'W/"3"', '"abc"', '"5a"']) {
      const h = harness();
      const res = await patch(appWith(h.service), { bio: 'Hello' }, { 'If-Match': tag });
      expect(res.status).toBe(412);
      expect((await problem(res)).reason).toBe('precondition_failed');
      expect(h.state.row?.bio).toBeNull();
    }
  });

  test('of two writers with the same version, one wins and the other is 412', async () => {
    const h = harness();
    const app = appWith(h.service);
    const first = await patch(app, { bio: 'One' });
    const second = await patch(app, { bio: 'Two' });
    expect([first.status, second.status]).toEqual([200, 412]);
    expect(h.state.row?.bio).toBe('One');
  });

  test('bio, job title and employer pass the contact-detail filter (rule 3)', async () => {
    for (const [field, surface] of [
      ['bio', 'bio'],
      ['job_title', 'job_title'],
      ['employer', 'job_title'],
    ] as const) {
      const h = harness({ blocked: '0803' });
      const res = await patch(appWith(h.service), { [field]: 'call 0803 000' });
      expect(res.status).toBe(422);
      const body = await problem(res);
      expect(body.errors).toEqual([
        expect.objectContaining({ path: field, code: 'contact_details' }),
      ]);
      expect(h.state.checks).toEqual([{ surface, text: 'call 0803 000' }]);
      expect(h.state.row?.version).toBe(3);
    }
  });

  test('clean text passes, and an empty or cleared field is not checked', async () => {
    const h = harness({ blocked: '0803' });
    const res = await patch(appWith(h.service), {
      bio: 'Love jollof',
      job_title: null,
      employer: '',
    });
    expect(res.status).toBe(200);
    expect(h.state.checks).toEqual([{ surface: 'bio', text: 'Love jollof' }]);
  });

  test('field rules: at most 6 distinct known languages, bounds, known industry, no unknown keys (rule 5)', async () => {
    const cases: [unknown, string][] = [
      [{ languages: ['en', 'yo', 'ig', 'ha', 'fr', 'pt', 'sw'] }, 'languages'],
      [{ languages: ['en', 'en'] }, 'languages'],
      [{ languages: ['en', 'xx'] }, 'languages.1'],
      [{ height_cm: 119 }, 'height_cm'],
      [{ bio: 'x'.repeat(301) }, 'bio'],
      [{ industry_id: 99 }, 'industry_id'],
      [{ intention: 'casual' }, 'intention'],
      [{ nickname: 'Ade' }, ''],
      [{}, ''],
    ];
    for (const [body, path] of cases) {
      const h = harness();
      const res = await patch(appWith(h.service), body);
      expect(res.status).toBe(422);
      const errors = (await problem(res)).errors ?? [];
      if (path) expect(errors.map((error) => error.path)).toContain(path);
      expect(h.state.row?.version).toBe(3);
    }
  });

  test('an empty language list is accepted ("prefer not to say")', async () => {
    const h = harness({ row: { ...baseRow(), languages: ['en'] } });
    const res = await patch(appWith(h.service), { languages: [] });
    expect(res.status).toBe(200);
    expect(h.state.row?.languages).toEqual([]);
  });

  test('a member with no profile is 404; no service is 503; no token is 401', async () => {
    expect((await patch(appWith(harness({ row: null }).service), { bio: 'Hi' })).status).toBe(404);
    expect((await patch(appWith(), { bio: 'Hi' })).status).toBe(503);
    const res = await appWith(harness().service).request('/v1/me/profile', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'If-Match': '"3"' },
      body: JSON.stringify({ bio: 'Hi' }),
    });
    expect(res.status).toBe(401);
  });
});
