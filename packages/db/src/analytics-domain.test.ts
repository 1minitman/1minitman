import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { assertRange, type MemberCell, type RateCell } from './analytics-cells';
import { badgeMeasures } from './analytics-badge';
import { funnel, type FunnelQuery } from './analytics-funnel';
import { markets } from './analytics-markets';
import { matchingHealth } from './analytics-matching';
import { paidMeasures } from './analytics-paid';
import { revenueForCountry } from './analytics-reads';
import { MAX_RETENTION_PERIODS, retention } from './analytics-retention';
import { safetyKpis } from './analytics-safety';
import type { AnalyticsScope } from './analytics-scope';
import { createDatabase, type Database } from './client';
import { databaseReady } from './test-env';
import {
  BIG_COUNTRY,
  type DomainFixture,
  loadDomainFixture,
  refreshAnalyticsViews,
  SMALL_COUNTRY,
} from './test-fixtures-analytics';
import { type Tx, withAdminTx } from './transactions';

// MOD-18-API-04 (P-0606): every domain-table metric against the domain fixture, read as
// `app_admin_api` (coordinator, 16 Dec 2026: admin API only), with the known answers worked out by
// hand below from the fixture's description (test-fixtures-analytics.ts), never by a read. One
// owner transaction, rolled back: the owner loads the fixture and refreshes the views, then the
// reads run under `SET LOCAL ROLE app_admin_api`. The made-up countries hold only fixture rows, so
// a read narrowed to them is exact on a shared database.

const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });

class Rollback extends Error {}

const shown = (value: number): MemberCell => ({ value, suppressed: false });
const SUP: MemberCell = { value: null, suppressed: true };
const rate = (numerator: number, denominator: number, value: number | null): RateCell => ({
  numerator,
  denominator,
  rate: value,
  suppressed: false,
});
const RSUP: RateCell = { numerator: null, denominator: null, rate: null, suppressed: true };

const XC: AnalyticsScope[] = [{ kind: 'country', value: BIG_COUNTRY }];
const BOTH: AnalyticsScope[] = [...XC, { kind: 'country', value: SMALL_COUNTRY }];
const QUEUE_ONLY: AnalyticsScope[] = [{ kind: 'queue', value: 'reports' }];
const GLOBAL: AnalyticsScope[] = [{ kind: 'global', value: null }];

type Reads = Awaited<ReturnType<typeof readAll>>;

const readAll = async (tx: Tx, f: DomainFixture) => {
  const cohort = { from: f.cohortDay, to: f.cohortDay };
  const week = { from: f.cohortDay, to: f.day(6) };
  const twoWeeks = { from: f.cohortDay, to: f.day(13) };
  const city: AnalyticsScope[] = [{ kind: 'city', value: String(f.cityId) }];
  const fun = (q: Partial<FunnelQuery>) =>
    funnel(tx, { range: cohort, withinDays: 30, scopes: XC, ...q });
  return {
    role: ((await tx.execute(sql`SELECT current_user AS who`)) as unknown as { who: string }[])[0]!
      .who,
    funnel30: await fun({}),
    funnel7: await fun({ withinDays: 7 }),
    funnel90: await fun({ withinDays: 90 }),
    funnelByPath: await fun({ breakdown: 'signup_path' }),
    funnelByPlatform: await fun({ breakdown: 'platform' }),
    funnelCity: await fun({ scopes: city }),
    funnelQueue: await fun({ scopes: QUEUE_ONLY }),
    funnelBothByCountry: await fun({ scopes: BOTH, breakdown: 'country' }),
    funnelGlobalByCountry: await fun({ scopes: GLOBAL, breakdown: 'country' }),
    retentionSignup: await retention(tx, {
      range: cohort,
      cohort: 'week',
      basis: 'signup',
      periods: 4,
      scopes: XC,
    }),
    retentionVerified: await retention(tx, {
      range: twoWeeks,
      cohort: 'week',
      basis: 'verified',
      periods: 4,
      scopes: XC,
    }),
    matching: await matchingHealth(tx, { range: week, scopes: XC }),
    matchingSmall: await matchingHealth(tx, { range: week, scopes: BOTH, country: SMALL_COUNTRY }),
    matchingQueue: await matchingHealth(tx, { range: week, scopes: QUEUE_ONLY }),
    safety: await safetyKpis(tx, { range: week, scopes: XC }),
    safetySmall: await safetyKpis(tx, {
      range: week,
      scopes: [{ kind: 'country', value: SMALL_COUNTRY }],
    }),
    badge: await badgeMeasures(tx, { range: week, scopes: XC }),
    paid: await paidMeasures(tx, { range: twoWeeks, scopes: XC }),
    paidLastMonth: await paidMeasures(tx, { range: f.lastMonth, scopes: XC }),
    paidTwoMonths: await paidMeasures(tx, {
      range: { from: f.monthBeforeLast.from, to: f.lastMonth.to },
      scopes: XC,
    }),
    marketsBoth: await markets(tx, { range: week, scopes: BOTH }),
    marketsBig: await markets(tx, { range: week, scopes: XC }),
    marketsQueue: await markets(tx, { range: week, scopes: QUEUE_ONLY }),
    revenueBadgeDay: await revenueForCountry(tx, { from: f.day(3), to: f.day(3) }, BIG_COUNTRY),
    revenueOneSale: await revenueForCountry(tx, { from: f.day(5), to: f.day(5) }, BIG_COUNTRY),
    devicesPlatform: (
      (await tx.execute(sql`
        SELECT has_column_privilege('app_admin_api', 'devices', 'platform', 'SELECT') AS ok`)) as unknown as {
        ok: boolean;
      }[]
    )[0]!.ok,
  };
};

describe.skipIf(!ready)(
  'MOD-18 domain-table metrics on the domain fixture, as app_admin_api',
  () => {
    let owner: Database;
    const run = crypto
      .randomUUID()
      .slice(0, 8)
      .replace(/[0-9]/g, (d) => 'ghijklmnop'[Number(d)]!);
    let seen: Reads & { fixture: DomainFixture };

    beforeAll(async () => {
      owner = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 1 });
      try {
        await withAdminTx(owner, async (tx) => {
          const fixture = await loadDomainFixture(tx, run);
          await refreshAnalyticsViews(tx);
          await tx.execute(sql`SET LOCAL ROLE app_admin_api`);
          seen = { fixture, ...(await readAll(tx, fixture)) };
          throw new Rollback();
        });
      } catch (error) {
        if (!(error instanceof Rollback)) throw error;
      }
      // P-0626: the fixture, the view refresh and some 25 reads run in one transaction on one
      // connection; a loaded runner took over bun's 5 s default for a hook.
    }, 60_000);
    afterAll(async () => {
      await owner.close();
    });

    test('every read ran as app_admin_api, which reads devices.platform', () => {
      expect(seen.role).toBe('app_admin_api');
      expect(seen.devicesPlatform).toBe(true);
    });

    // Funnel, XC, cohort day, within 30 days. Sign-up 20; onboarded 0–17 = 18; verified and
    // onboarded 0–13, 16 and 17 = 16; first match 0–13 = 14; first intro 0–9 and
    // 12–13 = 12; first open chat 0–9 = 10 (12–13's chat is a request); paid 0 and 2–9 = 9 (<10: 1's Premium
    // is on day 35, and the Black Badges on day 3 are not paid).
    test('funnel: an ordered funnel within 30 days; conversions step on step', () => {
      expect(seen.funnel30.segments).toEqual([]);
      expect(seen.funnel30.total.map((s) => s.members)).toEqual([
        shown(20),
        shown(18),
        shown(16),
        shown(14),
        shown(12),
        shown(10),
        SUP,
      ]);
      expect(seen.funnel30.total.map((s) => s.conversion)).toEqual([
        null,
        0.9,
        0.8889,
        0.875,
        0.8571,
        0.8333,
        null,
      ]);
    });

    // Within 90 days, 1's Premium on day 35 counts: paid 0–9 = 10.
    test('funnel: within 90 days the day-35 purchase counts', () => {
      expect(seen.funnel90.total.map((s) => s.members)).toEqual([
        shown(20),
        shown(18),
        shown(16),
        shown(14),
        shown(12),
        shown(10),
        shown(10),
      ]);
      expect(seen.funnel90.total.map((s) => s.conversion)).toEqual([
        null,
        0.9,
        0.8889,
        0.875,
        0.8571,
        0.8333,
        1,
      ]);
    });

    // Within 7 days: 16 onboards exactly 7 days after signing up (counted), 17 a minute later (not):
    // onboarded 0–16 = 17. 12 and 13 verify on day 10 and 17 onboards too late, so verified =
    // 0–11 and 16 = 13, and match
    // 0–11 = 12, intro 0–9 = 10, chat 10, paid 9.
    test('funnel: within 7 days drops the step reached on day 10', () => {
      expect(seen.funnel7.total.map((s) => s.members)).toEqual([
        shown(20),
        shown(17),
        shown(13),
        shown(12),
        shown(10),
        shown(10),
        SUP,
      ]);
      expect(seen.funnel7.total.map((s) => s.conversion)).toEqual([
        null,
        0.85,
        0.7647,
        0.9231,
        0.8333,
        1,
        null,
      ]);
    });

    // By sign-up path: e-mail 0–9 reach every step to chat (10 each), paid 9; Google 10–19: onboarded 10–15 (6),
    // verified 10–13 (4), matched 10–13 (4), intro 12–13 (2), no open chat. The total shows a step
    // only where no path's cell is suppressed: sign-up (10 + 10) and chat (10 + 0).
    test('funnel by sign-up path: segment cells, and totals withheld where they would reveal one', () => {
      const [email, google] = seen.funnelByPath.segments;
      expect(email!.segment).toBe('email');
      expect(email!.steps.map((s) => s.members)).toEqual([...Array(6).fill(shown(10)), SUP]);
      expect(google!.segment).toBe('google');
      expect(google!.steps.map((s) => s.members)).toEqual([
        shown(10),
        SUP,
        SUP,
        SUP,
        SUP,
        shown(0),
        shown(0),
      ]);
      expect(google!.steps.map((s) => s.conversion)).toEqual(Array(7).fill(null));
      expect(seen.funnelByPath.total.map((s) => s.members)).toEqual([
        shown(20),
        null,
        null,
        null,
        null,
        shown(10),
        null,
      ]);
      expect(seen.funnelByPath.total.map((s) => s.conversion)).toEqual(Array(7).fill(null));
    });

    // By platform (first device): iOS 0–11 (0's later Android device does not move it); Android
    // 12–17 (6); unknown 18–19 (2), kept, so the funnel still adds up.
    test('funnel by platform: the first device’s platform; members without one are unknown', () => {
      const by = Object.fromEntries(
        seen.funnelByPlatform.segments.map((s) => [s.segment, s.steps]),
      );
      expect(Object.keys(by)).toEqual(['android', 'ios', 'unknown']);
      expect(by.ios!.map((s) => s.members)).toEqual([
        shown(12),
        shown(12),
        shown(12),
        shown(12),
        shown(10),
        shown(10),
        SUP,
      ]);
      expect(by.android![0]!.members).toEqual(SUP);
      expect(by.unknown![0]!.members).toEqual(SUP);
      expect(seen.funnelByPlatform.total[0]!.members).toBeNull();
    });

    // City grant: members 0–9 live in the fixture city.
    test('scope: a city grant reads the city’s members only', () => {
      expect(seen.funnelCity.total.map((s) => s.members)).toEqual([
        ...Array(6).fill(shown(10)),
        SUP,
      ]);
    });

    test('scope: a queue-only grant reads empty aggregates', () => {
      expect(seen.funnelQueue.total.map((s) => s.members)).toEqual(Array(7).fill(shown(0)));
      expect(seen.funnelQueue.total.map((s) => s.conversion)).toEqual(Array(7).fill(null));
    });

    // XC and XD grants, by country: XD's 4 sign-ups are suppressed, so the sign-up total is
    // withheld; XC's row equals the XC-only read. A global grant sees XC the same.
    test('scope: two country grants see both, and only both; global sees XC the same', () => {
      expect(seen.funnelBothByCountry.segments.map((s) => s.segment)).toEqual([
        BIG_COUNTRY,
        SMALL_COUNTRY,
      ]);
      expect(seen.funnelBothByCountry.segments[0]!.steps).toEqual(seen.funnel30.total as never);
      expect(seen.funnelBothByCountry.segments[1]!.steps[0]!.members).toEqual(SUP);
      expect(seen.funnelBothByCountry.total[0]!.members).toBeNull();
      const globalXc = seen.funnelGlobalByCountry.segments.find((s) => s.segment === BIG_COUNTRY);
      expect(globalXc!.steps).toEqual(seen.funnel30.total as never);
    });

    // Retention by sign-up week: 20 members; week 0 (day 1) 0–14 = 15 → 0.75; week 1 (day 8)
    // 0–11 = 12 → 0.6; week 2 (day 15) 0–4 = 5 (<10); week 3 none → 0.
    test('retention: the sign-up cohort’s weeks', () => {
      expect(seen.retentionSignup).toEqual([
        {
          cohort: seen.fixture.cohortDay,
          size: shown(20),
          periods: [
            { n: 0, active: shown(15), share: 0.75 },
            { n: 1, active: shown(12), share: 0.6 },
            { n: 2, active: SUP, share: null },
            { n: 3, active: shown(0), share: 0 },
          ],
        },
      ]);
    });

    // By verified week: 0–11, 16 and 17 verify on day 2 (14; active weeks 0 and 1: 0–11 = 12 →
    // 0.8571); 12 and 13 on day 10, the next week (2, suppressed; never active again).
    test('retention: verified cohorts by week, a small cohort suppressed', () => {
      expect(seen.retentionVerified).toEqual([
        {
          cohort: seen.fixture.cohortDay,
          size: shown(14),
          periods: [
            { n: 0, active: shown(12), share: 0.8571 },
            { n: 1, active: shown(12), share: 0.8571 },
            { n: 2, active: SUP, share: null },
            { n: 3, active: shown(0), share: 0 },
          ],
        },
        {
          cohort: seen.fixture.day(7),
          size: SUP,
          periods: [0, 1, 2, 3].map((n) => ({ n, active: shown(0), share: null })),
        },
      ]);
    });

    // Matching, XC, days 0–6: 22 Like/Somewhat from 20 members; 7 matches (1 maybe) among 14
    // members; 6 started (12 members); 4 decided (8 members, <10: suppressed), 3 both keep; 1
    // expired.
    test('matching health: the six rates; the keep-talking base is too small to show', () => {
      expect(seen.matching).toEqual({
        matchRate: rate(7, 22, 0.3182),
        maybeShare: rate(1, 7, 0.1429),
        introStartRate: rate(6, 7, 0.8571),
        introCompletion: rate(4, 6, 0.6667),
        keepTalkingRate: RSUP,
        expiredIntroRate: rate(1, 7, 0.1429),
      });
      // XD: one match between two members.
      expect(seen.matchingSmall.maybeShare).toEqual(RSUP);
      expect(seen.matchingQueue.matchRate).toEqual(rate(0, 0, null));
    });

    // Safety, XC, days 0–6: active = last active in the week (DEC-046; not the 15 with events):
    // 0–11 and 15 = 13. Reports 13 (10 harassment, 2 fake, 1 money) → 1,000 and 230.7692 per 1,000. Harassment: 6 of 10 resolved in SLA; 7 of 10 actioned within the
    // hour. Escalations: 5 at 60 s, 5 at 120 s → median 90; 2 open. Blocks 4 → 307.6923 per 1,000.
    // Restricted 2 members, appeals 2: suppressed.
    test('safety KPIs: counts and rates only', () => {
      expect(seen.safety).toEqual({
        activeMembers: shown(13),
        reportsPer1000Active: rate(13, 13, 1000),
        fakeOrScamReportsPer1000Active: rate(3, 13, 230.7692),
        reportSlaCompliance: rate(6, 10, 0.6),
        underOneHourCompliance: rate(7, 10, 0.7),
        escalationAcknowledge: { medianSeconds: 90, acknowledged: 10, open: 2, suppressed: false },
        blocksPer1000Active: rate(4, 13, 307.6923),
        restrictionRate: RSUP,
        appealOverturnRate: RSUP,
      });
      // XD: 3 active members, so every per-1,000 rate is suppressed.
      expect(seen.safetySmall.activeMembers).toEqual(SUP);
      expect(seen.safetySmall.reportsPer1000Active).toEqual(RSUP);
    });

    // Badge, XC, days 0–6: 0–11 submit on day 3 (12 of 20 within 7 days; 12 on day 9); 0–11
    // decided, 0–9 automatically (10 of 12); 6 at one day, 6 at two → p50 129,600 s, p90 172,800 s.
    test('badge measures', () => {
      expect(seen.badge).toEqual({
        submittedWithin7Days: rate(12, 20, 0.6),
        decidedAutomatically: rate(10, 12, 0.8333),
        decisionTime: { p50Seconds: 129_600, p90Seconds: 172_800, suppressed: false },
      });
    });

    // Paid, XC, days 0–13: first paid 0 (day 5), 2–10 Premium and 11 Gold (day 6) = 11 (1's is
    // day 35). Verified in the range 0–13, 16 and 17 = 16; Premium within 30 days 0 and 2–10 = 10 (11's
    // is Gold, 1's too late) → 0.625.
    // Last month: 14 paying at its start, 0–2 lapse on the 11th → 11 at its end → 0.7857.
    test('paid measures', () => {
      expect(seen.paid.firstPaid).toEqual(shown(11));
      expect(seen.paid.verifiedToPremium30Days).toEqual(rate(10, 16, 0.625));
      expect(seen.paidLastMonth.monthlyPaidRetention).toEqual([
        { month: seen.fixture.lastMonth.from, retention: rate(11, 14, 0.7857) },
      ]);
      // The month before last: 10 paying at its start, 4 at its end: a count of members under 10,
      // so the rate is suppressed though its base is not.
      expect(seen.paidTwoMonths.monthlyPaidRetention).toEqual([
        { month: seen.fixture.monthBeforeLast.from, retention: RSUP },
        { month: seen.fixture.lastMonth.from, retention: rate(11, 14, 0.7857) },
      ]);
    });

    // Markets, days 0–6. XC: sign-ups 20, verified 0–11, 16 and 17 = 14, matches 7, active 13
    // (last active: 0–11 and 15), reports 13 → 1,000, paid 11. XD: sign-ups 4, verified 2, active 3 (all <10), matches 1,
    // reports per 1,000 suppressed (3 active), paid 0. Totals: withheld where XD is suppressed;
    // matches 8; paid 11.
    test('markets: per country, and totals withheld where a country’s cell is suppressed', () => {
      expect(seen.marketsBoth.rows).toEqual([
        {
          country: BIG_COUNTRY,
          signups: shown(20),
          verified: shown(14),
          matches: 7,
          active: shown(13),
          reportsPer1000Active: rate(13, 13, 1000),
          paid: shown(11),
        },
        {
          country: SMALL_COUNTRY,
          signups: SUP,
          verified: SUP,
          matches: 1,
          active: SUP,
          reportsPer1000Active: RSUP,
          paid: shown(0),
        },
      ]);
      expect(seen.marketsBoth.total).toEqual({
        signups: null,
        verified: null,
        matches: 8,
        active: null,
        reportsPer1000Active: null,
        paid: shown(11),
      });
      expect(seen.marketsBig.total).toEqual({
        signups: shown(20),
        verified: shown(14),
        matches: 7,
        active: shown(13),
        reportsPer1000Active: rate(13, 13, 1000),
        paid: shown(11),
      });
      expect(seen.marketsQueue).toEqual({
        rows: [],
        total: {
          signups: shown(0),
          verified: shown(0),
          matches: 0,
          active: shown(0),
          reportsPer1000Active: rate(0, 0, null),
          paid: shown(0),
        },
      });
    });

    // Revenue (mv_revenue_daily), XC. Day 3: 13 Black Badge purchases at 250 cents = 3,250. Day 5:
    // one Premium purchase: its count is suppressed, and so are its amounts.
    test('revenue: a paid count under 10 is suppressed, and its amounts with it', () => {
      expect(seen.revenueBadgeDay).toEqual({
        paidCount: shown(13),
        grossUsdCents: 3250,
        refundsUsdCents: 0,
        netUsdCents: 3250,
      });
      expect(seen.revenueOneSale).toEqual({
        paidCount: SUP,
        grossUsdCents: null,
        refundsUsdCents: null,
        netUsdCents: null,
      });
    });
  },
);

describe('the bounds every domain read keeps', () => {
  test('a range must be real calendar dates (2026-02-30 is not)', () => {
    // Date.parse rolls 2026-02-30 on to 2 March; the read must refuse it, not read 2 March.
    expect(() => assertRange({ from: '2026-02-28', to: '2026-02-30' })).toThrow(RangeError);
    expect(() => assertRange({ from: '+002026-02-01', to: '2026-02-02' })).toThrow(RangeError);
    expect(() => assertRange({ from: '2026-02-28', to: '2026-03-01' })).not.toThrow();
  });

  test('retention reaches at most 13 weeks or 3 months, and at least one period', async () => {
    expect(MAX_RETENTION_PERIODS).toEqual({ week: 13, month: 3 });
    const range = { from: '2026-01-05', to: '2026-01-05' };
    const ask = (cohort: 'week' | 'month', periods: number) =>
      retention({} as Tx, { range, cohort, basis: 'signup', periods, scopes: XC });
    await expect(ask('week', 14)).rejects.toThrow(RangeError);
    await expect(ask('month', 4)).rejects.toThrow(RangeError);
    await expect(ask('week', 0)).rejects.toThrow(RangeError);
  });
});
