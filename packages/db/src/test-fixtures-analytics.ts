import { type SQL, sql } from 'drizzle-orm';
import { type MemberCell, memberCell } from './analytics-cells';
import type { CountryRevenue } from './analytics-reads';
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
      signups: MemberCell;
      verified: MemberCell;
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
    revenue: CountryRevenue;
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
      // Six sign-ups and two verified in XA: member counts under 10, suppressed.
      country: {
        signups: memberCell(6),
        verified: memberCell(2),
        // Kind `match` only, as the global view counts (GAP-MOD18-06, migration 0275): the maybe is not.
        matches: 2,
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
      // Two paying transactions in XA: suppressed, and the amounts with them (P-0606).
      revenue: {
        paidCount: memberCell(2),
        grossUsdCents: null,
        refundsUsdCents: null,
        netUsdCents: null,
      },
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

// ---------------------------------------------------------------------------------------------
// The domain-table fixture (MOD-18-API-04, P-0606): the same rules (made up, rolled back by the
// caller), in two further user-assigned codes: `XC`, big enough that its cells show (rule 12), and
// `XD`, small enough that every member cell is suppressed. The answers are computed by hand in the
// test (coordinator, 16 Dec 2026), not here and not by the reads.

/** The big and the small made-up country of the domain fixture. */
export const BIG_COUNTRY = 'XC';
export const SMALL_COUNTRY = 'XD';

export interface DomainFixture {
  /** The cohort day: the Monday (UTC) of the week 40 days ago. Every XC and XD member joins on it. */
  cohortDay: string;
  /** The day `k` days after the cohort day. */
  day: (k: number) => string;
  /** The fixture city in XC (members 0–9 live there), for a city grant. */
  cityId: number;
  /** Last calendar month, first and last day (UTC), for monthly paid retention. */
  lastMonth: { from: string; to: string };
  /** The calendar month before last, first and last day (UTC). */
  monthBeforeLast: { from: string; to: string };
}

/**
 * Writes the domain fixture in `tx` (the owner's; rolled back by the caller). Members XC 0–19 and XD
 * 0–3 all sign up on the cohort day at noon UTC; what each does, and when, is set out step by step
 * below, and the test's comments count from it.
 */
export const loadDomainFixture = async (tx: Tx, run: string): Promise<DomainFixture> => {
  await tx.execute(sql`SET LOCAL TIME ZONE 'UTC'`);
  const [anchor] = (await tx.execute(sql`
    SELECT date_trunc('week', now() - interval '40 days')::date::text AS c,
           (date_trunc('month', now()) - interval '1 month')::date::text AS mf,
           (date_trunc('month', now()) - interval '1 day')::date::text AS mt,
           (date_trunc('month', now()) - interval '2 months')::date::text AS m2f,
           (date_trunc('month', now()) - interval '1 month' - interval '1 day')::date::text AS m2t`)) as unknown as {
    c: string;
    mf: string;
    mt: string;
    m2f: string;
    m2t: string;
  }[];
  const cohortDay = anchor!.c;
  const day = (k: number): string => {
    const d = new Date(`${cohortDay}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + k);
    return d.toISOString().slice(0, 10);
  };
  /** Noon (UTC) of day `k`, plus `minutes`. */
  const at = (k: number, minutes = 0): SQL =>
    sql`(${day(k)}::date)::timestamp AT TIME ZONE 'UTC' + make_interval(hours => 12, mins => ${minutes})`;

  await tx.execute(sql`
    INSERT INTO countries (iso2, name_key, dial_code)
    VALUES (${BIG_COUNTRY}, 'country.xc', '+992'), (${SMALL_COUNTRY}, 'country.xd', '+993')
    ON CONFLICT (iso2) DO NOTHING`);
  const [city] = (await tx.execute(sql`
    INSERT INTO cities (country, name, ascii_name, centroid, timezone)
    VALUES (${BIG_COUNTRY}, 'Fx City', ${`fx-city-${run}`}, 'SRID=4326;POINT(0 0)'::geography, 'UTC')
    RETURNING id`)) as unknown as { id: number }[];
  const cityId = Number(city!.id);

  // Members. XC 0–19: 0–9 sign up by e-mail and live in the city, 10–19 by Google; 0–15 onboard on
  // day 1, 16 exactly 7 days after signing up (inside a 7-day window), 17 a minute after that
  // (outside it); 0–11, 16 and 17 verify on day 2, 12 and 13 on day 10. XD 0–3: all onboard, 0–1 verify.
  const join = async (
    tag: string,
    country: string,
    opts: { path: string; onboarded: SQL | null; verifiedDay: number | null; city: boolean },
  ) => {
    const [u] = (await tx.execute(sql`
      INSERT INTO users (email, first_name, country, created_at, onboarding_completed_at,
                         is_verified, verified_at, signup_path)
      VALUES (${`fx.${run}.${tag}@example.test`}, 'Fx', ${country}, ${at(0)},
              ${opts.onboarded}, ${opts.verifiedDay !== null},
              ${opts.verifiedDay === null ? null : at(opts.verifiedDay)},
              ${opts.path}::signup_path_t)
      RETURNING id::text AS id`)) as unknown as { id: string }[];
    await tx.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention, country,
                            city_id)
      VALUES (${u!.id}::uuid, ${`Fx${tag}`}, DATE '1995-01-01', 'woman', 'men', 'long_term',
              ${country}, ${opts.city ? cityId : null})`);
    return u!.id;
  };
  const xc: string[] = [];
  for (let i = 0; i < 20; i += 1) {
    xc.push(
      await join(`c${i}`, BIG_COUNTRY, {
        path: i < 10 ? 'email' : 'google',
        onboarded: i <= 15 ? at(1) : i === 16 ? at(7) : i === 17 ? at(7, 1) : null,
        verifiedDay: i <= 11 || i === 16 || i === 17 ? 2 : i === 12 || i === 13 ? 10 : null,
        city: i < 10,
      }),
    );
  }
  const xd: string[] = [];
  for (let i = 0; i < 4; i += 1) {
    xd.push(
      await join(`d${i}`, SMALL_COUNTRY, {
        path: 'email',
        onboarded: at(1),
        verifiedDay: i <= 1 ? 2 : null,
        city: false,
      }),
    );
  }

  // Devices: XC 0–11 first on iOS (0 adds Android on day 5), 12–17 Android, 18–19 none.
  const device = async (who: string, platform: string, k: number) =>
    tx.execute(sql`
      INSERT INTO devices (user_id, fingerprint_hash, platform, first_seen_at)
      VALUES (${who}::uuid, sha256(convert_to(${`${run}:${who}:${platform}`}, 'UTF8')),
              ${platform}::platform_t, ${at(k)})`);
  for (let i = 0; i < 18; i += 1) await device(xc[i]!, i < 12 ? 'ios' : 'android', 0);
  await device(xc[0]!, 'android', 5);

  // Reactions on day 3: each of the seven pairs likes both ways (10 → 11 is Somewhat), XC 12–19
  // like XC 0, and XC 14 passes on XC 15 (not counted): 22 Like/Somewhat from 20 members.
  const react = async (a: string, b: string, kind: string) =>
    tx.execute(sql`
      INSERT INTO reactions (actor_id, target_id, kind, client_reaction_id, created_at)
      VALUES (${a}::uuid, ${b}::uuid, ${kind}::reaction_t, gen_random_uuid(), ${at(3)})`);
  const pairs: [number, number][] = [
    [0, 1],
    [2, 3],
    [4, 5],
    [6, 7],
    [8, 9],
    [10, 11],
    [12, 13],
  ];
  for (const [a, b] of pairs) {
    await react(xc[a]!, xc[b]!, a === 10 ? 'somewhat' : 'like');
    await react(xc[b]!, xc[a]!, 'like');
  }
  for (let i = 12; i < 20; i += 1) await react(xc[i]!, xc[0]!, 'like');
  await react(xc[14]!, xc[15]!, 'pass');

  // Matches on day 3: pairs 0–1 … 8–9 and 12–13 match, 10–11 is a maybe; XD 0–1 match.
  const ordered = (a: string, b: string) => (a < b ? [a, b] : [b, a]) as [string, string];
  const match = async (a: string, b: string, kind: string) => {
    const [ua, ub] = ordered(a, b);
    const [row] = (await tx.execute(sql`
      INSERT INTO matches (user_a, user_b, kind, created_at, intro_expires_at)
      VALUES (${ua}::uuid, ${ub}::uuid, ${kind}::match_kind_t, ${at(3)}, ${at(5)})
      RETURNING id::text AS id`)) as unknown as { id: string }[];
    return { id: row!.id, ua, ub };
  };
  const ms = [];
  for (const [a, b] of pairs) ms.push(await match(xc[a]!, xc[b]!, a === 10 ? 'maybe' : 'match'));
  await match(xd[0]!, xd[1]!, 'match');

  // Intro sessions, by pair: 0–1, 2–3, 4–5 start on day 4 and both keep; 6–7 start and move on;
  // 8–9 and 12–13 start and are live; the maybe pair 10–11's expired unstarted.
  const sessions: { status: string; outcome: string | null }[] = [
    { status: 'decided', outcome: 'both_keep' },
    { status: 'decided', outcome: 'both_keep' },
    { status: 'decided', outcome: 'both_keep' },
    { status: 'decided', outcome: 'moved_on' },
    { status: 'live', outcome: null },
    { status: 'expired', outcome: 'expired' },
    { status: 'live', outcome: null },
  ];
  for (const [k, m] of ms.entries()) {
    const { status, outcome } = sessions[k]!;
    const started = status !== 'expired';
    await tx.execute(sql`
      INSERT INTO intro_sessions (match_id, user_a, user_b, status, a_opened_at, b_opened_at,
                                  started_at, expires_at, outcome, decided_at)
      VALUES (${m.id}::uuid, ${m.ua}::uuid, ${m.ub}::uuid, ${status}::intro_status_t,
              ${started ? at(4) : null}, ${started ? at(4) : null}, ${started ? at(4) : null},
              ${at(5)}, ${outcome}, ${status === 'decided' ? at(4, 30) : null})`);
  }
  // Chats on day 4: open for pairs 0–1 … 8–9 (members 0–9); 12–13's is still a request.
  for (const [k, m] of ms.entries()) {
    if (k === 5) continue;
    const open = k <= 4;
    await tx.execute(sql`
      INSERT INTO conversations (kind, user_a, user_b, match_id, state, opened_via, created_at)
      VALUES ('match', ${m.ua}::uuid, ${m.ub}::uuid, ${m.id}::uuid,
              ${open ? 'open' : 'request'}::conversation_state_t, ${open ? 'both_keep' : null},
              ${at(4, 40)})`);
  }

  // Transactions (production, Flutterwave): Premium for XC 0 on day 5, 2–10 on day 6 and 1 on day
  // 35; Gold for XC 11 on day 6; a Black Badge for XC 0–12 on day 3 (not "paid").
  const price = async (code: string) => {
    const [row] = (await tx.execute(sql`
      SELECT pr.id::text AS id, pr.product_id FROM prices pr JOIN products p ON p.id = pr.product_id
       WHERE p.code = ${code} AND pr.provider = 'flutterwave' ORDER BY pr.version DESC LIMIT 1`)) as unknown as {
      id: string;
      product_id: number;
    }[];
    return row!;
  };
  const premium = await price('premium_monthly');
  const gold = await price('gold_monthly');
  const badge = await price('black_badge');
  let k = 0;
  const pay = async (who: string, p: { id: string; product_id: number }, when: SQL) => {
    k += 1;
    const [row] = (await tx.execute(sql`
      INSERT INTO transactions (user_id, product_id, price_id, provider, provider_transaction_id,
                                idempotency_key, kind, status, amount_usd_cents, payment_method,
                                occurred_at, environment)
      VALUES (${who}::uuid, ${p.product_id}, ${p.id}::uuid, 'flutterwave', ${`fxd-${run}-${k}`},
              ${`fxd-${run}-${k}`}, 'purchase', 'succeeded', 250, 'card', ${when}, 'production')
      RETURNING id::text AS id`)) as unknown as { id: string }[];
    return row!.id;
  };
  await pay(xc[0]!, premium, at(5));
  for (let i = 2; i <= 10; i += 1) await pay(xc[i]!, premium, at(6));
  await pay(xc[1]!, premium, at(35));
  await pay(xc[11]!, gold, at(6));
  const badgePaid: string[] = [];
  for (let i = 0; i <= 12; i += 1) badgePaid.push(await pay(xc[i]!, badge, at(3, -120)));

  // Badge applications: XC 0–11 submit on day 3, XC 12 on day 9; 0–11 are approved, 0–5 a day
  // after submitting, 6–11 two days after; 0–9 automatically.
  for (let i = 0; i <= 12; i += 1) {
    const decided = i <= 11;
    await tx.execute(sql`
      INSERT INTO badge_applications (user_id, status, payment_transaction_id, submitted_at,
                                      decided_at, auto_decided)
      VALUES (${xc[i]!}::uuid, ${decided ? 'approved' : 'submitted'}::badge_status_t,
              ${badgePaid[i]!}::uuid, ${i <= 11 ? at(3) : at(9)},
              ${decided ? at(i <= 5 ? 4 : 5) : null}, ${i <= 9})`);
  }

  // Events (screen views): week 0 (day 1) XC 0–14 and XD 0–2; week 1 (day 8) XC 0–11; week 2
  // (day 15) XC 0–4.
  const view = async (who: string, k2: number, country: string) =>
    tx.execute(sql`
      INSERT INTO analytics_events (occurred_at, user_id, event_name, platform, country)
      VALUES (${at(k2)}, ${who}::uuid, 'screen.view', 'ios', ${country})`);
  for (let i = 0; i <= 14; i += 1) await view(xc[i]!, 1, BIG_COUNTRY);
  for (let i = 0; i <= 2; i += 1) await view(xd[i]!, 1, SMALL_COUNTRY);
  for (let i = 0; i <= 11; i += 1) await view(xc[i]!, 8, BIG_COUNTRY);
  for (let i = 0; i <= 4; i += 1) await view(xc[i]!, 15, BIG_COUNTRY);

  // P-0958 (DEC-046 (a), GAP-MOD18-07): the safety and markets "active" base is operational
  // (`users.last_active_at`, the latest activity), not the consent-gated events above, which are
  // retention's. It is seeded on its own so the two differ both ways in week 0 (days 0–6): XC 0–11
  // and XD 0–2 were last active on day 5; XC 15 has no events (no analytics consent) but was last
  // active on day 2, so it counts; XC 12–14 have week-0 events but were last active on day 9,
  // after the week, so they do not. Week 0's base is XC 13 (the events would give 15) and XD 3.
  const lastActive = async (who: string, k2: number) =>
    tx.execute(sql`UPDATE users SET last_active_at = ${at(k2)} WHERE id = ${who}::uuid`);
  for (let i = 0; i <= 11; i += 1) await lastActive(xc[i]!, 5);
  await lastActive(xc[15]!, 2);
  for (let i = 12; i <= 14; i += 1) await lastActive(xc[i]!, 9);
  for (let i = 0; i <= 2; i += 1) await lastActive(xd[i]!, 5);

  // Reports on day 3, about XC members: harassment (human within 1 h) about 10–19 from 0–9, each
  // with its own case; fake about 2 and 3 (from 4 and 5), money about 4 (from 6). Harassment about
  // 10–15 is resolved within its SLA, 16–19 after it; its case is first actioned within the hour
  // for 10–16, after it for 17–19. Fake and money stay open.
  const report = async (from: number, about: number, reason: string) => {
    const [row] = (await tx.execute(sql`
      INSERT INTO reports (reporter_id, reported_user_id, subject_type, context, reason_key,
                           severity, sla_due_at, created_at)
      VALUES (${xc[from]!}::uuid, ${xc[about]!}::uuid, 'user', 'spec_profile', ${reason}, 3,
              ${at(3, 60)}, ${at(3)})
      RETURNING id::text AS id`)) as unknown as { id: string }[];
    return row!.id;
  };
  for (let i = 0; i < 10; i += 1) {
    const about = 10 + i;
    const id = await report(i, about, 'harass');
    const [kase] = (await tx.execute(sql`
      INSERT INTO moderation_cases (kind, source_table, source_id, sla_due_at, status)
      VALUES ('report', 'reports', ${id}::uuid, ${at(3, 60)}, 'queued')
      RETURNING id::text AS id`)) as unknown as { id: string }[];
    await tx.execute(sql`
      UPDATE reports SET case_id = ${kase!.id}::uuid,
             resolved_at = ${about <= 15 ? at(3, 30) : at(3, 120)}
       WHERE id = ${id}::uuid`);
    await tx.execute(sql`
      INSERT INTO moderation_actions (case_id, actor_kind, target_type, action, reason_code, created_at)
      VALUES (${kase!.id}::uuid, 'system', 'user', 'warn', 'fx', ${about <= 16 ? at(3, 30) : at(3, 90)})`);
  }
  await report(4, 2, 'fake');
  await report(5, 3, 'fake');
  await report(6, 4, 'money');

  // Safety escalations on day 3 for XC 0–11: 0–4 acknowledged after 60 s, 5–9 after 120 s, 10–11 open.
  for (let i = 0; i <= 11; i += 1) {
    const seconds = i <= 4 ? 60 : i <= 9 ? 120 : null;
    await tx.execute(sql`
      INSERT INTO safety_escalations (user_id, kind, status, created_at, acknowledged_at)
      VALUES (${xc[i]!}::uuid, 'need_help', ${seconds === null ? 'open' : 'acknowledged'}, ${at(3)},
              ${seconds === null ? null : sql`${at(3)} + make_interval(secs => ${seconds})`})`);
  }
  // Blocks on day 3: XC 0→19, 1→18, 2→17, 3→16.
  for (let i = 0; i <= 3; i += 1) {
    await tx.execute(sql`
      INSERT INTO blocks (blocker_id, blocked_id, surface, created_at)
      VALUES (${xc[i]!}::uuid, ${xc[19 - i]!}::uuid, 'report', ${at(3)})`);
  }
  // Restrictions on day 3 for XC 18 and 19, each appealed; decided on day 4: 18 overturned, 19 upheld.
  for (const [i, status] of [
    [18, 'overturned'],
    [19, 'upheld'],
  ] as const) {
    const [r] = (await tx.execute(sql`
      INSERT INTO account_restrictions (user_id, kind, scope, source, reason_code, starts_at, created_at)
      VALUES (${xc[i]!}::uuid, 'restricted', ARRAY['discovery'], 'moderator', 'fx', ${at(3)}, ${at(3)})
      RETURNING id::text AS id`)) as unknown as { id: string }[];
    await tx.execute(sql`
      INSERT INTO appeals (user_id, restriction_id, text, status, decided_at, member_message_key,
                           decision_note, created_at)
      VALUES (${xc[i]!}::uuid, ${r!.id}::uuid, 'Fixture appeal', ${status}::appeal_status_t, ${at(4)},
              'appeal.fx', 'Fixture decision', ${at(3, 30)})`);
  }

  // Subscriptions (production Premium). The month before last: XC 4–13 pay from 100 days ago, and
  // 4–9 lapse on its 11th, 10–13 at its end (10 at its start, 4 at its end). Last month: XC 0–13 pay from the day
  // before it (14 at its start), and 0–2 lapse on its 11th (11 at its end).
  for (let i = 0; i <= 13; i += 1) {
    const lapsed = i <= 2;
    await tx.execute(sql`
      INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                                 environment, status, current_period_start, current_period_end,
                                 created_at, lapsed_at)
      VALUES (${xc[i]!}::uuid, 'premium', ${premium.id}::uuid, 'flutterwave', ${`fxs-${run}-${i}`},
              'production', ${lapsed ? 'lapsed' : 'active'}::subscription_status_t,
              now() - interval '10 days', now() + interval '20 days',
              (${anchor!.mf}::date - 1)::timestamp AT TIME ZONE 'UTC',
              ${lapsed ? sql`(${anchor!.mf}::date + 10)::timestamp AT TIME ZONE 'UTC'` : null})`);
  }

  for (let i = 4; i <= 13; i += 1) {
    // One live subscription per member (uq_subs_one_live), so every one of these has lapsed: 4–9 on
    // the 11th of the month before last, 10–13 at the first instant of last month (still paying
    // at the end of the month before last).
    const lapseAt =
      i <= 9
        ? sql`(${anchor!.m2f}::date + 10)::timestamp AT TIME ZONE 'UTC'`
        : sql`(${anchor!.mf}::date)::timestamp AT TIME ZONE 'UTC'`;
    await tx.execute(sql`
      INSERT INTO subscriptions (user_id, plan_code, price_id, provider, provider_subscription_id,
                                 environment, status, current_period_start, current_period_end,
                                 created_at, lapsed_at)
      VALUES (${xc[i]!}::uuid, 'premium', ${premium.id}::uuid, 'flutterwave', ${`fxs-${run}-b${i}`},
              'production', 'lapsed'::subscription_status_t,
              now() - interval '10 days', now() + interval '20 days', now() - interval '100 days',
              ${lapseAt})`);
  }

  return {
    cohortDay,
    day,
    cityId,
    lastMonth: { from: anchor!.mf, to: anchor!.mt },
    monthBeforeLast: { from: anchor!.m2f, to: anchor!.m2t },
  };
};
