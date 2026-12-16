import { type SQL, sql } from 'drizzle-orm';
import { type MemberCell, memberCell } from './analytics-cells';
import type { Tx } from './transactions';

// The MOD-18 analytics fixture (MOD-18-DB-02, P-0596; plan §8 task 6: "fixture dataset with known
// answers"). Every row is made up (coordinator, 16 Dec 2026): the members live in `XA`, a
// user-assigned ISO code no real country has, under placeholder names (`Fx`) and example.test
// addresses; nothing looks like a real person or a real market. It is written inside the caller's
// transaction, which the caller rolls back, and the caller refreshes the views itself (as the
// owner: only `stats.refresh` refreshes them in a running system). MOD-18-API-04 extends this same
// fixture for the domain-table metrics.

/** The made-up country every fixture member lives in. */
export const FIXTURE_COUNTRY = 'XA';
/** A second made-up country, so a read that ignores its country filter is caught. */
export const OTHER_COUNTRY = 'XB';

export interface AnalyticsFixture {
  /** The two fixture days, ISO dates (UTC), inside the views' 90-day window. */
  dayA: string;
  dayB: string;
  studyCode: string;
  /** The answers the reads must give for the fixture's own rows. */
  expected: {
    /** By `XA` over dayA..dayB (`mv_admin_daily_kpis_by_country`). */
    country: {
      signups: number;
      verified: number;
      matches: number;
      messagesSent: number;
      introsCompleted: number;
      reports: number;
      grossUsdCents: number;
    };
    /** What the fixture adds to the global overview over dayA..dayB (`mv_admin_daily_kpis`). */
    overviewDelta: {
      signups: number;
      onboardingCompleted: number;
      verified: number;
      matches: number;
      maybeMatches: number;
      reports: number;
      grossUsdCents: number;
    };
    /** `dau` totals per day over dayA..dayB. */
    dau: {
      XA: { day: string; activeMembers: MemberCell }[];
      XB: { day: string; activeMembers: MemberCell }[];
    };
    /** `XB`'s per-platform rows (the view): member 8 is on android and ios on dayA. */
    dauByPlatformXB: { day: string; platform: string; activeMembers: MemberCell }[];
    /** `mau` for the 30 days ending dayB. */
    mauOnDayB: { XA: MemberCell; XB: MemberCell };
    revenue: {
      paidCount: number;
      grossUsdCents: number;
      refundsUsdCents: number;
      netUsdCents: number;
    };
    /** What the fixture adds to the `report` case kind (`mv_moderation_sla`). */
    reportCasesDelta: { openCases: number; overdue: number };
    installs: { all: number; ios: number };
    webRedirects: { storeRedirects: Record<string, number>; qrScans: number };
    usability: {
      sessions: number;
      meanSus: number;
      meanTrust: number;
      taskSuccessRate: number;
      perTask: { taskNo: number; attempts: number; successes: number }[];
    };
  };
}

/** Writes the fixture in `tx` (rolled back by the caller) and returns its known answers. */
export const loadAnalyticsFixture = async (tx: Tx, run: string): Promise<AnalyticsFixture> => {
  await tx.execute(sql`SET LOCAL TIME ZONE 'UTC'`);
  const [days] = (await tx.execute(sql`
    SELECT (date_trunc('day', now()) - interval '10 days')::date::text AS a,
           (date_trunc('day', now()) - interval '5 days')::date::text AS b`)) as unknown as {
    a: string;
    b: string;
  }[];
  const dayA = days!.a;
  const dayB = days!.b;
  const at = (day: string) => sql`${day}::date + interval '12 hours'`;

  await tx.execute(sql`
    INSERT INTO countries (iso2, name_key, dial_code)
    VALUES (${FIXTURE_COUNTRY}, 'country.xa', '+990'), (${OTHER_COUNTRY}, 'country.xb', '+991')
    ON CONFLICT (iso2) DO NOTHING`);

  // Six members: four join on dayA, two on dayB; three finish onboarding, two are verified.
  const member = async (
    n: number,
    joined: string,
    onboarded: boolean,
    verified: boolean,
    country = FIXTURE_COUNTRY,
    joinedAt?: SQL,
  ) => {
    const joinedSql = joinedAt ?? at(joined);
    const [u] = (await tx.execute(sql`
      INSERT INTO users (email, first_name, country, created_at, onboarding_completed_at,
                         is_verified, verified_at)
      VALUES (${`fx.${run}.${n}@example.test`}, 'Fx', ${country}, ${joinedSql},
              ${onboarded ? joinedSql : null}, ${verified}, ${verified ? at(dayB) : null})
      RETURNING id::text AS id`)) as unknown as { id: string }[];
    await tx.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention, country)
      VALUES (${u!.id}::uuid, ${`Fx${n}`}, DATE '1995-01-01', 'woman', 'men', 'long_term',
              ${country})`);
    return u!.id;
  };
  const m = [
    await member(1, dayA, true, true),
    await member(2, dayA, true, true),
    await member(3, dayA, true, false),
    await member(4, dayA, false, false),
    await member(5, dayB, false, false),
    await member(6, dayB, false, false),
  ];
  // One verified member in the other made-up country: outside every `XA` answer.
  const other = await member(7, dayA, true, true, OTHER_COUNTRY);

  // Two matches and one maybe on dayA.
  const pair = (a: string, b: string) => (a < b ? [a, b] : [b, a]) as [string, string];
  for (const [x, y, kind] of [
    [m[0]!, m[1]!, 'match'],
    [m[2]!, m[3]!, 'match'],
    [m[0]!, m[4]!, 'maybe'],
  ] as const) {
    const [ua, ub] = pair(x, y);
    await tx.execute(sql`
      INSERT INTO matches (user_a, user_b, kind, created_at, intro_expires_at)
      VALUES (${ua}::uuid, ${ub}::uuid, ${kind}::match_kind_t, ${at(dayA)}, ${at(dayB)})`);
  }

  // One report about member 2 on dayB, and two open report cases, one past its due time.
  await tx.execute(sql`
    INSERT INTO reports (reporter_id, reported_user_id, subject_type, context, reason_key, severity,
                         sla_due_at, created_at)
    VALUES (${m[0]!}::uuid, ${m[1]!}::uuid, 'user', 'spec_profile', 'other', 2,
            ${at(dayB)} + interval '1 day', ${at(dayB)})`);
  // One case per source row (UNIQUE (kind, source_table, source_id)).
  for (const [source, due] of [
    [m[1]!, sql`now() - interval '1 hour'`],
    [m[2]!, sql`now() + interval '1 day'`],
  ] as const) {
    await tx.execute(sql`
      INSERT INTO moderation_cases (kind, source_table, source_id, sla_due_at, status)
      VALUES ('report', 'reports', ${source}::uuid, ${due}, 'queued')`);
  }

  // Revenue (production): two web purchases (9.99 and 19.99) and one refund of 5.00.
  const [price] = (await tx.execute(sql`
    SELECT id::text AS id, product_id FROM prices WHERE provider = 'flutterwave' ORDER BY id
     LIMIT 1`)) as unknown as { id: string; product_id: number }[];
  let k = 0;
  for (const [who, kind, status, cents] of [
    [m[0]!, 'purchase', 'succeeded', 999],
    [m[1]!, 'purchase', 'succeeded', 1999],
    [m[0]!, 'refund', 'succeeded', 500],
  ] as const) {
    k += 1;
    await tx.execute(sql`
      INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                                idempotency_key, kind, status, amount_usd_cents, payment_method,
                                occurred_at, environment)
      VALUES (${who}::uuid, ${price!.product_id}, ${price!.id}::uuid, 'flutterwave',
              ${`fx-${run}-${k}`}, ${`fx-${run}-${k}`}, ${kind}::transaction_kind_t,
              ${status}::transaction_status_t, ${cents}, 'card', ${at(dayB)}, 'production')`);
  }

  // Events: members 1 (ios) and 2 (android) on dayA, member 1 again on dayB.
  const event = async (when: SQL, who: string, platform: string, country: string) =>
    tx.execute(sql`
      INSERT INTO analytics_events (occurred_at, user_id, event_name, platform, country)
      VALUES (${when}, ${who}::uuid, 'screen.view', ${platform}::platform_t, ${country})`);
  for (const [who, day, platform] of [
    [m[0]!, dayA, 'ios'],
    [m[0]!, dayA, 'ios'],
    [m[1]!, dayA, 'android'],
    [m[0]!, dayB, 'ios'],
  ] as const) {
    await event(at(day), who, platform, FIXTURE_COUNTRY);
  }
  // `XB`, big enough to show (rule 12: a member count under 10 is suppressed): ten members who
  // joined long before the fixture days (so no overview answer moves) active on dayA on android,
  // the first of them on ios too (two platforms, one member); member 7 on dayA and dayB. The
  // 30-day MAU window ending dayB: one member at its first instant (dayB − 29 days, 00:00 UTC,
  // inside) and one a microsecond before it (outside).
  const longAgo = sql`${dayA}::date - 60`;
  const early = async (k: number) => member(k, '', false, false, OTHER_COUNTRY, longAgo);
  const busy: string[] = [];
  for (let k = 8; k <= 17; k += 1) busy.push(await early(k));
  for (const who of busy) await event(at(dayA), who, 'android', OTHER_COUNTRY);
  await event(at(dayA), busy[0]!, 'ios', OTHER_COUNTRY);
  await event(at(dayA), other, 'android', OTHER_COUNTRY);
  await event(at(dayB), other, 'android', OTHER_COUNTRY);
  const windowStart = sql`(${dayB}::date - 29)::timestamp AT TIME ZONE 'UTC'`;
  await event(windowStart, await early(18), 'web', OTHER_COUNTRY);
  await event(
    sql`${windowStart} - interval '1 microsecond'`,
    await early(19),
    'web',
    OTHER_COUNTRY,
  );

  // Installs and website redirects, aggregates only.
  for (const [day, platform, campaign, count] of [
    [dayA, 'ios', '', 40],
    [dayA, 'android', '', 25],
    [dayB, 'ios', `fx-${run}`, 10],
  ] as const) {
    await tx.execute(sql`
      INSERT INTO store_installs_daily (day, platform, country, installs, campaign)
      VALUES (${day}::date, ${platform}::platform_t, ${FIXTURE_COUNTRY}, ${count}, ${campaign})`);
  }
  for (const [event, store, hits] of [
    ['store_redirect', 'app_store', 12],
    ['store_redirect', 'google_play', 8],
    ['qr_scan', 'download', 5],
  ] as const) {
    await tx.execute(sql`
      INSERT INTO web_redirects_daily (day, event, store, campaign, country, hits)
      VALUES (${dayA}::date, ${event}, ${store}, ${`fx-${run}`}, ${FIXTURE_COUNTRY}, ${hits})`);
  }

  // A usability round: two tasks, two pseudonymous participants, two sessions.
  const studyCode = `FX-${run}`;
  const [study] = (await tx.execute(sql`
    INSERT INTO research_studies (code, name, target_sus, target_trust, target_task_success)
    VALUES (${studyCode}, 'Fixture round', 80, 8, 0.90) RETURNING id::text AS id`)) as unknown as {
    id: string;
  }[];
  const task = async (no: number) =>
    (
      (await tx.execute(sql`
        INSERT INTO research_tasks (study_id, task_no, title, success_criteria)
        VALUES (${study!.id}::uuid, ${no}, ${`Task ${no}`}, 'Reaches the end screen')
        RETURNING id::text AS id`)) as unknown as { id: string }[]
    )[0]!.id;
  const t1 = await task(1);
  const t2 = await task(2);
  const session = async (pseudonym: string, sus: number[], trust: number) => {
    const [p] = (await tx.execute(sql`
      INSERT INTO research_participants (study_id, pseudonym) VALUES (${study!.id}::uuid, ${pseudonym})
      RETURNING id::text AS id`)) as unknown as { id: string }[];
    const [s] = (await tx.execute(sql`
      INSERT INTO research_sessions (study_id, participant_id, started_at, sus_responses, trust_score,
                                     completed_at)
      VALUES (${study!.id}::uuid, ${p!.id}::uuid, now(), ${`{${sus.join(',')}}`}::smallint[],
              ${trust}, now())
      RETURNING id::text AS id`)) as unknown as { id: string }[];
    return s!.id;
  };
  const s1 = await session('P01', [5, 1, 5, 1, 5, 1, 5, 1, 5, 1], 9); // SUS 100
  const s2 = await session('P02', [4, 2, 4, 2, 4, 2, 4, 2, 4, 2], 7); // SUS 75
  for (const [s, t, outcome, critical] of [
    [s1, t1, 'success', false],
    [s1, t2, 'success', false],
    [s2, t1, 'success', true], // a success with a critical error does not count
    [s2, t2, 'fail', false],
  ] as const) {
    await tx.execute(sql`
      INSERT INTO research_task_results (session_id, task_id, outcome, critical_error)
      VALUES (${s}::uuid, ${t}::uuid, ${outcome}::task_outcome_t, ${critical})`);
  }

  return {
    dayA,
    dayB,
    studyCode,
    expected: {
      country: {
        signups: 6,
        verified: 2,
        matches: 3,
        messagesSent: 0,
        introsCompleted: 0,
        reports: 1,
        grossUsdCents: 2998,
      },
      overviewDelta: {
        signups: 7,
        onboardingCompleted: 4,
        verified: 3,
        matches: 2,
        maybeMatches: 1,
        reports: 1,
        grossUsdCents: 2998,
      },
      // XA: members 1 and 2 on dayA, member 1 on dayB: both under 10, suppressed.
      // XB on dayA: members 7–17, eleven (member 8 on two platforms counts once); dayB: member 7.
      dau: {
        XA: [
          { day: dayA, activeMembers: memberCell(2) },
          { day: dayB, activeMembers: memberCell(1) },
        ],
        XB: [
          { day: dayA, activeMembers: memberCell(11) },
          { day: dayB, activeMembers: memberCell(1) },
        ],
      },
      dauByPlatformXB: [
        { day: dayA, platform: 'android', activeMembers: memberCell(11) },
        { day: dayA, platform: 'ios', activeMembers: memberCell(1) },
        { day: dayB, platform: 'android', activeMembers: memberCell(1) },
      ],
      // XA: members 1 and 2. XB: members 7–17 and the inside-edge member 18 (not 19): twelve.
      mauOnDayB: { XA: memberCell(2), XB: memberCell(12) },
      revenue: { paidCount: 2, grossUsdCents: 2998, refundsUsdCents: 500, netUsdCents: 2498 },
      reportCasesDelta: { openCases: 2, overdue: 1 },
      installs: { all: 75, ios: 50 },
      webRedirects: { storeRedirects: { app_store: 12, google_play: 8 }, qrScans: 5 },
      usability: {
        sessions: 2,
        meanSus: 87.5,
        meanTrust: 8,
        taskSuccessRate: 0.5,
        perTask: [
          { taskNo: 1, attempts: 2, successes: 1 },
          { taskNo: 2, attempts: 2, successes: 1 },
        ],
      },
    },
  };
};

/** Every MOD-18 view `stats.refresh` keeps, refreshed in `tx` (the owner's: tests only). */
export const refreshAnalyticsViews = async (tx: Tx): Promise<void> => {
  for (const view of [
    'mv_admin_daily_kpis',
    'mv_admin_daily_kpis_by_country',
    'mv_active_users_daily',
    'mv_moderation_sla',
    'mv_revenue_daily',
    'mv_city_weekly_joins',
  ]) {
    await tx.execute(sql.raw(`REFRESH MATERIALIZED VIEW ${view}`));
  }
};
