import { readDetectThresholds, type DetectRule, type DetectThresholds } from '@1minitman/contracts';
import { withWorkerTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { DETECT_RULE_DEFS, windowAt, type DetectWindow } from './detect-rules';

// The staging attack baseline (P-1268, TRX-1042; GAP-MOD17-07): what each `security.detect.*` rule
// would have counted over a past period, so the owner sets the production thresholds above what
// normal traffic does. Each rule runs its own query from `detect-rules.ts`, the one the job runs,
// at the lowest threshold, over windows aligned as the job aligns them. Read only, in a read-only
// transaction. Counts only: no network, address or account leaves this module.

/** The value each rule compares with its threshold, as its query names it. */
export const RULE_METRIC: Record<DetectRule, string> = {
  credential_stuffing: 'attempts',
  password_spraying: 'accounts',
  otp_abuse: 'sends',
  signup_farming: 'signups',
  scraping: 'reads',
  webhook_forgery: 'refused',
  error_spike: 'errors',
  admin_attack: 'attempts',
};

/** The thresholds a baseline asks with: everything a rule's query returns, at any count. */
const LOWEST = { threshold: 1 } as const;
/** Spraying: one account or more, any number of tries per account. */
const LOWEST_SPRAYING = { threshold: 2_147_483_647, accounts: 1 } as const;

/** The candidate thresholds the report counts firings for, by default. */
export const DEFAULT_CANDIDATES = [5, 10, 20, 50, 100, 200, 500, 1000] as const;
/** The window the report uses for a rule that is off and given none. */
export const DEFAULT_WINDOW_MINUTES = 15;
/** More windows than this, per rule, is refused: ask for a shorter period or a longer window. */
export const MAX_WINDOWS = 5000;

export interface RuleBaseline {
  rule: DetectRule;
  metric: string;
  window_minutes: number;
  /** Where the window came from: the rule's configured value, `--window`, or the default. */
  window_from: 'configured' | 'given' | 'default';
  windows: number;
  /** Windows with any activity counted by the rule. */
  active_windows: number;
  /** (window, network) pairs with activity. */
  samples: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  /** Per candidate threshold: the (window, network) pairs and the windows it would have fired in. */
  would_fire: { threshold: number; pairs: number; windows: number }[];
  /** The next 1-2-5 number at or above twice the maximum; null with no activity. */
  suggested_threshold: number | null;
  /** Password spraying only: the most tries on one account by one network in one window. */
  most_per_account_max?: number;
}

/** The value at `fraction` of the sorted values (nearest rank); 0 for none. */
export const percentile = (sorted: readonly number[], fraction: number): number => {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil(fraction * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1]!;
};

/** The smallest of 1, 2, 5, 10, 20, 50, … at or above `value`. */
export const nextOneTwoFive = (value: number): number => {
  let scale = 1;
  for (;;) {
    for (const step of [1, 2, 5]) if (step * scale >= value) return step * scale;
    scale *= 10;
  }
};

/** The suggestion: room of twice the worst normal window, never below 5; null with no activity. */
export const suggestThreshold = (max: number): number | null =>
  max <= 0 ? null : Math.max(5, nextOneTwoFive(2 * max));

/** The aligned windows of `minutes` that start within [from, to). */
export const windowsBetween = (from: Date, to: Date, minutes: number): DetectWindow[] => {
  const length = minutes * 60_000;
  const windows: DetectWindow[] = [];
  for (let w = windowAt(from, minutes); w.start < to;) {
    windows.push(w);
    w = { start: w.end, end: new Date(w.end.getTime() + length) };
  }
  return windows;
};

/** The statistics of one rule from its samples: per window, the metric of each active network. */
export const summarise = (
  samples: { window: number; value: number; mostPerAccount?: number }[],
  windows: number,
  candidates: readonly number[],
): Omit<RuleBaseline, 'rule' | 'metric' | 'window_minutes' | 'window_from'> => {
  const values = samples.map((s) => s.value).sort((a, b) => a - b);
  const max = values.at(-1) ?? 0;
  const most = samples.map((s) => s.mostPerAccount).filter((v): v is number => v !== undefined);
  return {
    windows,
    active_windows: new Set(samples.map((s) => s.window)).size,
    samples: samples.length,
    p50: percentile(values, 0.5),
    p95: percentile(values, 0.95),
    p99: percentile(values, 0.99),
    max,
    would_fire: candidates.map((threshold) => {
      const firing = samples.filter((s) => s.value >= threshold);
      return {
        threshold,
        pairs: firing.length,
        windows: new Set(firing.map((s) => s.window)).size,
      };
    }),
    suggested_threshold: suggestThreshold(max),
    ...(most.length > 0 ? { most_per_account_max: Math.max(...most) } : {}),
  };
};

export interface BaselineOptions {
  from: Date;
  to: Date;
  /** One window for every rule; else each rule's configured window, else the default. */
  windowMinutes?: number;
  candidates?: readonly number[];
  /** Only these rules; every rule by default. */
  rules?: readonly DetectRule[];
}

/** The configured `security.detect.*` values, by rule (null: off or not of its shape). */
export const readConfiguredThresholds = async (
  database: Database,
): Promise<Record<DetectRule, DetectThresholds | null>> => {
  const keys = DETECT_RULE_DEFS.map((def) => `security.detect.${def.rule}`);
  const rows = (await database.db.execute(
    sql`SELECT key, value FROM remote_config WHERE key = ANY(${`{${keys.join(',')}}`}::text[])`,
  )) as unknown as { key: string; value: unknown }[];
  const byKey = new Map(rows.map((row) => [row.key, row.value]));
  return Object.fromEntries(
    DETECT_RULE_DEFS.map((def) => [
      def.rule,
      readDetectThresholds(def.rule, byKey.get(`security.detect.${def.rule}`) ?? null),
    ]),
  ) as Record<DetectRule, DetectThresholds | null>;
};

/**
 * Every chosen rule's baseline over [from, to). Refuses (throws) a period of more than
 * `MAX_WINDOWS` windows for a rule, before any rule is read.
 */
export const detectBaseline = async (
  database: Database,
  options: BaselineOptions,
): Promise<RuleBaseline[]> => {
  if (!(options.from < options.to))
    throw new Error('the period is empty: --from must be before --to');
  const configured = await readConfiguredThresholds(database);
  const defs = DETECT_RULE_DEFS.filter((def) => !options.rules || options.rules.includes(def.rule));
  const plans = defs.map((def) => {
    const own = configured[def.rule]?.window_minutes;
    const minutes = options.windowMinutes ?? own ?? DEFAULT_WINDOW_MINUTES;
    const from: RuleBaseline['window_from'] = options.windowMinutes
      ? 'given'
      : own
        ? 'configured'
        : 'default';
    return { def, minutes, from, windows: windowsBetween(options.from, options.to, minutes) };
  });
  const tooMany = plans.find((plan) => plan.windows.length > MAX_WINDOWS);
  if (tooMany) {
    throw new Error(
      `${tooMany.def.rule}: ${tooMany.windows.length} windows of ${tooMany.minutes} min is more than ${MAX_WINDOWS}; shorten the period or lengthen --window`,
    );
  }
  const candidates = options.candidates ?? DEFAULT_CANDIDATES;
  return withWorkerTx(database, async (tx) => {
    await tx.execute(sql`SET TRANSACTION READ ONLY`);
    const results: RuleBaseline[] = [];
    for (const { def, minutes, from, windows } of plans) {
      const metric = RULE_METRIC[def.rule];
      const samples: { window: number; value: number; mostPerAccount?: number }[] = [];
      for (const [index, window] of windows.entries()) {
        const lowest = def.rule === 'password_spraying' ? LOWEST_SPRAYING : LOWEST;
        const rows = [
          ...((await tx.execute(def.query(lowest as never, window))) as unknown as Record<
            string,
            unknown
          >[]),
        ];
        for (const row of rows) {
          // The subject (a network) is read by the query and dropped here: counts only.
          samples.push({
            window: index,
            value: Number(row[metric]),
            ...(row.most_per_account !== undefined
              ? { mostPerAccount: Number(row.most_per_account) }
              : {}),
          });
        }
      }
      results.push({
        rule: def.rule,
        metric,
        window_minutes: minutes,
        window_from: from,
        ...summarise(samples, windows.length, candidates),
      });
    }
    return results;
  });
};

/** The report as a plain-text table, one row per rule, then the candidate firings. */
export const formatBaseline = (results: readonly RuleBaseline[], from: Date, to: Date): string => {
  const lines = [
    `security.detect baseline, ${from.toISOString()} to ${to.toISOString()} (counts only)`,
    '',
    'rule                 metric    window  active/windows  pairs   p50    p95    p99    max    suggest',
  ];
  const pad = (value: unknown, width: number) => String(value).padEnd(width);
  for (const r of results) {
    lines.push(
      [
        pad(r.rule, 20),
        pad(r.metric, 9),
        pad(`${r.window_minutes}m${r.window_from === 'configured' ? '' : '*'}`, 7),
        pad(`${r.active_windows}/${r.windows}`, 15),
        pad(r.samples, 7),
        pad(r.p50, 6),
        pad(r.p95, 6),
        pad(r.p99, 6),
        pad(r.max, 6),
        r.suggested_threshold ?? 'no activity',
      ].join(' '),
    );
  }
  lines.push('', '* window not configured for this rule: given with --window, or the default.');
  lines.push('', 'Would fire (pairs / windows) at each candidate threshold:');
  for (const r of results) {
    lines.push(
      `  ${pad(r.rule, 20)} ${r.would_fire.map((f) => `${f.threshold}: ${f.pairs}/${f.windows}`).join('  ')}`,
    );
    if (r.most_per_account_max !== undefined) {
      lines.push(`  ${pad('', 20)} most tries on one account: ${r.most_per_account_max}`);
    }
  }
  return lines.join('\n');
};
