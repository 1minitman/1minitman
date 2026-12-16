import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import {
  dailyActiveMembers,
  installs,
  moderationQueues,
  monthlyActiveMembers,
  overviewForCountry,
  overviewTotals,
  revenueForCountry,
  usabilityScorecard,
  webRedirects,
} from './analytics-reads';
import { createDatabase, type Database } from './client';
import { databaseReady } from './test-env';
import {
  FIXTURE_COUNTRY,
  loadAnalyticsFixture,
  refreshAnalyticsViews,
  type AnalyticsFixture,
} from './test-fixtures-analytics';
import { type Tx, withAdminTx } from './transactions';

// MOD-18-DB-02 (P-0596; plan §8 task 6: "every registry query returns the known answer"): each
// view- and table-backed metric read against the synthetic fixture, one test per metric id. The
// whole run is one owner transaction, rolled back: the owner refreshes the views (only
// `stats.refresh` does in a running system). The database is shared, so a read narrowed to the
// fixture's made-up country `XA` must equal the fixture's answer exactly, and a global read must
// grow by exactly the fixture's part between a refresh before and one after loading it.

const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });

class Rollback extends Error {}

describe.skipIf(!ready)('MOD-18 metric reads on the synthetic fixture', () => {
  let owner: Database;
  const run = crypto
    .randomUUID()
    .slice(0, 8)
    .replace(/[0-9]/g, (d) => 'ghijklmnop'[Number(d)]!);
  type Seen = {
    fixture: AnalyticsFixture;
    before: {
      overview: Awaited<ReturnType<typeof overviewTotals>>;
      reportCases: { openCases: number; overdue: number };
    };
    after: {
      overview: Awaited<ReturnType<typeof overviewTotals>>;
      reportCases: { openCases: number; overdue: number };
    };
    country: Awaited<ReturnType<typeof overviewForCountry>>;
    dau: Awaited<ReturnType<typeof dailyActiveMembers>>;
    mau: number;
    revenue: Awaited<ReturnType<typeof revenueForCountry>>;
    installsAll: number;
    installsIos: number;
    redirects: Awaited<ReturnType<typeof webRedirects>>;
    usability: Awaited<ReturnType<typeof usabilityScorecard>>;
    missingStudy: Awaited<ReturnType<typeof usabilityScorecard>>;
  };
  let seen: Seen;

  const reportCases = async (tx: Tx) => {
    const row = (await moderationQueues(tx)).find((q) => q.kind === 'report');
    return { openCases: row?.openCases ?? 0, overdue: row?.overdue ?? 0 };
  };

  beforeAll(async () => {
    owner = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 1 });
    try {
      await withAdminTx(owner, async (tx) => {
        await tx.execute(sql`SET LOCAL TIME ZONE 'UTC'`);
        const [days] = (await tx.execute(sql`
          SELECT (date_trunc('day', now()) - interval '10 days')::date::text AS a,
                 (date_trunc('day', now()) - interval '5 days')::date::text AS b`)) as unknown as {
          a: string;
          b: string;
        }[];
        const range = { from: days!.a, to: days!.b };
        await refreshAnalyticsViews(tx);
        const before = {
          overview: await overviewTotals(tx, range),
          reportCases: await reportCases(tx),
        };
        const fixture = await loadAnalyticsFixture(tx, run);
        await refreshAnalyticsViews(tx);
        seen = {
          fixture,
          before,
          after: { overview: await overviewTotals(tx, range), reportCases: await reportCases(tx) },
          country: await overviewForCountry(tx, range, FIXTURE_COUNTRY),
          dau: await dailyActiveMembers(tx, range, FIXTURE_COUNTRY),
          mau: await monthlyActiveMembers(tx, fixture.dayB, FIXTURE_COUNTRY),
          revenue: await revenueForCountry(tx, range, FIXTURE_COUNTRY),
          installsAll: await installs(tx, range, { country: FIXTURE_COUNTRY }),
          installsIos: await installs(tx, range, { country: FIXTURE_COUNTRY, platform: 'ios' }),
          redirects: await webRedirects(tx, range, FIXTURE_COUNTRY),
          usability: await usabilityScorecard(tx, fixture.studyCode),
          missingStudy: await usabilityScorecard(tx, `${fixture.studyCode}-none`),
        };
        throw new Rollback();
      });
    } catch (error) {
      if (!(error instanceof Rollback)) throw error;
    }
  });
  afterAll(async () => {
    await owner.close();
  });

  test('signup, onboarded, verified, matches, maybe_matches, reports, gross: the overview tiles grow by the fixture exactly', () => {
    const delta = Object.fromEntries(
      Object.entries(seen.after.overview).map(([k, v]) => [
        k,
        v - seen.before.overview[k as keyof typeof v & keyof typeof seen.before.overview],
      ]),
    );
    expect(delta).toEqual({
      ...seen.fixture.expected.overviewDelta,
      introsStarted: 0,
      chatsOpened: 0,
      messagesSent: 0,
      introsCompleted: 0,
    });
  });

  test('overview_by_country: the made-up country’s tiles are the fixture’s', () => {
    expect(seen.country).toEqual(seen.fixture.expected.country);
  });

  test('dau: active members per day in the country, from the view', () => {
    expect(seen.dau).toEqual(seen.fixture.expected.dau);
  });

  test('mau: distinct members over the 30 days, not a sum of days', () => {
    expect(seen.mau).toBe(seen.fixture.expected.mauOnDayB);
  });

  test('revenue: production paid count, gross, refunds and net for the country', () => {
    expect(seen.revenue).toEqual(seen.fixture.expected.revenue);
  });

  test('moderation_sla: the report queue grows by the fixture’s open and overdue cases', () => {
    expect({
      openCases: seen.after.reportCases.openCases - seen.before.reportCases.openCases,
      overdue: seen.after.reportCases.overdue - seen.before.reportCases.overdue,
    }).toEqual(seen.fixture.expected.reportCasesDelta);
  });

  test('install: store installs for the country, all platforms and one', () => {
    expect({ all: seen.installsAll, ios: seen.installsIos }).toEqual(
      seen.fixture.expected.installs,
    );
  });

  test('store_click_through and qr_scan: website redirects by store, and QR scans', () => {
    expect(seen.redirects).toEqual(seen.fixture.expected.webRedirects);
  });

  test('usability.sus, usability.trust, usability.task_success, usability.per_task: the scorecard against its targets', () => {
    const u = seen.fixture.expected.usability;
    expect(seen.usability).toMatchObject({
      sessions: u.sessions,
      meanSus: u.meanSus,
      targetSus: 80,
      meanTrust: u.meanTrust,
      targetTrust: 8,
      taskSuccessRate: u.taskSuccessRate,
      targetTaskSuccess: 0.9,
    });
    expect(
      seen.usability!.perTask.map(({ taskNo, attempts, successes }) => ({
        taskNo,
        attempts,
        successes,
      })),
    ).toEqual(u.perTask);
    expect(seen.missingStudy).toBeNull();
  });
});
