import { describe, expect, test } from 'bun:test';
import { createMemberGuards, type MemberAuthPorts } from '../../platform/auth';
import { ProblemError } from '../../platform/errors';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import { createLogger } from '../../platform/logger';
import {
  createMemoryRateLimiter,
  type RateLimitPolicy,
  type RateLimits,
} from '../../platform/rate-limit';
import type { AbuseRuleEvaluator } from './application/abuse-rules';
import {
  createMemberSetup,
  type City,
  type ConsentRecord,
  type LegalDocument,
  type MemberSetup,
  type SetupAccount,
  type SetupStore,
} from './application/member-setup';
import {
  actionAllowed,
  blockedNameCode,
  compareLegalVersions,
  consentStep,
  inReacceptWindow,
  marketVerdict,
  reacceptBlocking,
  reacceptDue,
  type CurrentConsent,
} from './domain/member-setup';
import { mountMemberSetupRoutes } from './http/member-setup-routes';
import { mountPublicLegalRoutes } from './http/public-legal-routes';

// MOD-03-API-03c, unit level: the rules, the use cases over an in-memory store, and the routes
// behind the real member guard. The database side is in member-setup.integration.test.ts.

const NOW = new Date('2026-12-09T12:00:00.000Z');
const DAY = 86_400_000;
const MEMBER = '01936f8e-0000-7000-8000-0000000000d1';
const SESSION = '01936f8e-0000-7000-8000-0000000000d2';
const CALLER = { memberId: MEMBER };

const problemOf = async (promise: Promise<unknown>): Promise<ProblemError> => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ProblemError) return error;
    throw error;
  }
  throw new Error('expected a ProblemError');
};

const fieldOf = (problem: ProblemError) =>
  (problem.details as { errors: { path: string; code: string }[] }).errors[0]!;

const CITIES: City[] = [
  { id: 1, name: 'Lagos', country: 'NG', timezone: 'Africa/Lagos', marketStatus: 'live' },
  { id: 2, name: 'Abuja', country: 'NG', timezone: 'Africa/Lagos', marketStatus: 'beta' },
  { id: 3, name: 'Accra', country: 'GH', timezone: 'Africa/Accra', marketStatus: 'waitlist' },
  { id: 4, name: 'Ibadan', country: 'NG', timezone: 'Africa/Lagos', marketStatus: null },
];

const doc = (over: Partial<LegalDocument>): LegalDocument => ({
  id: '0190a5a0-0000-7000-8000-0000000d0015',
  kind: 'terms',
  locale: 'en',
  version: '1.0',
  title: 'Terms',
  shortVersionMd: 'Short',
  bodyMd: 'Body',
  status: 'published',
  publishedAt: new Date('2026-11-01T00:00:00Z'),
  effectiveAt: null,
  isMaterialChange: false,
  reacceptFrom: null,
  changeSummary: null,
  ...over,
});

const DOCS: LegalDocument[] = [
  doc({}),
  doc({ id: '0190a5a0-0000-7000-8000-0000000d0016', version: '0.9' }),
  doc({ id: '0190a5a0-0000-7000-8000-0000000d0011', kind: 'privacy', version: '2.1' }),
  doc({
    id: '0190a5a0-0000-7000-8000-0000000d0012',
    kind: 'privacy',
    locale: 'fr',
    version: '2.0',
  }),
  doc({ id: '0190a5a0-0000-7000-8000-0000000d0007', kind: 'guidelines', version: '1.3' }),
];
const CURRENT: Record<string, string> = {
  'terms/en': '0190a5a0-0000-7000-8000-0000000d0015',
  'privacy/en': '0190a5a0-0000-7000-8000-0000000d0011',
  'privacy/fr': '0190a5a0-0000-7000-8000-0000000d0012',
  'guidelines/en': '0190a5a0-0000-7000-8000-0000000d0007',
};

interface Options {
  account?: Partial<SetupAccount> | null;
  heldByOthers?: string[];
  invites?: string[];
  nearest?: number | null;
  betaRequiresInvite?: boolean;
  blockedWords?: string[];
  docs?: LegalDocument[];
  current?: Record<string, string>;
  realClock?: boolean;
  /** Consent rows recorded before the test, oldest first (MOD-16-API-01b). */
  priorConsents?: { kind: string; action: 'granted' | 'withdrawn'; version: string }[];
}

const harness = (options: Options = {}) => {
  const account: SetupAccount | null =
    options.account === null
      ? null
      : {
          status: 'onboarding',
          step: 10,
          locale: 'en',
          hasProfile: true,
          nickname: 'Ada',
          nicknameChangedAt: null,
          ...options.account,
        };
  const state = {
    account,
    draftNickname: null as string | null,
    history: [] as { nickname: string; holdDays: number }[],
    location: null as null | {
      source: string;
      point: unknown;
      preciseOk: boolean;
      city: City | null;
    },
    redeemed: [] as string[],
    consents: [] as ConsentRecord[],
    steps: [] as number[],
  };
  const invites = new Set(options.invites ?? []);
  const store: SetupStore = {
    inTransaction: async (memberId, run) => {
      expect(memberId).toBe(MEMBER);
      return run({
        account: () => Promise.resolve(state.account ? { ...state.account } : null),
        heldByOther: (name) =>
          Promise.resolve(
            (options.heldByOthers ?? []).some((n) => n.toLowerCase() === name.toLowerCase()),
          ),
        saveDraftNickname: (name) => {
          state.draftNickname = name;
          return Promise.resolve();
        },
        changeNickname: (name, holdDays) => {
          state.history.push({ nickname: state.account!.nickname!, holdDays });
          state.account!.nickname = name;
          state.account!.nicknameChangedAt = NOW;
          return Promise.resolve();
        },
        cityById: (id) => Promise.resolve(CITIES.find((c) => c.id === id) ?? null),
        nearestCity: () =>
          Promise.resolve(
            options.nearest === undefined || options.nearest === null
              ? null
              : CITIES.find((c) => c.id === options.nearest)!,
          ),
        saveLocation: (input) => {
          state.location = input;
          return Promise.resolve();
        },
        redeemInvite: (hash) => {
          if (!invites.has(hash)) return Promise.resolve(false);
          invites.delete(hash);
          state.redeemed.push(hash);
          return Promise.resolve(true);
        },
        insertConsent: (record) => {
          state.consents.push(record);
          return Promise.resolve(
            `0190a5a0-0000-7000-8000-0000000c${String(state.consents.length).padStart(4, '0')}`,
          );
        },
        signupConsentsGranted: () => {
          const latest = new Map<string, string>();
          for (const c of state.consents) latest.set(c.kind, c.action);
          return Promise.resolve(
            ['age_18', 'terms', 'privacy', 'guidelines'].every((k) => latest.get(k) === 'granted'),
          );
        },
        setStep: (step) => {
          state.steps.push(step);
          state.account!.step = step;
          return Promise.resolve();
        },
        legalConsents: () => {
          if (!state.account) return Promise.resolve(null);
          const latest = new Map<string, CurrentConsent>();
          for (const c of [...(options.priorConsents ?? []), ...state.consents]) {
            latest.set(c.kind, { kind: c.kind, action: c.action, version: c.version });
          }
          return Promise.resolve({
            locale: state.account.locale,
            consents: [...latest.values()].filter((c) =>
              ['terms', 'privacy', 'guidelines'].includes(c.kind),
            ),
          });
        },
      });
    },
  };
  const docs = options.docs ?? DOCS;
  const current = options.current ?? CURRENT;
  const evaluated: string[] = [];
  const abuse: AbuseRuleEvaluator = {
    evaluate: (check) => {
      evaluated.push(`${check.surface}:${check.text}:${check.locale}`);
      const hit = (options.blockedWords ?? []).find((w) => check.text.toLowerCase().includes(w));
      if (!hit) return Promise.resolve({ matches: [], blocked: false });
      const key = hit === 'admin' ? 'reserved_names' : 'custom.rule';
      return Promise.resolve({
        matches: [{ ruleId: 'r', key, action: 'block_inline' as const }],
        blocked: true,
      });
    },
  };
  /** P-1155: members whose cached deck lists were dropped. */
  const dropped: string[] = [];
  const setup = createMemberSetup({
    store,
    legal: {
      current: (kind, locale) => {
        const id = current[`${kind}/${locale}`];
        return Promise.resolve(docs.find((d) => d.id === id) ?? null);
      },
      byId: (id) => Promise.resolve(docs.find((d) => d.id === id) ?? null),
      version: (kind, locale, version) =>
        Promise.resolve(
          docs.find(
            (d) =>
              d.kind === kind &&
              d.locale === locale &&
              d.version === version &&
              d.status === 'published',
          ) ?? null,
        ),
      published: (kind, locale) =>
        Promise.resolve(
          docs.filter((d) => d.kind === kind && d.locale === locale && d.status === 'published'),
        ),
      asking: (kind, locale) =>
        Promise.resolve(
          docs
            .filter(
              (d) =>
                d.kind === kind &&
                d.locale === locale &&
                d.status === 'published' &&
                d.reacceptFrom !== null &&
                d.reacceptFrom <= NOW,
            )
            .sort((a, b) => b.publishedAt!.getTime() - a.publishedAt!.getTime())[0] ?? null,
        ),
    },
    config: {
      nicknameCooldownDays: () => Promise.resolve(21),
      nicknameHoldDays: () => Promise.resolve(90),
      betaRequiresInvite: () => Promise.resolve(options.betaRequiresInvite ?? true),
    },
    abuse,
    inviteCodeHash: (code) => `h:${code.trim().toUpperCase()}`,
    ...(options.realClock ? {} : { now: () => NOW }),
    deckChanged: (memberId) => (dropped.push(memberId), Promise.resolve()),
  });
  return { setup, state, evaluated, dropped };
};

describe('rules', () => {
  test('blocked names: reserved, then contact details, then any other rule', () => {
    const m = (key: string, action: 'block_inline' | 'flag' = 'block_inline') => ({
      ruleId: 'r',
      key,
      action,
    });
    expect(blockedNameCode([m('custom'), m('reserved_names')])).toBe('reserved');
    expect(blockedNameCode([m('contact_details')])).toBe('contact_details');
    expect(blockedNameCode([m('reserved_names', 'flag'), m('custom')])).toBe('not_allowed');
  });

  test('market verdicts (GAP-MOD03-57)', () => {
    expect(marketVerdict('live', true, false)).toBe('save');
    expect(marketVerdict('beta', false, false)).toBe('save');
    expect(marketVerdict('beta', true, false)).toBe('invite_required');
    expect(marketVerdict('beta', true, true)).toBe('redeem');
    expect(marketVerdict('waitlist', true, true)).toBe('waitlist');
    expect(marketVerdict(null, true, true)).toBe('waitlist');
  });

  test('only location may be withdrawn; C5 needs step 9 and C6 step 10', () => {
    expect(actionAllowed('location', 'withdrawn')).toBe(true);
    expect(actionAllowed('terms', 'withdrawn')).toBe(false);
    expect(actionAllowed('age_18', 'granted')).toBe(true);
    expect(consentStep('terms')).toBe(9);
    expect(consentStep('location')).toBe(10);
  });
});

describe('nickname', () => {
  test('during sign-up the default changes freely, holding the old name', async () => {
    const h = harness({ account: { nicknameChangedAt: new Date(NOW.getTime() - DAY) } });
    await h.setup.setNickname(CALLER, '  Ada   Lovelace ');
    expect(h.state.account!.nickname).toBe('Ada Lovelace');
    expect(h.state.history).toEqual([{ nickname: 'Ada', holdDays: 90 }]);
    expect(h.evaluated).toEqual(['nickname:Ada Lovelace:en']);
  });

  test('sending the current nickname again does nothing', async () => {
    const h = harness();
    await h.setup.setNickname(CALLER, 'Ada');
    expect(h.state.history).toEqual([]);
  });

  test('before C4 it waits in the draft (GAP-MOD03-53)', async () => {
    const h = harness({ account: { hasProfile: false, nickname: null, step: 8 } });
    await h.setup.setNickname(CALLER, 'Ade');
    expect(h.state.draftNickname).toBe('Ade');
    expect(h.state.history).toEqual([]);
  });

  test('an active member without a profile is refused', async () => {
    const h = harness({ account: { status: 'active', hasProfile: false, nickname: null } });
    expect((await problemOf(h.setup.setNickname(CALLER, 'Ade'))).code).toBe('illegal_state');
  });

  test('an active member changes once per cooldown', async () => {
    const recent = new Date(NOW.getTime() - 5 * DAY);
    const h = harness({ account: { status: 'active', nicknameChangedAt: recent } });
    const p = await problemOf(h.setup.setNickname(CALLER, 'Ade'));
    expect(p.code).toBe('cooldown');
    expect(p.details).toEqual({ until: new Date(recent.getTime() + 21 * DAY).toISOString() });

    const old = harness({
      account: { status: 'active', nicknameChangedAt: new Date(NOW.getTime() - 21 * DAY) },
    });
    await old.setup.setNickname(CALLER, 'Ade');
    expect(old.state.account!.nickname).toBe('Ade');

    const never = harness({ account: { status: 'active' } });
    await never.setup.setNickname(CALLER, 'Ade');
    expect(never.state.account!.nickname).toBe('Ade');
  });

  test('the cooldown runs on the real clock by default', async () => {
    const h = harness({
      realClock: true,
      account: { status: 'active', nicknameChangedAt: new Date() },
    });
    expect((await problemOf(h.setup.setNickname(CALLER, 'Ade'))).code).toBe('cooldown');
  });

  test('a name another member holds is unavailable, case ignored', async () => {
    const h = harness({ heldByOthers: ['Tunde'] });
    expect((await problemOf(h.setup.setNickname(CALLER, 'tunde'))).code).toBe(
      'nickname_unavailable',
    );
  });

  test('length, contact details and abuse rules are 422 on nickname', async () => {
    const h = harness({ blockedWords: ['admin', 'badword'] });
    const code = async (raw: string) => fieldOf(await problemOf(h.setup.setNickname(CALLER, raw)));
    expect(await code(' A ')).toEqual(
      expect.objectContaining({ path: 'nickname', code: 'too_short' }),
    );
    expect((await code('A'.repeat(21))).code).toBe('too_long');
    expect((await code('ada@mail.com')).code).toBe('contact_details');
    expect((await code('TheAdmin')).code).toBe('reserved');
    expect((await code('badword1')).code).toBe('not_allowed');
  });

  test('a missing or closed account is refused', async () => {
    expect(
      (await problemOf(harness({ account: null }).setup.setNickname(CALLER, 'Ade'))).code,
    ).toBe('illegal_state');
    expect(
      (
        await problemOf(
          harness({ account: { status: 'suspended' } }).setup.setNickname(CALLER, 'Ade'),
        )
      ).code,
    ).toBe('illegal_state');
  });
});

describe('location', () => {
  const gps = (inviteCode: string | null = null) =>
    ({ source: 'gps', latitude: 6.5244, longitude: 3.3792, preciseOk: true, inviteCode }) as const;

  test('a live city by GPS is saved with the point and its city', async () => {
    const h = harness({ nearest: 1 });
    expect(await h.setup.setLocation(CALLER, gps())).toEqual({ city: CITIES[0]! });
    expect(h.state.location).toEqual({
      source: 'gps',
      point: { latitude: 6.5244, longitude: 3.3792 },
      preciseOk: true,
      city: CITIES[0]!,
    });
  });

  test('a city chosen from the list is saved without a point', async () => {
    const h = harness();
    await h.setup.setLocation(CALLER, { source: 'city', cityId: 1, inviteCode: null });
    expect(h.state.location).toEqual({
      source: 'city',
      point: null,
      preciseOk: false,
      city: CITIES[0]!,
    });
  });

  test('an unknown city is 422 on city_id', async () => {
    const p = await problemOf(
      harness().setup.setLocation(CALLER, { source: 'city', cityId: 99, inviteCode: null }),
    );
    expect(fieldOf(p)).toEqual(expect.objectContaining({ path: 'city_id', code: 'not_allowed' }));
  });

  test('beta: no code is invite_required; a good code is redeemed once; a bad one is 422', async () => {
    const h = harness({ nearest: 2, invites: ['h:LAG-1'] });
    expect((await problemOf(h.setup.setLocation(CALLER, gps()))).code).toBe('invite_required');
    const bad = await problemOf(h.setup.setLocation(CALLER, gps('nope')));
    expect(fieldOf(bad)).toEqual(
      expect.objectContaining({ path: 'invite_code', code: 'not_allowed' }),
    );
    expect(h.state.location).toBeNull();
    await h.setup.setLocation(CALLER, gps(' lag-1 '));
    expect(h.state.redeemed).toEqual(['h:LAG-1']);
    expect(h.state.location?.city).toEqual(CITIES[1]!);
    expect((await problemOf(h.setup.setLocation(CALLER, gps('lag-1')))).code).toBe('validation');
  });

  test('beta without the invite flag is saved', async () => {
    const h = harness({ nearest: 2, betaRequiresInvite: false });
    await h.setup.setLocation(CALLER, gps());
    expect(h.state.location?.city).toEqual(CITIES[1]!);
  });

  test('waitlist, no market, and no city in 50 km are market_waitlist; nothing saved', async () => {
    for (const nearest of [3, 4, null]) {
      const h = harness({ nearest });
      expect((await problemOf(h.setup.setLocation(CALLER, gps('x')))).code).toBe('market_waitlist');
      expect(h.state.location).toBeNull();
    }
  });

  test('an active member moves anywhere (TRX-160 (b))', async () => {
    const h = harness({ nearest: null, account: { status: 'active' } });
    expect(await h.setup.setLocation(CALLER, gps())).toEqual({ city: null });
    expect(h.state.location?.city).toBeNull();
  });

  test('before step 10, or without a profile, it is illegal_state', async () => {
    const early = harness({ nearest: 1, account: { step: 9 } });
    expect((await problemOf(early.setup.setLocation(CALLER, gps()))).code).toBe('illegal_state');
    const noProfile = harness({ nearest: 1, account: { hasProfile: false } });
    expect((await problemOf(noProfile.setup.setLocation(CALLER, gps()))).code).toBe(
      'illegal_state',
    );
    expect([...early.dropped, ...noProfile.dropped]).toEqual([]);
  });

  test('P-1155: a saved location drops the member’s cached deck lists', async () => {
    const h = harness({ nearest: 1, account: { status: 'active' } });
    expect(h.dropped).toEqual([]);
    await h.setup.setLocation(CALLER, gps());
    expect(h.state.location).not.toBeNull();
    expect(h.dropped).toEqual([MEMBER]);
  });
});

describe('consents', () => {
  const consent = (over: Record<string, unknown> = {}) => ({
    kind: 'terms',
    action: 'granted' as const,
    documentId: '0190a5a0-0000-7000-8000-0000000d0015' as string | null,
    version: null as string | null,
    screenCode: 'C5',
    textHash: null,
    ip: '203.0.113.9',
    userAgent: 'test',
    ...over,
  });

  test('a document consent takes the document version', async () => {
    const h = harness({ account: { step: 9 } });
    expect(await h.setup.recordConsent(CALLER, consent())).toEqual({
      id: '0190a5a0-0000-7000-8000-0000000c0001',
      kind: 'terms',
      version: '1.0',
    });
    expect(h.state.consents[0]).toEqual(
      expect.objectContaining({
        kind: 'terms',
        documentId: '0190a5a0-0000-7000-8000-0000000d0015',
        version: '1.0',
        ip: '203.0.113.9',
      }),
    );
    expect(h.state.steps).toEqual([]);
  });

  test('an old document, a stale version or a mismatched one is refused', async () => {
    const h = harness();
    expect(
      (
        await problemOf(
          h.setup.recordConsent(
            CALLER,
            consent({ documentId: '0190a5a0-0000-7000-8000-0000000d0016' }),
          ),
        )
      ).code,
    ).toBe('version_not_current');
    expect((await problemOf(h.setup.recordConsent(CALLER, consent({ version: '0.9' })))).code).toBe(
      'version_not_current',
    );
    const wrongKind = await problemOf(
      h.setup.recordConsent(
        CALLER,
        consent({ documentId: '0190a5a0-0000-7000-8000-0000000d0011' }),
      ),
    );
    expect(fieldOf(wrongKind)).toEqual(
      expect.objectContaining({ path: 'document_id', code: 'not_allowed' }),
    );
    const unknown = await problemOf(h.setup.recordConsent(CALLER, consent({ documentId: 'nope' })));
    expect(fieldOf(unknown).code).toBe('not_allowed');
    const none = await problemOf(h.setup.recordConsent(CALLER, consent({ documentId: null })));
    expect(fieldOf(none)).toEqual(
      expect.objectContaining({ path: 'document_id', code: 'required' }),
    );
    expect(h.state.consents).toEqual([]);
  });

  describe('P-1492 (TRX-1267; GAP-MOD06-40): biometric consent on B3 or B5', () => {
    const NOTICE = '0190a5a0-0000-7000-8000-0000000d00b1';
    const OLD_NOTICE = '0190a5a0-0000-7000-8000-0000000d00b0';
    const docs = [
      ...DOCS,
      doc({ id: NOTICE, kind: 'biometric_notice', version: '1.0' }),
      doc({ id: OLD_NOTICE, kind: 'biometric_notice', version: '0.9' }),
    ];
    const current = { ...CURRENT, 'biometric_notice/en': NOTICE };
    const active = () => harness({ account: { status: 'active' }, docs, current });
    const biometric = (over: Record<string, unknown> = {}) =>
      consent({ kind: 'biometric', documentId: NOTICE, screenCode: 'B5', ...over });

    test("the notice in effect, named by id with no version (mobile's B5 call), is recorded", async () => {
      const h = active();
      expect(await h.setup.recordConsent(CALLER, biometric())).toEqual({
        id: '0190a5a0-0000-7000-8000-0000000c0001',
        kind: 'biometric',
        version: '1.0',
      });
      await h.setup.recordConsent(CALLER, biometric({ screenCode: 'B3', version: '1.0' }));
      expect(
        h.state.consents.map((c) => [c.kind, c.action, c.documentId, c.version, c.screenCode]),
      ).toEqual([
        ['biometric', 'granted', NOTICE, '1.0', 'B5'],
        ['biometric', 'granted', NOTICE, '1.0', 'B3'],
      ]);
      // Never a sign-up step.
      expect(h.state.steps).toEqual([]);
    });

    test('only the notice in effect, on B3 or B5, granted, once sign-up is done; nothing recorded otherwise', async () => {
      const h = active();
      const code = async (over: Record<string, unknown>) => {
        const problem = await problemOf(h.setup.recordConsent(CALLER, biometric(over)));
        return problem.code === 'validation'
          ? `${fieldOf(problem).path}:${fieldOf(problem).code}`
          : problem.code;
      };
      expect({
        stale: await code({ documentId: OLD_NOTICE }),
        versionShown: await code({ version: '0.9' }),
        privacy: await code({ documentId: '0190a5a0-0000-7000-8000-0000000d0011' }),
        none: await code({ documentId: null }),
        screen: await code({ screenCode: 'C5' }),
        withdrawn: await code({ action: 'withdrawn' }),
      }).toEqual({
        stale: 'version_not_current',
        versionShown: 'version_not_current',
        privacy: 'document_id:not_allowed',
        none: 'document_id:required',
        screen: 'screen_code:not_allowed',
        withdrawn: 'action:not_allowed',
      });
      const signingUp = harness({ account: { status: 'onboarding', step: 10 }, docs, current });
      expect((await problemOf(signingUp.setup.recordConsent(CALLER, biometric()))).code).toBe(
        'illegal_state',
      );
      // With no notice in effect, none can be agreed to.
      const noNotice = harness({ account: { status: 'active' }, docs, current: CURRENT });
      expect((await problemOf(noNotice.setup.recordConsent(CALLER, biometric()))).code).toBe(
        'version_not_current',
      );
      expect([
        ...h.state.consents,
        ...signingUp.state.consents,
        ...noNotice.state.consents,
      ]).toEqual([]);
    });
  });

  test('age_18 takes the Terms version and location the Privacy one, in the member locale', async () => {
    const h = harness({ account: { locale: 'fr' } });
    const age = await h.setup.recordConsent(CALLER, consent({ kind: 'age_18', documentId: null }));
    expect(age.version).toBe('1.0'); // no French Terms: English (GAP-MOD03-60)
    const loc = await h.setup.recordConsent(
      CALLER,
      consent({ kind: 'location', documentId: null, screenCode: 'C6' }),
    );
    expect(loc.version).toBe('2.0');
    expect(h.state.consents.map((c) => c.documentId)).toEqual([null, null]);
    const named = await problemOf(h.setup.recordConsent(CALLER, consent({ kind: 'age_18' })));
    expect(fieldOf(named)).toEqual(
      expect.objectContaining({ path: 'document_id', code: 'not_allowed' }),
    );
  });

  test('no source document for a version is 503', async () => {
    const h = harness({ current: {} });
    expect(
      (
        await problemOf(
          h.setup.recordConsent(CALLER, consent({ kind: 'age_18', documentId: null })),
        )
      ).code,
    ).toBe('dependency_unavailable');
  });

  test('other kinds and withdrawing a C5 consent are 422', async () => {
    const h = harness();
    const other = await problemOf(h.setup.recordConsent(CALLER, consent({ kind: 'marketing' })));
    expect(fieldOf(other)).toEqual(expect.objectContaining({ path: 'kind', code: 'not_allowed' }));
    const withdraw = await problemOf(
      h.setup.recordConsent(CALLER, consent({ action: 'withdrawn' })),
    );
    expect(fieldOf(withdraw).path).toBe('action');
    await h.setup.recordConsent(
      CALLER,
      consent({ kind: 'location', action: 'withdrawn', documentId: null }),
    );
    expect(h.state.consents.at(-1)?.action).toBe('withdrawn');
  });

  test('the fourth C5 consent at step 9 moves sign-up to step 10', async () => {
    const h = harness({ account: { step: 9 } });
    await h.setup.recordConsent(CALLER, consent({ kind: 'age_18', documentId: null }));
    await h.setup.recordConsent(CALLER, consent());
    await h.setup.recordConsent(
      CALLER,
      consent({ kind: 'privacy', documentId: '0190a5a0-0000-7000-8000-0000000d0011' }),
    );
    expect(h.state.steps).toEqual([]);
    await h.setup.recordConsent(
      CALLER,
      consent({ kind: 'guidelines', documentId: '0190a5a0-0000-7000-8000-0000000d0007' }),
    );
    expect(h.state.steps).toEqual([10]);
    await h.setup.recordConsent(
      CALLER,
      consent({ kind: 'guidelines', documentId: '0190a5a0-0000-7000-8000-0000000d0007' }),
    );
    expect(h.state.steps).toEqual([10]);
  });

  test('during sign-up C5 needs step 9 and location step 10', async () => {
    const h = harness({ account: { step: 8 } });
    expect((await problemOf(h.setup.recordConsent(CALLER, consent()))).code).toBe('illegal_state');
    const at9 = harness({ account: { step: 9 } });
    expect(
      (
        await problemOf(
          at9.setup.recordConsent(CALLER, consent({ kind: 'location', documentId: null })),
        )
      ).code,
    ).toBe('illegal_state');
  });

  test('an active member records consents at any step', async () => {
    const h = harness({ account: { status: 'active', step: 1 } });
    await h.setup.recordConsent(CALLER, consent({ kind: 'location', documentId: null }));
    expect(h.state.consents).toHaveLength(1);
  });
});

describe('legal read', () => {
  test('serves the locale asked, else English, else 404', async () => {
    const h = harness();
    expect((await h.setup.readLegal('privacy', 'fr')).id).toBe(
      '0190a5a0-0000-7000-8000-0000000d0012',
    );
    expect((await h.setup.readLegal('terms', 'pcm')).id).toBe(
      '0190a5a0-0000-7000-8000-0000000d0015',
    );
    expect((await problemOf(h.setup.readLegal('cookies', 'fr'))).code).toBe('not_found');
    expect((await problemOf(h.setup.readLegal('cookies', 'en'))).code).toBe('not_found');
  });

  test('a named published version, with the same fallback (GAP-MOD16-03, MOD-16-API-01)', async () => {
    const h = harness({
      docs: [
        ...DOCS,
        doc({ id: '0190a5a0-0000-7000-8000-0000000d0014', version: '2.0', status: 'draft' }),
      ],
    });
    expect((await h.setup.readLegal('terms', 'en', '0.9')).id).toBe(
      '0190a5a0-0000-7000-8000-0000000d0016',
    );
    expect((await h.setup.readLegal('terms', 'fr', '0.9')).id).toBe(
      '0190a5a0-0000-7000-8000-0000000d0016',
    );
    expect((await h.setup.readLegal('privacy', 'fr', '2.0')).id).toBe(
      '0190a5a0-0000-7000-8000-0000000d0012',
    );
    // A draft is never served by version; an unknown version is 404 in every locale.
    expect((await problemOf(h.setup.readLegal('terms', 'en', '2.0'))).code).toBe('not_found');
    expect((await problemOf(h.setup.readLegal('terms', 'pcm', '7.0'))).code).toBe('not_found');
  });

  test('the version list: own language, else English, else 404 (GAP-MOD16-03)', async () => {
    const h = harness();
    const fr = await h.setup.listLegalVersions('privacy', 'fr');
    expect(fr.locale).toBe('fr');
    expect(fr.versions.map((d) => d.id)).toEqual(['0190a5a0-0000-7000-8000-0000000d0012']);
    const pcm = await h.setup.listLegalVersions('terms', 'pcm');
    expect(pcm.locale).toBe('en');
    expect(pcm.versions.map((d) => d.id)).toEqual([
      '0190a5a0-0000-7000-8000-0000000d0015',
      '0190a5a0-0000-7000-8000-0000000d0016',
    ]);
    expect((await h.setup.listLegalVersions('terms', 'en')).locale).toBe('en');
    expect((await problemOf(h.setup.listLegalVersions('cookies', 'fr'))).code).toBe('not_found');
    expect((await problemOf(h.setup.listLegalVersions('cookies', 'en'))).code).toBe('not_found');
  });
});

describe('re-acceptance (MOD-16-API-01b; rule 8; GAP-MOD16-02, GAP-MOD16-14)', () => {
  const at = (days: number) => new Date(NOW.getTime() + days * DAY);
  // Terms 2.0: published 20 days ago, asked from 3 days ago, in effect in 5 days.
  const windowed = doc({
    id: '0190a5a0-0000-7000-8000-0000000d0013',
    version: '2.0',
    publishedAt: at(-20),
    reacceptFrom: at(-3),
    effectiveAt: at(5),
    isMaterialChange: true,
    changeSummary: 'New safety section',
  });
  const consent = (over: Record<string, unknown> = {}) => ({
    kind: 'terms',
    action: 'granted' as const,
    documentId: '0190a5a0-0000-7000-8000-0000000d0013' as string | null,
    version: null as string | null,
    screenCode: 'LG1',
    textHash: null,
    ip: null,
    userAgent: null,
    ...over,
  });

  test('the window: from reaccept_from (inclusive) until effective_at (exclusive), published only', () => {
    const dates = { status: 'published', reacceptFrom: at(-1), effectiveAt: at(1) };
    expect(inReacceptWindow(dates, NOW)).toBe(true);
    expect(inReacceptWindow({ ...dates, reacceptFrom: NOW }, NOW)).toBe(true);
    expect(inReacceptWindow({ ...dates, effectiveAt: NOW }, NOW)).toBe(false);
    expect(inReacceptWindow({ ...dates, reacceptFrom: at(1), effectiveAt: at(2) }, NOW)).toBe(
      false,
    );
    expect(inReacceptWindow({ ...dates, reacceptFrom: null }, NOW)).toBe(false);
    expect(inReacceptWindow({ ...dates, effectiveAt: null }, NOW)).toBe(false);
    expect(inReacceptWindow({ ...dates, status: 'draft' }, NOW)).toBe(false);
  });

  test('versions compare by number; due unless this version or a later one is granted; blocking once in effect', () => {
    expect(compareLegalVersions('1.10', '1.9')).toBeGreaterThan(0);
    expect(compareLegalVersions('1.9', '2.0')).toBeLessThan(0);
    expect(compareLegalVersions('2.0', '2.0')).toBe(0);
    const granted = (version: string) => ({ kind: 'terms', action: 'granted' as const, version });
    expect(reacceptDue('2.0', undefined)).toBe(true);
    expect(reacceptDue('2.0', granted('1.0'))).toBe(true);
    expect(reacceptDue('2.0', granted('2.0'))).toBe(false);
    expect(reacceptDue('2.0', granted('2.1'))).toBe(false);
    expect(reacceptDue('2.0', { ...granted('2.0'), action: 'withdrawn' })).toBe(true);
    expect(reacceptBlocking(null, NOW)).toBe(true);
    expect(reacceptBlocking(NOW, NOW)).toBe(true);
    expect(reacceptBlocking(at(1), NOW)).toBe(false);
  });

  test('POST /consents in the window: the pending version and the one in effect are both accepted, append-only', async () => {
    const h = harness({ account: { status: 'active' }, docs: [...DOCS, windowed] });
    expect(await h.setup.recordConsent(CALLER, consent())).toEqual({
      id: '0190a5a0-0000-7000-8000-0000000c0001',
      kind: 'terms',
      version: '2.0',
    });
    expect(await h.setup.recordConsent(CALLER, consent({ version: '2.0' }))).toMatchObject({
      version: '2.0',
    });
    expect(
      await h.setup.recordConsent(
        CALLER,
        consent({ documentId: '0190a5a0-0000-7000-8000-0000000d0015' }),
      ),
    ).toMatchObject({ version: '1.0' });
    // Each acceptance is a new row; nothing is changed.
    expect(h.state.consents.map((c) => [c.documentId, c.version])).toEqual([
      ['0190a5a0-0000-7000-8000-0000000d0013', '2.0'],
      ['0190a5a0-0000-7000-8000-0000000d0013', '2.0'],
      ['0190a5a0-0000-7000-8000-0000000d0015', '1.0'],
    ]);
  });

  test('POST /consents outside the window, or any other version: version_not_current', async () => {
    const early = doc({
      ...windowed,
      id: '0190a5a0-0000-7000-8000-0000000d0002',
      reacceptFrom: at(1),
      effectiveAt: at(5),
    });
    const over = doc({
      ...windowed,
      id: '0190a5a0-0000-7000-8000-0000000d0009',
      reacceptFrom: at(-10),
      effectiveAt: at(-1),
    });
    const noEffective = doc({
      ...windowed,
      id: '0190a5a0-0000-7000-8000-0000000d0008',
      effectiveAt: null,
    });
    const draft = doc({ ...windowed, id: '0190a5a0-0000-7000-8000-0000000d0001', status: 'draft' });
    const h = harness({
      account: { status: 'active' },
      docs: [...DOCS, windowed, early, over, noEffective, draft],
    });
    for (const id of [
      '0190a5a0-0000-7000-8000-0000000d0002',
      '0190a5a0-0000-7000-8000-0000000d0009',
      '0190a5a0-0000-7000-8000-0000000d0008',
      '0190a5a0-0000-7000-8000-0000000d0001',
      '0190a5a0-0000-7000-8000-0000000d0016',
    ]) {
      expect(
        (await problemOf(h.setup.recordConsent(CALLER, consent({ documentId: id })))).code,
      ).toBe('version_not_current');
    }
    // A stale `version` with the pending document is refused too.
    expect((await problemOf(h.setup.recordConsent(CALLER, consent({ version: '1.0' })))).code).toBe(
      'version_not_current',
    );
    expect(h.state.consents).toEqual([]);
  });

  test('legal block: nothing asked, nothing pending', async () => {
    const h = harness({ account: { status: 'active' } });
    expect(await h.setup.legalPending(CALLER)).toEqual({ pending: [] });
  });

  test('legal block: asked and not accepted is pending, not blocking before effective_at; accepting clears it', async () => {
    const h = harness({
      account: { status: 'active' },
      docs: [...DOCS, windowed],
      priorConsents: [{ kind: 'terms', action: 'granted', version: '1.0' }],
    });
    expect(await h.setup.legalPending(CALLER)).toEqual({
      pending: [
        {
          kind: 'terms',
          version: '2.0',
          reaccept_from: at(-3).toISOString(),
          effective_at: at(5).toISOString(),
          blocking: false,
        },
      ],
    });
    await h.setup.recordConsent(CALLER, consent());
    expect(await h.setup.legalPending(CALLER)).toEqual({ pending: [] });
  });

  test('legal block: accepting the version in effect during the window leaves the new one pending (GAP-MOD16-23)', async () => {
    const h = harness({ account: { status: 'active' }, docs: [...DOCS, windowed] });
    // A grant of 1.0 (the version in effect) is accepted, but it does not accept 2.0.
    expect(
      await h.setup.recordConsent(
        CALLER,
        consent({ documentId: '0190a5a0-0000-7000-8000-0000000d0015' }),
      ),
    ).toMatchObject({ version: '1.0' });
    expect((await h.setup.legalPending(CALLER)).pending).toEqual([
      expect.objectContaining({ kind: 'terms', version: '2.0', blocking: false }),
    ]);
    // Accepting 2.0 clears it; a later grant of 1.0 makes 2.0 pending again (newest row wins).
    await h.setup.recordConsent(CALLER, consent());
    expect(await h.setup.legalPending(CALLER)).toEqual({ pending: [] });
    await h.setup.recordConsent(
      CALLER,
      consent({ documentId: '0190a5a0-0000-7000-8000-0000000d0015' }),
    );
    expect((await h.setup.legalPending(CALLER)).pending.map((p) => p.version)).toEqual(['2.0']);
  });

  test('legal block: blocking after effective_at or with none; a later grant clears it; read-only for any status', async () => {
    const inEffect = doc({
      ...windowed,
      id: '0190a5a0-0000-7000-8000-0000000d0010',
      kind: 'privacy',
      version: '3.0',
      reacceptFrom: at(-10),
      effectiveAt: at(-1),
    });
    const noDate = doc({
      ...windowed,
      id: '0190a5a0-0000-7000-8000-0000000d0006',
      kind: 'guidelines',
      version: '2.0',
      effectiveAt: null,
    });
    const h = harness({
      account: { status: 'suspended' },
      docs: [...DOCS, inEffect, noDate],
      priorConsents: [
        { kind: 'privacy', action: 'granted', version: '2.1' },
        { kind: 'guidelines', action: 'granted', version: '1.3' },
      ],
    });
    const { pending } = await h.setup.legalPending(CALLER);
    expect(pending.map((p) => [p.kind, p.version, p.blocking, p.effective_at])).toEqual([
      ['privacy', '3.0', true, at(-1).toISOString()],
      ['guidelines', '2.0', true, null],
    ]);
    expect(h.state.consents).toEqual([]);
    expect(h.state.steps).toEqual([]);
    const later = harness({
      account: { status: 'active' },
      docs: [...DOCS, inEffect],
      priorConsents: [{ kind: 'privacy', action: 'granted', version: '3.1' }],
    });
    expect(await later.setup.legalPending(CALLER)).toEqual({ pending: [] });
  });

  test('legal block: own language, else English; the later publication wins, own language on a tie', async () => {
    const enNew = doc({
      ...windowed,
      id: '0190a5a0-0000-7000-8000-0000000d0003',
      publishedAt: at(-15),
    });
    const frOld = doc({
      ...windowed,
      id: '0190a5a0-0000-7000-8000-0000000d0004',
      locale: 'fr',
      version: '1.5',
      publishedAt: at(-30),
    });
    const fr = harness({
      account: { locale: 'fr', status: 'active' },
      docs: [...DOCS, enNew, frOld],
    });
    expect((await fr.setup.legalPending(CALLER)).pending.map((p) => p.version)).toEqual(['2.0']);
    const frSame = doc({
      ...windowed,
      id: '0190a5a0-0000-7000-8000-0000000d0005',
      locale: 'fr',
      reacceptFrom: at(-2),
    });
    const tie = harness({
      account: { locale: 'fr', status: 'active' },
      docs: [...DOCS, windowed, frSame],
    });
    expect((await tie.setup.legalPending(CALLER)).pending[0]!.reaccept_from).toBe(
      at(-2).toISOString(),
    );
    const onlyOwn = harness({
      account: { locale: 'fr', status: 'active' },
      docs: [...DOCS, frOld],
    });
    expect((await onlyOwn.setup.legalPending(CALLER)).pending.map((p) => p.version)).toEqual([
      '1.5',
    ]);
  });

  test('legal block: a gone account is unauthenticated', async () => {
    const h = harness({ account: null });
    expect((await problemOf(h.setup.legalPending(CALLER))).code).toBe('unauthenticated');
  });
});

describe('routes', () => {
  const ports = (signedIn: boolean): MemberAuthPorts => ({
    tokens: {
      verify: (token) =>
        Promise.resolve(
          signedIn && token === 'good'
            ? { memberId: MEMBER, sessionId: SESSION, clientKind: 'app' }
            : null,
        ),
    },
    denyList: { isDenied: () => Promise.resolve(false) },
    recentAuth: { isRecent: () => Promise.resolve(false) },
    accountStatus: { statusOf: () => Promise.resolve('onboarding') },
  });

  /** `member.location` (migration 0301) in memory: `max` an hour per member. */
  const locationLimits = (max = 20): RateLimits => ({
    policies: {
      get: (key) =>
        key === 'member.location'
          ? ({
              key,
              scope: 'account',
              maxRequests: max,
              windowSeconds: 3600,
              lockoutSeconds: null,
              algorithm: 'sliding_window',
              isActive: true,
            } as RateLimitPolicy)
          : undefined,
      reload: () => Promise.resolve(),
      loaded: true,
    },
    limiter: createMemoryRateLimiter(),
  });

  const appWith = (setup?: MemberSetup, signedIn = true, rateLimits = locationLimits()) => {
    const app = createRouter();
    app.use('*', requestContext(createLogger('error')));
    app.onError(errorHandler);
    app.notFound(notFoundHandler);
    const v1 = createRouter().basePath('/v1') as Router;
    mountMemberSetupRoutes(v1, {
      guards: createMemberGuards(ports(signedIn)),
      rateLimits,
      ...(setup ? { setup } : {}),
    });
    app.route('/', v1);
    // MOD-16-API-01 (GAP-MOD16-19, TRX-021): the version list is on the public surface.
    const pub = createRouter().basePath('/public/v1') as Router;
    mountPublicLegalRoutes(pub, { ...(setup ? { setup } : {}) });
    app.route('/', pub);
    return app;
  };

  const call = (
    app: ReturnType<typeof appWith>,
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    app.request(`/v1${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer good', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  test('PUT /me/nickname answers 204', async () => {
    const h = harness();
    const res = await call(appWith(h.setup), 'PUT', '/me/nickname', { nickname: 'Ade' });
    expect(res.status).toBe(204);
    expect(h.state.account!.nickname).toBe('Ade');
  });

  test('PUT /me/location by GPS and by city', async () => {
    const h = harness({ nearest: 1 });
    const app = appWith(h.setup);
    const res = await call(app, 'PUT', '/me/location', {
      source: 'gps',
      latitude: 6.5,
      longitude: 3.4,
      precise_ok: false,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      city: { id: 1, name: 'Lagos', country: 'NG' },
      market_status: 'live',
    });
    const byCity = await call(app, 'PUT', '/me/location', {
      source: 'city',
      city_id: 2,
      invite_code: 'x',
    });
    expect(byCity.status).toBe(422);
    const active = harness({ account: { status: 'active' } });
    const none = await call(appWith(active.setup), 'PUT', '/me/location', {
      source: 'gps',
      latitude: 0,
      longitude: 0,
      precise_ok: true,
    });
    expect(await none.json()).toEqual({ city: null, market_status: null });
  });

  test('PUT /me/location is limited by member.location: the 21st save within the hour is 429 rate_limited (P-1032)', async () => {
    const h = harness({ nearest: 1 });
    const app = appWith(h.setup);
    const gps = { source: 'gps', latitude: 6.5, longitude: 3.4, precise_ok: false };
    for (let i = 1; i <= 20; i++) {
      expect((await call(app, 'PUT', '/me/location', gps)).status).toBe(200);
    }
    const refused = await call(app, 'PUT', '/me/location', gps);
    expect(refused.status).toBe(429);
    expect(((await refused.json()) as { reason: string }).reason).toBe('rate_limited');
    // The other setup routes are not counted.
    expect((await call(app, 'PUT', '/me/nickname', { nickname: 'Ade' })).status).toBe(204);
  });

  test('POST /consents answers 201 and keeps a valid IP and the user agent', async () => {
    const h = harness();
    const app = appWith(h.setup);
    const res = await call(
      app,
      'POST',
      '/consents',
      {
        kind: 'terms',
        action: 'granted',
        document_id: '01936f8e-0000-7000-8000-00000000aaaa',
        screen_code: 'C5',
      },
      { 'cf-connecting-ip': '198.51.100.4', 'user-agent': 'UA/1' },
    );
    expect(res.status).toBe(422); // not a known document
    const ok = await call(
      app,
      'POST',
      '/consents',
      { kind: 'age_18', action: 'granted', screen_code: 'C5', text_hash: 'a'.repeat(64) },
      { 'cf-connecting-ip': '198.51.100.4', 'user-agent': 'UA/1' },
    );
    expect(ok.status).toBe(201);
    expect(await ok.json()).toEqual({
      id: '0190a5a0-0000-7000-8000-0000000c0001',
      kind: 'age_18',
      version: '1.0',
    });
    expect(h.state.consents[0]).toEqual(
      expect.objectContaining({
        ip: '198.51.100.4',
        userAgent: 'UA/1',
        textHash: 'a'.repeat(64),
        version: '1.0',
      }),
    );
    await call(
      app,
      'POST',
      '/consents',
      { kind: 'age_18', action: 'granted', screen_code: 'C5', version: '1.0' },
      {
        'cf-connecting-ip': 'unknown',
      },
    );
    expect(h.state.consents[1]).toEqual(expect.objectContaining({ ip: null }));
    // P-1332 (TRX-1106): values made of address characters that are not addresses are not kept.
    for (const ip of ['1.2.3', '999.1.1.1', '1.2.3.4.5', 'abc', '::g']) {
      const res = await call(
        app,
        'POST',
        '/consents',
        { kind: 'age_18', action: 'granted', screen_code: 'C5', version: '1.0' },
        { 'cf-connecting-ip': ip },
      );
      expect(res.status).toBe(201);
      expect(h.state.consents.at(-1)).toEqual(expect.objectContaining({ ip: null }));
    }
  });

  test('GET /legal/{kind} is public and falls back to English', async () => {
    const app = appWith(harness().setup, false);
    const res = await app.request('/v1/legal/terms?locale=pcm');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      id: '0190a5a0-0000-7000-8000-0000000d0015',
      kind: 'terms',
      locale: 'en',
      version: '1.0',
      title: 'Terms',
      short_version_md: 'Short',
      body_md: 'Body',
      status: 'published',
      published_at: '2026-11-01T00:00:00.000Z',
      effective_at: null,
      is_material_change: false,
      reaccept_from: null,
      change_summary: null,
    });
    expect((await app.request('/v1/legal/privacy')).status).toBe(200);
    expect((await app.request('/v1/legal/cookies')).status).toBe(404);
    expect((await app.request('/v1/legal/nonsense')).status).toBe(422);
    const effective = harness({ docs: [doc({ effectiveAt: new Date('2026-11-15T00:00:00Z') })] });
    const body = (await (await appWith(effective.setup).request('/v1/legal/terms')).json()) as {
      effective_at: string;
    };
    expect(body.effective_at).toBe('2026-11-15T00:00:00.000Z');
  });

  test('GET /legal/{kind} carries the re-accept fields and reads a named version (MOD-16-API-01)', async () => {
    const material = doc({
      id: '0190a5a0-0000-7000-8000-0000000d0013',
      version: '2.0',
      isMaterialChange: true,
      reacceptFrom: new Date('2026-12-01T00:00:00Z'),
      effectiveAt: new Date('2026-12-15T00:00:00Z'),
      changeSummary: 'New section on safety',
    });
    const app = appWith(harness({ docs: [...DOCS, material] }).setup, false);
    const res = await app.request('/v1/legal/terms?version=2.0');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      id: '0190a5a0-0000-7000-8000-0000000d0013',
      version: '2.0',
      is_material_change: true,
      reaccept_from: '2026-12-01T00:00:00.000Z',
      effective_at: '2026-12-15T00:00:00.000Z',
      change_summary: 'New section on safety',
    });
    expect((await app.request('/v1/legal/terms?version=9.9')).status).toBe(404);
    const bad = await app.request('/v1/legal/terms?version=v2');
    expect(bad.status).toBe(422);
    expect(await bad.json()).toMatchObject({ errors: [{ path: 'version' }] });
  });

  test('GET /public/v1/legal/{kind}/versions: no credential, newest first, the locale served, cached 60 s (GAP-MOD16-19)', async () => {
    const app = appWith(harness().setup, false);
    const res = await app.request('/public/v1/legal/terms/versions?locale=fr');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=60');
    expect(await res.json()).toEqual({
      kind: 'terms',
      locale: 'en',
      versions: [
        {
          id: '0190a5a0-0000-7000-8000-0000000d0015',
          version: '1.0',
          title: 'Terms',
          published_at: '2026-11-01T00:00:00.000Z',
          effective_at: null,
          is_material_change: false,
          change_summary: null,
        },
        {
          id: '0190a5a0-0000-7000-8000-0000000d0016',
          version: '0.9',
          title: 'Terms',
          published_at: '2026-11-01T00:00:00.000Z',
          effective_at: null,
          is_material_change: false,
          change_summary: null,
        },
      ],
    });
    const effective = appWith(
      harness({
        docs: [doc({ effectiveAt: new Date('2026-11-15T00:00:00Z'), changeSummary: 'Typo' })],
      }).setup,
      false,
    );
    expect(
      (
        (await (await effective.request('/public/v1/legal/terms/versions')).json()) as {
          versions: { effective_at: string; change_summary: string }[];
        }
      ).versions[0],
    ).toMatchObject({ effective_at: '2026-11-15T00:00:00.000Z', change_summary: 'Typo' });
    expect((await app.request('/public/v1/legal/cookies/versions')).status).toBe(404);
    expect((await app.request('/public/v1/legal/nonsense/versions')).status).toBe(422);
    // Not on the member surface any more (TRX-021 outranks the plan's /v1 path).
    expect((await app.request('/v1/legal/terms/versions')).status).toBe(404);
  });

  test('member calls need a session; every call is 503 when unwired', async () => {
    const signedOut = appWith(harness().setup, false);
    expect((await call(signedOut, 'PUT', '/me/nickname', { nickname: 'Ade' })).status).toBe(401);
    const unwired = appWith();
    expect((await call(unwired, 'PUT', '/me/nickname', { nickname: 'Ade' })).status).toBe(503);
    expect(
      (await call(unwired, 'PUT', '/me/location', { source: 'city', city_id: 1 })).status,
    ).toBe(503);
    expect(
      (
        await call(unwired, 'POST', '/consents', {
          kind: 'age_18',
          action: 'granted',
          screen_code: 'C5',
        })
      ).status,
    ).toBe(503);
    expect((await unwired.request('/v1/legal/terms')).status).toBe(503);
    expect((await unwired.request('/public/v1/legal/terms/versions')).status).toBe(503);
  });
});
