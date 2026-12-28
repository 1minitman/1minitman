import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';
import { createLogger } from '../platform/logger';
import {
  offFeatureLines,
  type OptionalFeature,
  WORKER_OPTIONAL_FEATURES,
  warnOffFeatures,
} from './off-features';

// A value no line may ever carry, in full or in part.
const FAKE = 'p1163-fake-value-zq9x7w';
const NAMES = WORKER_OPTIONAL_FEATURES.flatMap(({ names }) => names);
const allSet = Object.fromEntries(NAMES.map((name) => [name, FAKE]));

const log = spyOn(console, 'log').mockImplementation(() => {});
afterEach(() => log.mockClear());
afterAll(() => log.mockRestore());

describe('worker optional features (P-1163)', () => {
  test('lists the survey rows: W18, W19, W24-W26, W28-W31', () => {
    expect(NAMES).toEqual([
      'SITE_BUILD_GITHUB_TOKEN',
      'SITE_BUILD_GITHUB_REPOSITORY',
      'SITE_BUILD_WORKFLOW',
      'SITE_BUILD_REF',
      'CLOUDFLARE_SITE_TOKEN',
      'CLOUDFLARE_ACCOUNT_ID',
      'CLOUDFLARE_PAGES_PROJECT_SITE',
      'PUBLIC_SITE_URL',
      'CF_ACCESS_CLIENT_ID',
      'CF_ACCESS_CLIENT_SECRET',
      'TERMII_API_KEY',
      'TERMII_SENDER_ID',
      'TERMII_BASE_URL',
      'EXPO_PUSH_ACCESS_TOKEN',
      'R2_BUCKET_I18N_SNAPSHOTS',
      'REVENUECAT_SECRET_API_KEY',
      'FLUTTERWAVE_SECRET_KEY',
      'SENTRY_DSN_WORKER',
      'ERASURE_LOG_HMAC_KEY_PREVIOUS',
    ]);
  });

  for (const { feature, names } of WORKER_OPTIONAL_FEATURES) {
    for (const name of names) {
      test(`${name} unset outside local: one "${feature} off" line naming it`, () => {
        for (const appEnv of ['dev', 'staging', 'production']) {
          const source: Record<string, string | undefined> = { ...allSet, [name]: undefined };
          expect(offFeatureLines(appEnv, WORKER_OPTIONAL_FEATURES, source)).toEqual([
            { message: `${feature} off: ${name} not set`, fields: { missing: [name] } },
          ]);
          // Blank counts as unset.
          source[name] = '   ';
          expect(offFeatureLines(appEnv, WORKER_OPTIONAL_FEATURES, source)).toHaveLength(1);
        }
      });
    }
  }

  test('several names of one feature: one line, names joined in order', () => {
    const features: OptionalFeature[] = [{ feature: 'thing', names: ['A_ONE', 'A_TWO', 'A_3'] }];
    expect(offFeatureLines('staging', features, { A_TWO: FAKE })).toEqual([
      { message: 'thing off: A_ONE, A_3 not set', fields: { missing: ['A_ONE', 'A_3'] } },
    ]);
  });

  test('every setting set: no line', () => {
    const warns: string[] = [];
    expect(
      warnOffFeatures('production', WORKER_OPTIONAL_FEATURES, allSet, (m) => warns.push(m)),
    ).toBe(0);
    expect(warns).toEqual([]);
  });

  test('local: no line, even with nothing set', () => {
    const warns: string[] = [];
    expect(warnOffFeatures('local', WORKER_OPTIONAL_FEATURES, {}, (m) => warns.push(m))).toBe(0);
    expect(warns).toEqual([]);
  });

  test('nothing set on staging: one line per feature through the real logger, no value', () => {
    // Half the names carry the fake value, the others are unset: the logged lines name the
    // unset ones and never show the value of the set ones.
    const source = Object.fromEntries(NAMES.filter((_, i) => i % 2 === 0).map((n) => [n, FAKE]));
    const logger = createLogger('info', { service: 'worker' });
    const count = warnOffFeatures('staging', WORKER_OPTIONAL_FEATURES, source, (m, f) =>
      logger.warn(m, f),
    );
    expect(count).toBeGreaterThan(0);
    expect(log).toHaveBeenCalledTimes(count);
    const out = log.mock.calls.map(([line]) => String(line)).join('\n');
    expect(out).not.toContain(FAKE);
    expect(out).not.toContain(FAKE.slice(0, 8));
    for (const [i, name] of NAMES.entries()) {
      if (i % 2 === 1) expect(out).toContain(name);
    }
    for (const line of log.mock.calls.map(
      ([l]) => JSON.parse(String(l)) as Record<string, unknown>,
    )) {
      expect(line.level).toBe('warn');
      expect(line.message).toMatch(/ off: [A-Z0-9_, ]+ not set$/);
      expect(Array.isArray(line.missing)).toBe(true);
    }
  });
});
