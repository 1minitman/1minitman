import { describe, expect, test } from 'bun:test';
import { healthRoute, readinessRoute, workerHealthRoute } from '@1minitman/contracts/routes';
import { PROBE_ROUTES } from '../platform/probe-routes';
import {
  EPISODE_HORIZON_MINUTES,
  episodeOf,
  errorSpike,
  fastBurn,
  seriesOf,
  slowBurn,
  SLO_SETTINGS,
  type SloSettings,
} from './slo-evaluate';

// P-1089 (TRX-865): the rules of `slo.evaluate` on synthetic minute totals, at the coordinator's
// ruled values (the fallbacks equal the seeds of migration 0328): each fires just past its
// threshold and not at it, and the episode a rule is in is named by its first minute.

const S = Object.fromEntries(
  Object.entries(SLO_SETTINGS).map(([name, setting]) => [name, setting.fallback]),
) as SloSettings;

const END = 30_000_000; // a minute number
/** `minutes` minutes before END, each with `requests` (429s already out) and `errors`. */
const uniform = (minutes: number, requests: number, errors: number, end = END) =>
  seriesOf(
    end - 2000,
    end,
    Array.from({ length: minutes }, (_, i) => ({
      minute: String(end - 1 - i),
      requests: String(requests),
      errors: String(errors),
    })),
  );

describe('the ruled values', () => {
  test('fallbacks are the coordinator rulings of 26 Dec 2026', () => {
    expect(S).toEqual({
      targetPct: 99.9,
      minRequests: 50,
      fastRate: 14.4,
      fastLong: 60,
      fastShort: 5,
      slowRate: 6,
      slowLong: 360,
      slowShort: 30,
      spikeWindow: 5,
      spikeMinRequests: 50,
      spikeRatePct: 2,
      spikeMultiplier: 3,
      spikeBaseline: 60,
    });
  });

  test('the probe routes are the contracts` three probes', () => {
    expect([...PROBE_ROUTES].sort()).toEqual(
      [healthRoute.path, readinessRoute.path, workerHealthRoute.path].sort(),
    );
  });
});

describe('availability burn', () => {
  // 14.4 x (1 - 0.999) = 1.44% of requests; 6 x 0.1% = 0.6%.
  test('fast: 145 errors in 10,000 a minute fires; 144 (exactly 14.4x) does not', () => {
    expect(fastBurn(S)(uniform(60, 10_000, 145), END)).toBe(true);
    expect(fastBurn(S)(uniform(60, 10_000, 144), END)).toBe(false);
  });

  test('fast needs both windows: a burst only in the last 5 minutes, or only before them, does not fire', () => {
    const burstOnly = seriesOf(END - 2000, END, [
      ...Array.from({ length: 55 }, (_, i) => ({
        minute: String(END - 6 - i),
        requests: '10000',
        errors: '0',
      })),
      ...Array.from({ length: 5 }, (_, i) => ({
        minute: String(END - 1 - i),
        requests: '10000',
        errors: '500',
      })),
    ]);
    // 2,500 of 600,000 over the hour (0.42%): the 5-minute window alone burns fast.
    expect(fastBurn(S)(burstOnly, END)).toBe(false);
    const recovered = seriesOf(END - 2000, END, [
      ...Array.from({ length: 55 }, (_, i) => ({
        minute: String(END - 6 - i),
        requests: '10000',
        errors: '300',
      })),
      ...Array.from({ length: 5 }, (_, i) => ({
        minute: String(END - 1 - i),
        requests: '10000',
        errors: '0',
      })),
    ]);
    expect(fastBurn(S)(recovered, END)).toBe(false);
  });

  test('slow: 61 errors in 10,000 a minute over 6 hours fires; 60 (exactly 6x) does not; neither burns fast', () => {
    expect(slowBurn(S)(uniform(360, 10_000, 61), END)).toBe(true);
    expect(slowBurn(S)(uniform(360, 10_000, 60), END)).toBe(false);
    expect(fastBurn(S)(uniform(360, 10_000, 61), END)).toBe(false);
  });

  test('the burn floor: 49 requests in the long window never burn, 50 can (fast and slow)', () => {
    const one = (n: number) =>
      seriesOf(END - 2000, END, [
        { minute: String(END - 1), requests: String(n), errors: String(n) },
      ]);
    expect(fastBurn(S)(one(49), END)).toBe(false);
    expect(slowBurn(S)(one(49), END)).toBe(false);
    expect(fastBurn(S)(one(50), END)).toBe(true);
    expect(slowBurn(S)(one(50), END)).toBe(true);
  });

  test('no traffic never burns', () => {
    expect(fastBurn(S)(uniform(0, 0, 0), END)).toBe(false);
    expect(slowBurn(S)(uniform(360, 0, 0), END)).toBe(false);
  });
});

describe('fleet 5xx spike', () => {
  test('over 2%: 2 errors in 50 requests fires; 1 in 50 (exactly 2%) does not', () => {
    const window = (errors: number[], requests = 10) =>
      seriesOf(
        END - 2000,
        END,
        errors.map((e, i) => ({
          minute: String(END - 1 - i),
          requests: String(requests),
          errors: String(e),
        })),
      );
    expect(errorSpike(S)(window([1, 1, 0, 0, 0]), END)).toBe(true);
    expect(errorSpike(S)(window([1, 0, 0, 0, 0]), END)).toBe(false);
  });

  test('at least 50 requests: 50 fires, 49 does not, however high the rate', () => {
    const minutes = (counts: number[]) =>
      seriesOf(
        END - 2000,
        END,
        counts.map((n, i) => ({
          minute: String(END - 1 - i),
          requests: String(n),
          errors: String(n),
        })),
      );
    expect(errorSpike(S)(minutes([10, 10, 10, 10, 10]), END)).toBe(true);
    expect(errorSpike(S)(minutes([10, 10, 10, 10, 9]), END)).toBe(false);
  });

  test('over 3x the previous hour: 16 in 1,000 after 0.5% fires; 15 (exactly 3x) does not; both under 2%', () => {
    const spike = (perMinute: number[]) =>
      seriesOf(END - 2000, END, [
        ...perMinute.map((e, i) => ({
          minute: String(END - 1 - i),
          requests: '200',
          errors: String(e),
        })),
        ...Array.from({ length: 60 }, (_, i) => ({
          minute: String(END - 6 - i),
          requests: '200',
          errors: '1',
        })),
      ]);
    expect(errorSpike(S)(spike([4, 3, 3, 3, 3]), END)).toBe(true);
    expect(errorSpike(S)(spike([3, 3, 3, 3, 3]), END)).toBe(false);
  });

  test('a clean previous hour is no baseline: 1.6% after a clean hour does not fire', () => {
    const series = seriesOf(
      END - 2000,
      END,
      [4, 3, 3, 3, 3].map((e, i) => ({
        minute: String(END - 1 - i),
        requests: '200',
        errors: String(e),
      })),
    );
    expect(errorSpike(S)(series, END)).toBe(false);
  });
});

describe('episodes', () => {
  const holdsFrom =
    (start: number, gaps: number[] = []) =>
    (_series: unknown, at: number) =>
      at >= start && !gaps.includes(at);
  const none = seriesOf(0, 0, []);

  test('named by the first minute of the run that holds now; null when it does not hold', () => {
    const iso = (minute: number) => new Date(minute * 60_000).toISOString();
    expect(episodeOf(holdsFrom(END - 10), none, END)).toBe(iso(END - 10));
    // A minute later the same episode, the same name.
    expect(episodeOf(holdsFrom(END - 10), none, END + 1)).toBe(iso(END - 10));
    // A minute that clears it starts a new episode.
    expect(episodeOf(holdsFrom(END - 10, [END - 3]), none, END)).toBe(iso(END - 2));
    expect(episodeOf(holdsFrom(END + 1), none, END)).toBeNull();
  });

  test('longer than the horizon: one name per horizon', () => {
    const always = holdsFrom(0);
    const a = episodeOf(always, none, END);
    expect(a).toStartWith('ongoing:');
    expect(episodeOf(always, none, END + 1)).toBe(a);
    const nextBucket = (Math.floor(END / EPISODE_HORIZON_MINUTES) + 1) * EPISODE_HORIZON_MINUTES;
    expect(episodeOf(always, none, nextBucket)).not.toBe(a);
  });
});
