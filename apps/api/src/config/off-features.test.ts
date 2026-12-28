import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';
import { createLogger } from '../platform/logger';
import {
  API_OPTIONAL_FEATURES,
  featureNames,
  offFeatureLines,
  type OptionalFeature,
  SMS_FEATURE,
  warnOffFeatures,
} from './off-features';

// A value no line may ever carry, in full or in part.
const FAKE = 'p1163-fake-value-zq9x7w';
const NAMES = [...new Set(API_OPTIONAL_FEATURES.flatMap(featureNames))];
const allSet = Object.fromEntries(NAMES.map((name) => [name, FAKE]));
const set = (names: readonly string[]) => Object.fromEntries(names.map((name) => [name, FAKE]));
const ENVS = ['dev', 'staging', 'production'];

const TERMII = ['TERMII_API_KEY', 'TERMII_SENDER_ID', 'TERMII_BASE_URL'];
const TWILIO_SERVICE = ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_MESSAGING_SERVICE_SID'];
const TWILIO_NUMBER = ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER'];
const sms = (appEnv: string, source: Record<string, string | undefined>) =>
  offFeatureLines(appEnv, [SMS_FEATURE], source);

const log = spyOn(console, 'log').mockImplementation(() => {});
afterEach(() => log.mockClear());
afterAll(() => log.mockRestore());

describe('API optional features (P-1163)', () => {
  test('lists the four silent secrets and survey rows A11, A19, A21', () => {
    expect(NAMES).toEqual([
      'CMS_BUILD_TOKEN',
      'CMS_PREVIEW_SECRET',
      'PUBLIC_FORM_TOKEN_KEY',
      'REDIRECT_EVENTS_SECRET',
      'TERMII_API_KEY',
      'TERMII_SENDER_ID',
      'TERMII_BASE_URL',
      'TWILIO_ACCOUNT_SID',
      'TWILIO_AUTH_TOKEN',
      'TWILIO_MESSAGING_SERVICE_SID',
      'TWILIO_FROM_NUMBER',
      'FLUTTERWAVE_SECRET_KEY',
      'BILLING_WEB_URL',
      'SENTRY_DSN_API',
    ]);
  });

  for (const feature of API_OPTIONAL_FEATURES) {
    if (!('names' in feature)) continue;
    for (const name of feature.names) {
      test(`${name} unset outside local: one "${feature.feature} off" line naming it`, () => {
        for (const appEnv of ENVS.filter((e) => !feature.skipIn?.includes(e))) {
          const source: Record<string, string | undefined> = { ...allSet, [name]: undefined };
          expect(offFeatureLines(appEnv, API_OPTIONAL_FEATURES, source)).toEqual([
            { message: `${feature.feature} off: ${name} not set`, fields: { missing: [name] } },
          ]);
          // Blank counts as unset.
          source[name] = '   ';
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

  test('skipIn: no line in a skipped environment, a line in the others', () => {
    const features: OptionalFeature[] = [
      { feature: 'thing', names: ['A_ONE'], skipIn: ['production'] },
    ];
    expect(offFeatureLines('production', features, {})).toEqual([]);
    expect(offFeatureLines('dev', features, {})).toHaveLength(1);
    expect(offFeatureLines('staging', features, {})).toHaveLength(1);
  });

  describe('SMS: one line only when neither Termii nor Twilio can send', () => {
    test('Termii only: no line', () => {
      for (const appEnv of ENVS) expect(sms(appEnv, set(TERMII))).toEqual([]);
    });

    test('Twilio with a Messaging Service only: no line', () => {
      for (const appEnv of ENVS) expect(sms(appEnv, set(TWILIO_SERVICE))).toEqual([]);
    });

    test('Twilio with a from number only: no line outside production, the line in production', () => {
      expect(sms('dev', set(TWILIO_NUMBER))).toEqual([]);
      expect(sms('staging', set(TWILIO_NUMBER))).toEqual([]);
      expect(sms('production', set(TWILIO_NUMBER))).toEqual([
        {
          message: 'SMS off: no vendor configured',
          fields: { missing: [...TERMII, 'TWILIO_MESSAGING_SERVICE_SID'] },
        },
      ]);
    });

    test('neither: the line, naming every missing setting of both', () => {
      expect(sms('staging', {})).toEqual([
        {
          message: 'SMS off: no vendor configured',
          fields: {
            missing: [
              ...TERMII,
              ...TWILIO_SERVICE.slice(0, 2),
              'TWILIO_MESSAGING_SERVICE_SID',
              'TWILIO_FROM_NUMBER',
            ],
          },
        },
      ]);
      // Production does not accept a from number, so it is not named there.
      expect(sms('production', {})).toEqual([
        {
          message: 'SMS off: no vendor configured',
          fields: { missing: [...TERMII, ...TWILIO_SERVICE] },
        },
      ]);
    });

    test('partial configs of both: the line, naming only what is missing', () => {
      const source = {
        TERMII_API_KEY: FAKE,
        TERMII_BASE_URL: FAKE,
        TWILIO_ACCOUNT_SID: FAKE,
        TWILIO_AUTH_TOKEN: '  ',
        TWILIO_FROM_NUMBER: FAKE,
      };
      expect(sms('staging', source)).toEqual([
        {
          message: 'SMS off: no vendor configured',
          fields: {
            missing: ['TERMII_SENDER_ID', 'TWILIO_AUTH_TOKEN', 'TWILIO_MESSAGING_SERVICE_SID'],
          },
        },
      ]);
      // Twilio's account without a sender: still off.
      expect(sms('dev', set(['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN']))).toHaveLength(1);
      // Termii two of three: still off.
      expect(sms('dev', set(TERMII.slice(1)))).toHaveLength(1);
    });

    test('local: no line', () => {
      expect(sms('local', {})).toEqual([]);
    });
  });

  test('every setting set: no line', () => {
    const warns: string[] = [];
    for (const appEnv of ENVS) {
      expect(warnOffFeatures(appEnv, API_OPTIONAL_FEATURES, allSet, (m) => warns.push(m))).toBe(0);
    }
    expect(warns).toEqual([]);
  });

  test('local: no line, even with nothing set', () => {
    const warns: string[] = [];
    expect(warnOffFeatures('local', API_OPTIONAL_FEATURES, {}, (m) => warns.push(m))).toBe(0);
    expect(warns).toEqual([]);
  });

  test('through the real logger: the unset names, never a value', () => {
    // Half the names carry the fake value, the others are unset (SMS is off: no vendor is whole).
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
      expect(line.message).toMatch(/ off: ([A-Z0-9_, ]+ not set|no vendor configured)$/);
      expect(Array.isArray(line.missing)).toBe(true);
    }
  });
});
