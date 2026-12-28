import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';
import { createLogger } from '../platform/logger';
import {
  API_OPTIONAL_FEATURES,
  offFeatureLines,
  type OptionalFeature,
  warnOffFeatures,
} from './off-features';

// A value no line may ever carry, in full or in part.
const FAKE = 'p1163-fake-value-zq9x7w';
const NAMES = API_OPTIONAL_FEATURES.flatMap(({ names }) => names);
const allSet = Object.fromEntries(NAMES.map((name) => [name, FAKE]));

const log = spyOn(console, 'log').mockImplementation(() => {});
afterEach(() => log.mockClear());
afterAll(() => log.mockRestore());

describe('API optional features (P-1163)', () => {
  test('lists the four silent secrets and survey rows A11, A19, A21, A23', () => {
    expect(NAMES).toEqual([
      'CMS_BUILD_TOKEN',
      'CMS_PREVIEW_SECRET',
      'PUBLIC_FORM_TOKEN_KEY',
      'REDIRECT_EVENTS_SECRET',
      'TERMII_API_KEY',
      'TERMII_SENDER_ID',
      'TERMII_BASE_URL',
      'FLUTTERWAVE_SECRET_KEY',
      'BILLING_WEB_URL',
      'SENTRY_DSN_API',
      'TRUST_EDGE_CITY_HEADER',
    ]);
  });

  for (const { feature, names } of API_OPTIONAL_FEATURES) {
    for (const name of names) {
      test(`${name} unset outside local: one "${feature} off" line naming it`, () => {
        for (const appEnv of ['dev', 'staging', 'production']) {
          const source: Record<string, string | undefined> = { ...allSet, [name]: undefined };
          expect(offFeatureLines(appEnv, API_OPTIONAL_FEATURES, source)).toEqual([
            { message: `${feature} off: ${name} not set`, fields: { missing: [name] } },
          ]);
          // Blank counts as unset.
          source[name] = '';
          expect(offFeatureLines(appEnv, API_OPTIONAL_FEATURES, source)).toHaveLength(1);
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
    expect(warnOffFeatures('production', API_OPTIONAL_FEATURES, allSet, (m) => warns.push(m))).toBe(
      0,
    );
    expect(warns).toEqual([]);
  });

  test('local: no line, even with nothing set', () => {
    const warns: string[] = [];
    expect(warnOffFeatures('local', API_OPTIONAL_FEATURES, {}, (m) => warns.push(m))).toBe(0);
    expect(warns).toEqual([]);
  });

  test('through the real logger: the unset names, never a value', () => {
    // Half the names carry the fake value, the others are unset.
    const source = Object.fromEntries(NAMES.filter((_, i) => i % 2 === 0).map((n) => [n, FAKE]));
    const logger = createLogger('info', { service: 'api' });
    const count = warnOffFeatures('staging', API_OPTIONAL_FEATURES, source, (m, f) =>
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
