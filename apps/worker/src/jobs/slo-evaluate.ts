import { ADMIN_NOTICE_LINKS } from '@1minitman/contracts';
import type { QuerySql } from '@1minitman/db';
import { readBoundedSettings, type BoundedSetting } from '../config/settings';
import { defineJob } from '../platform/job';
import { DECK_ROUTE_KEY, PROBE_ROUTES } from '../platform/probe-routes';
import { notifySuperAdmins } from '../platform/super-admins';

// `slo.evaluate` (P-1089, TRX-865; P-1082 survey #6, #15; OPS-06; migration 0328), every minute.
// Reads the API's 1-minute rollups (`api_request_rollups`, written by the metrics flusher) and
// tells the super admins about two things (coordinator rulings, 26 Dec 2026; `alerts.slo.*`,
// `alerts.error_spike.*`):
//
// - the availability burn: burn rate = the 5xx share over a window / (1 - target). Fast: over
//   `fast_burn_rate` (14.4) on both the 60- and the 5-minute window, `slo.burn` priority 1. Slow:
//   over `slow_burn_rate` (6) on both the 360- and the 30-minute window, `slo.burn` priority 2.
//   Neither fires unless the long window holds `alerts.slo.min_requests` (50) requests;
// - the fleet 5xx spike: at least `min_requests` (50) in the 5-minute window and a 5xx share over
//   `rate_pct` (2%), or over `baseline_multiplier` (3) times the share of the hour before the
//   window; `api.error_spike`, priority 1.
//
// Every route counts but the probe routes (`/ready` and `/health/worker` answer 503 by design);
// 429s leave the denominator (`rate_limited` counts them per row). The current minute is still
// being written, so each window ends at the start of the current minute.
//
// Once per episode: an episode is a run of consecutive minutes in which the rule holds, so the
// dedupe key names the minute it began. Each run recomputes, from the rollups, the rule at every
// minute back to the last minute it did not hold: the key is stable while the episode lasts and new
// after any minute that clears it, with no state of its own, and a missed run loses nothing. The
// look-back is `EPISODE_HORIZON_MINUTES`; an episode longer than that is raised again once per
// horizon, as a reminder. The rollups are read only while a rule holds now.
//
// P-1099 (TRX-873): the latency SLO, `api.latency`, priority 1, to the super admins (coordinator
// ruling, 26 Dec 2026: "use the source's p95 where one is named; otherwise p95 over 1,000 ms for
// 15 min"; `alerts.latency.*`, migration 0328). A route (`route_key` and `method`) with traffic
// in every minute of the last `window_minutes` (15) and a p95 over its budget in each, with at
// least `alerts.slo.min_requests` (50) requests (429s out) in the window, so a quiet route does
// not page; a minute with no traffic breaks the run (coordinator ruling, 27 Dec 2026: the strict
// reading; a low-volume route rarely alerts, a known blind spot). Budgets: the deck
// (`DECK_ROUTE_KEY`) `deck_p95_ms` (300, [TR] §15.1); any other GET `read_p95_ms` (200) and
// POST, PUT, PATCH and DELETE `write_p95_ms` (400), MOD-00:494 ("API p95 reads < 200 ms, writes
// < 400 ms at the origin"); `WS`, the member socket's upgrade, is neither a read nor a write, so
// `default_p95_ms` (1,000). HEAD and OPTIONS are not rolled up (observe.ts), so need no budget.
// The rollups keep one p95 per platform and country (and status class, so 429 and 5xx answers
// are in it: the rollups cannot split them); a minute's p95 is their largest, as the network traffic store merges them (MOD-00 GAP (d): an exact p95 needs a
// histogram column). One alert per route and episode, keyed as the burn's.

export const SLO_EVALUATE_JOB = 'slo.evaluate';
export const SLO_BURN_TYPE = 'slo.burn';
export const ERROR_SPIKE_TYPE = 'api.error_spike';
/** How far back an episode's first minute is looked for (6 hours). */
export const EPISODE_HORIZON_MINUTES = 360;
export const LATENCY_TYPE = 'api.latency';

const MINUTE_MS = 60_000;

const whole = (key: string, fallback: number, min: number, max: number): BoundedSetting => ({
  key,
  fallback,
  min,
  max,
  whole: true,
});
const number = (key: string, fallback: number, min: number, max: number): BoundedSetting => ({
  key,
  fallback,
  min,
  max,
  whole: false,
});

/** The keys of migration 0328, with its bounds; the fallbacks are the ruled values. */
export const SLO_SETTINGS = {
  targetPct: number('alerts.slo.availability_target_pct', 99.9, 90, 99.999),
  minRequests: whole('alerts.slo.min_requests', 50, 1, 1_000_000),
  fastRate: number('alerts.slo.fast_burn_rate', 14.4, 1, 1000),
  fastLong: whole('alerts.slo.fast_long_minutes', 60, 5, 1440),
  fastShort: whole('alerts.slo.fast_short_minutes', 5, 1, 240),
  slowRate: number('alerts.slo.slow_burn_rate', 6, 1, 1000),
  slowLong: whole('alerts.slo.slow_long_minutes', 360, 5, 1440),
  slowShort: whole('alerts.slo.slow_short_minutes', 30, 1, 240),
  spikeWindow: whole('alerts.error_spike.window_minutes', 5, 1, 60),
  spikeMinRequests: whole('alerts.error_spike.min_requests', 50, 1, 1_000_000),
  spikeRatePct: number('alerts.error_spike.rate_pct', 2, 0.01, 100),
  spikeMultiplier: number('alerts.error_spike.baseline_multiplier', 3, 1, 100),
  spikeBaseline: whole('alerts.error_spike.baseline_minutes', 60, 5, 1440),
} as const;

export type SloSettings = Record<keyof typeof SLO_SETTINGS, number>;

/** Counts of one span of minutes: 5xx answers, and requests less 429s. */
interface Counts {
  errors: number;
  requests: number;
}

/** Minute totals from `first` (minute number, inclusive) to `end` (exclusive), gaps as zero. */
export interface MinuteSeries {
  first: number;
  end: number;
  /** Sum of `[from, to)`, clamped to the series. */
  sum(from: number, to: number): Counts;
}

export const seriesOf = (
  first: number,
  end: number,
  rows: readonly { minute: string; errors: string; requests: string }[],
): MinuteSeries => {
  const length = Math.max(0, end - first);
  const errors = new Array<number>(length + 1).fill(0);
  const requests = new Array<number>(length + 1).fill(0);
  for (const row of rows) {
    const i = Number(row.minute) - first;
    if (i < 0 || i >= length) continue;
    errors[i + 1] = Number(row.errors);
    requests[i + 1] = Number(row.requests);
  }
  for (let i = 1; i <= length; i += 1) {
    errors[i]! += errors[i - 1]!;
    requests[i]! += requests[i - 1]!;
  }
  const at = (minute: number) => Math.min(length, Math.max(0, minute - first));
  return {
    first,
    end,
    sum: (from, to) => ({
      errors: errors[at(to)]! - errors[at(from)]!,
      requests: requests[at(to)]! - requests[at(from)]!,
    }),
  };
};

/** The rollups of `[first, end)` per minute, without the probe routes, 429s out of the count. */
export const readMinutes = async (
  sql: QuerySql,
  first: number,
  end: number,
): Promise<MinuteSeries> => {
  const rows = await sql<{ minute: string; errors: string; requests: string }[]>`
    SELECT (extract(epoch FROM bucket_start)::bigint / 60)::text AS minute,
           sum(errors)::text AS errors,
           sum(requests - rate_limited)::text AS requests
      FROM api_request_rollups
     WHERE bucket_start >= ${new Date(first * MINUTE_MS).toISOString()}::timestamptz
       AND bucket_start < ${new Date(end * MINUTE_MS).toISOString()}::timestamptz
       AND route_key <> ALL(${[...PROBE_ROUTES]}::text[])
     GROUP BY 1`;
  return seriesOf(first, end, rows);
};

/** The latency keys of migration 0328 (P-1099), and the burn floor they share. */
export const LATENCY_SETTINGS = {
  readMs: whole('alerts.latency.read_p95_ms', 200, 10, 60_000),
  writeMs: whole('alerts.latency.write_p95_ms', 400, 10, 60_000),
  deckMs: whole('alerts.latency.deck_p95_ms', 300, 10, 60_000),
  defaultMs: whole('alerts.latency.default_p95_ms', 1000, 10, 60_000),
  window: whole('alerts.latency.window_minutes', 15, 1, 240),
  minRequests: SLO_SETTINGS.minRequests,
} as const;

export type LatencySettings = Record<keyof typeof LATENCY_SETTINGS, number>;

/** A decimal key as thousandths, so ratios are compared on whole numbers (no float edge). */
const milli = (value: number) => BigInt(Math.round(value * 1000));

/** errors / requests > rate × (1 − target): the window burns faster than `rate`. */
export const burnsFaster = (window: Counts, rate: number, targetPct: number): boolean =>
  window.requests > 0 &&
  BigInt(window.errors) * 100_000_000n >
    milli(rate) * milli(100 - targetPct) * BigInt(window.requests);

/** errors / requests > pct %. */
export const shareOver = (window: Counts, pct: number): boolean =>
  window.requests > 0 && BigInt(window.errors) * 100_000n > milli(pct) * BigInt(window.requests);

/** The window's share over `multiplier` times the baseline's; never on an empty or clean baseline. */
const overBaseline = (window: Counts, baseline: Counts, multiplier: number): boolean =>
  window.requests > 0 &&
  baseline.requests > 0 &&
  baseline.errors > 0 &&
  BigInt(window.errors) * BigInt(baseline.requests) * 1000n >
    milli(multiplier) * BigInt(baseline.errors) * BigInt(window.requests);

/** A rule, asked for the windows that end at minute `end` (exclusive). */
type Rule = (series: MinuteSeries, end: number) => boolean;

/** The burn floor (coordinator ruling, 27 Dec 2026): the long window needs this many requests. */
const enough = (window: Counts, s: SloSettings) => window.requests >= s.minRequests;

export const fastBurn =
  (s: SloSettings): Rule =>
  (series, end) =>
    enough(series.sum(end - s.fastLong, end), s) &&
    burnsFaster(series.sum(end - s.fastLong, end), s.fastRate, s.targetPct) &&
    burnsFaster(series.sum(end - s.fastShort, end), s.fastRate, s.targetPct);

export const slowBurn =
  (s: SloSettings): Rule =>
  (series, end) =>
    enough(series.sum(end - s.slowLong, end), s) &&
    burnsFaster(series.sum(end - s.slowLong, end), s.slowRate, s.targetPct) &&
    burnsFaster(series.sum(end - s.slowShort, end), s.slowRate, s.targetPct);

export const errorSpike =
  (s: SloSettings): Rule =>
  (series, end) => {
    const window = series.sum(end - s.spikeWindow, end);
    if (window.requests < s.spikeMinRequests) return false;
    const baseline = series.sum(end - s.spikeWindow - s.spikeBaseline, end - s.spikeWindow);
    return shareOver(window, s.spikeRatePct) || overBaseline(window, baseline, s.spikeMultiplier);
  };

/**
 * The episode the rule is in at `end`, as its dedupe suffix, or null when the rule does not hold:
 * the ISO minute it began, or `ongoing:<horizon bucket>` when it holds over the whole horizon.
 */
export const episodeOf = <S = MinuteSeries>(
  rule: (series: S, end: number) => boolean,
  series: S,
  end: number,
): string | null => {
  if (!rule(series, end)) return null;
  for (let at = end - 1; at > end - EPISODE_HORIZON_MINUTES; at -= 1) {
    if (!rule(series, at)) return new Date((at + 1) * MINUTE_MS).toISOString();
  }
  const bucket = Math.floor(end / EPISODE_HORIZON_MINUTES) * EPISODE_HORIZON_MINUTES;
  return `ongoing:${new Date(bucket * MINUTE_MS).toISOString()}`;
};

export interface SloOutcome {
  /** The episode each rule is in now (its dedupe suffix), or null. */
  fast: string | null;
  slow: string | null;
  spike: string | null;
  /** Bell rows written this run. */
  notified: number;
}

/** The longest span any rule reads back from its end minute. */
const reach = (s: SloSettings) =>
  Math.max(s.fastLong, s.fastShort, s.slowLong, s.slowShort, s.spikeWindow + s.spikeBaseline);

/** One evaluation at `now`, on the pool or inside the caller's transaction. */
export const evaluateSlo = async (
  sql: QuerySql,
  settings: SloSettings,
  { now = new Date() }: { now?: Date } = {},
): Promise<SloOutcome> => {
  const end = Math.floor(now.getTime() / MINUTE_MS);
  const rules = { fast: fastBurn(settings), slow: slowBurn(settings), spike: errorSpike(settings) };
  const recent = await readMinutes(sql, end - reach(settings), end);
  const holding = Object.values(rules).some((rule) => rule(recent, end));
  const outcome: SloOutcome = { fast: null, slow: null, spike: null, notified: 0 };
  if (!holding) return outcome;
  // Only now the look-back: the minutes of the horizon, and what each of them reads.
  const series = await readMinutes(sql, end - EPISODE_HORIZON_MINUTES - reach(settings), end);
  outcome.fast = episodeOf(rules.fast, series, end);
  outcome.slow = episodeOf(rules.slow, series, end);
  outcome.spike = episodeOf(rules.spike, series, end);
  // The overview until A32 exists (MOD-17-ADM-01; see ADMIN_NOTICE_LINKS.overview).
  const link = ADMIN_NOTICE_LINKS.overview();
  if (outcome.fast) {
    outcome.notified += await notifySuperAdmins(sql, {
      type: SLO_BURN_TYPE,
      title: 'fast',
      link,
      dedupeKey: `${SLO_BURN_TYPE}:fast:${outcome.fast}`,
      priority: 1,
    });
  }
  if (outcome.slow) {
    outcome.notified += await notifySuperAdmins(sql, {
      type: SLO_BURN_TYPE,
      title: 'slow',
      link,
      dedupeKey: `${SLO_BURN_TYPE}:slow:${outcome.slow}`,
      priority: 2,
    });
  }
  if (outcome.spike) {
    outcome.notified += await notifySuperAdmins(sql, {
      type: ERROR_SPIKE_TYPE,
      title: 'fleet',
      link,
      dedupeKey: `${ERROR_SPIKE_TYPE}:${outcome.spike}`,
      priority: 1,
    });
  }
  return outcome;
};

/** Per-minute counts of one key (a channel, a provider), as `keyedEpisodes` reads them. */
export interface KeyedMinute {
  key: string;
  minute: string;
  errors: string;
  requests: string;
}

/**
 * P-1099: the episode (dedupe suffix) of each key for which `rule` holds at `end`, from per-minute
 * counts `read` returns for `[first, end)` (only the keys named, when it names any). As
 * `evaluateSlo`: the last `reach` minutes first, the horizon only for the keys that hold now.
 */
export const keyedEpisodes = async (
  read: (first: number, end: number, only: readonly string[] | null) => Promise<KeyedMinute[]>,
  rule: Rule,
  end: number,
  reach: number,
): Promise<Map<string, string>> => {
  const grouped = (rows: KeyedMinute[], first: number) => {
    const keys = new Map<string, KeyedMinute[]>();
    for (const row of rows) keys.set(row.key, [...(keys.get(row.key) ?? []), row]);
    return new Map([...keys].map(([key, list]) => [key, seriesOf(first, end, list)]));
  };
  const recent = grouped(await read(end - reach, end, null), end - reach);
  const holding = [...recent].filter(([, series]) => rule(series, end)).map(([key]) => key);
  const episodes = new Map<string, string>();
  if (holding.length === 0) return episodes;
  const first = end - EPISODE_HORIZON_MINUTES - reach;
  const series = grouped(await read(first, end, holding), first);
  for (const key of holding.sort()) {
    const episode = episodeOf(rule, series.get(key) ?? seriesOf(first, end, []), end);
    if (episode) episodes.set(key, episode);
  }
  return episodes;
};

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** The p95 budget of a route (P-1099): the deck, a read, a write, or the default. */
export const budgetOf = (routeKey: string, method: string, s: LatencySettings): number => {
  if (method === 'GET') return routeKey === DECK_ROUTE_KEY ? s.deckMs : s.readMs;
  if (WRITE_METHODS.has(method)) return s.writeMs;
  return s.defaultMs;
};

interface Minute {
  p95: number;
  requests: number;
}

/** One route's minutes: the largest p95 and the requests (429s out) of each minute with a p95. */
export interface RouteMinutes {
  budget: number;
  minutes: ReadonlyMap<number, Minute>;
}

/**
 * The latency rule at `end`: every minute of the window has traffic and a p95 over the budget, and
 * the window holds at least `minRequests` requests. A minute with no traffic breaks it.
 */
export const overBudget =
  (s: LatencySettings) =>
  (route: RouteMinutes, end: number): boolean => {
    let requests = 0;
    for (let at = end - s.window; at < end; at += 1) {
      const minute = route.minutes.get(at);
      if (!minute || minute.p95 <= route.budget) return false;
      requests += minute.requests;
    }
    return requests >= s.minRequests;
  };

/** The rollups of `[first, end)` per route, method and minute (probe routes out). */
const readRouteMinutes = async (
  sql: QuerySql,
  s: LatencySettings,
  first: number,
  end: number,
  only: readonly string[] | null,
): Promise<Map<string, RouteMinutes>> => {
  const rows = await sql<
    { route_key: string; method: string; minute: string; p95: number; requests: string }[]
  >`
    SELECT route_key, method,
           (extract(epoch FROM bucket_start)::bigint / 60)::text AS minute,
           max(p95_ms) AS p95,
           sum(requests - rate_limited)::text AS requests
      FROM api_request_rollups
     WHERE bucket_start >= ${new Date(first * MINUTE_MS).toISOString()}::timestamptz
       AND bucket_start < ${new Date(end * MINUTE_MS).toISOString()}::timestamptz
       AND route_key <> ALL(${[...PROBE_ROUTES]}::text[])
       AND p95_ms IS NOT NULL
       AND ${only ? sql`(method || ' ' || route_key) = ANY(${[...only]}::text[])` : sql`true`}
     GROUP BY 1, 2, 3`;
  const out = new Map<string, RouteMinutes & { minutes: Map<number, Minute> }>();
  for (const row of rows) {
    const key = `${row.method} ${row.route_key}`;
    const route = out.get(key) ?? {
      budget: budgetOf(row.route_key, row.method, s),
      minutes: new Map<number, Minute>(),
    };
    out.set(key, route);
    route.minutes.set(Number(row.minute), { p95: Number(row.p95), requests: Number(row.requests) });
  }
  return out;
};

export interface LatencyOutcome {
  /** Each route over its budget now, as `METHOD route_key`, with its episode. */
  routes: { route: string; episode: string }[];
  notified: number;
}

/** The latency SLO at `now` (P-1099), on the pool or inside the caller's transaction. */
export const evaluateLatency = async (
  sql: QuerySql,
  s: LatencySettings,
  { now = new Date() }: { now?: Date } = {},
): Promise<LatencyOutcome> => {
  const end = Math.floor(now.getTime() / MINUTE_MS);
  const rule = overBudget(s);
  const recent = await readRouteMinutes(sql, s, end - s.window, end, null);
  const holding = [...recent].filter(([, route]) => rule(route, end)).map(([key]) => key);
  const outcome: LatencyOutcome = { routes: [], notified: 0 };
  if (holding.length === 0) return outcome;
  const first = end - EPISODE_HORIZON_MINUTES - s.window;
  const series = await readRouteMinutes(sql, s, first, end, holding);
  for (const key of holding.sort()) {
    const route = series.get(key) ?? recent.get(key)!;
    const episode = episodeOf(rule, route, end);
    if (!episode) continue;
    outcome.routes.push({ route: key, episode });
    outcome.notified += await notifySuperAdmins(sql, {
      type: LATENCY_TYPE,
      title: key,
      // The overview until A32 exists, as the burn (MOD-17-ADM-01).
      link: ADMIN_NOTICE_LINKS.overview(),
      dedupeKey: `${LATENCY_TYPE}:${key}:${episode}`,
      priority: 1,
    });
  }
  return outcome;
};

export const sloEvaluate = defineJob({
  name: SLO_EVALUATE_JOB,
  // Every minute: an attempt never outlives the next run.
  expireInSeconds: 50,
  async handle(_payload, { database, logger }) {
    const settings = await readBoundedSettings(database.sql, SLO_SETTINGS);
    const outcome = await evaluateSlo(database.sql, settings);
    const latency = await evaluateLatency(
      database.sql,
      await readBoundedSettings(database.sql, LATENCY_SETTINGS),
    );
    const fields = { ...outcome, slowRoutes: latency.routes.map((r) => r.route) };
    if (outcome.fast || outcome.slow || outcome.spike || latency.routes.length > 0)
      logger.warn('slo rules holding', fields);
    else logger.info('slo evaluated', fields);
  },
});
