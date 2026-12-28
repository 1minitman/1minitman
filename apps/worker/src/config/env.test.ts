import { describe, expect, test } from 'bun:test';
import { appEnvFromProcess, loadEnv } from './env';
import {
  HOSTED_FIELD_KEY,
  HOSTED_KMS_SETTINGS,
  HOSTED_WORKER_SETTINGS,
  hostedWorkerSettings,
} from './hosted-env.test-support';

const base = {
  APP_ENV: 'local',
  WORKER_DATABASE_URL: 'postgres://worker@localhost:5432/db',
  QUEUE_DATABASE_URL: 'postgres://queue@localhost:5432/db',
};

/** A worker that starts in `APP_ENV` (P-1162: every hosted setting set, with synthetic values). */
const hosted = (APP_ENV: string) => ({ ...base, ...hostedWorkerSettings(APP_ENV), APP_ENV });

/** The same without some settings. */
const without = (env: Record<string, string>, ...names: string[]) =>
  Object.fromEntries(Object.entries(env).filter(([name]) => !names.includes(name)));

test('defaults apply and an empty Sentry DSN turns reporting off', () => {
  const env = loadEnv({ ...base, SENTRY_DSN_WORKER: '  ' });
  expect(env.APP_ENV).toBe('local');
  expect(env.APP_VERSION).toBe('0.1.0');
  expect(env.LOG_LEVEL).toBe('info');
  expect(env.SENTRY_DSN_WORKER).toBeUndefined();
});

test('a Sentry DSN is kept when it is a URL', () => {
  const dsn = 'https://key@sentry.example.invalid/1';
  expect(loadEnv({ ...base, SENTRY_DSN_WORKER: dsn }).SENTRY_DSN_WORKER).toBe(dsn);
});

test('an invalid setting is refused with its name', () => {
  expect(() => loadEnv({ ...base, SENTRY_DSN_WORKER: 'not a url' })).toThrow(/SENTRY_DSN_WORKER/);
  expect(() => loadEnv({ QUEUE_DATABASE_URL: base.QUEUE_DATABASE_URL })).toThrow(
    /WORKER_DATABASE_URL/,
  );
});

describe('e-mail and field encryption settings (MOD-11-followup-field-cipher)', () => {
  const key = Buffer.from(new Uint8Array(32).fill(7)).toString('base64');
  const mail = { RESEND_API_KEY: 're_synthetic', EMAIL_FROM: '1minitman <no-reply@example.test>' };
  // A production worker also needs the link bases of its e-mails (MOD-11-WRK-01a, GAP-MOD11-14)
  // and Redis for the inbox signal (MOD-11-WRK-01b, GAP-MOD11-16).
  const links = {
    ADMIN_CONSOLE_ORIGIN: 'https://admin.example.test',
    PUBLIC_SITE_URL: 'https://www.example.test',
    REDIS_URL: 'rediss://default:synthetic@redis.example.test:6379',
  };

  test('optional on local only (P-1162), and kept when set', () => {
    const none = loadEnv(base);
    expect([none.RESEND_API_KEY, none.EMAIL_FROM, none.FIELD_ENCRYPTION_KEY]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    expect(() =>
      loadEnv(without(hosted('staging'), 'RESEND_API_KEY', 'EMAIL_FROM', 'FIELD_ENCRYPTION_KEY')),
    ).toThrow(/RESEND_API_KEY: required outside local[\s\S]*EMAIL_FROM[\s\S]*FIELD_ENCRYPTION_KEY/);
    const set = loadEnv({ ...hosted('staging'), ...mail, FIELD_ENCRYPTION_KEY: key });
    expect([set.RESEND_API_KEY, set.EMAIL_FROM, set.FIELD_ENCRYPTION_KEY]).toEqual([
      mail.RESEND_API_KEY,
      mail.EMAIL_FROM,
      key,
    ]);
  });

  test('a field key that is not 32 bytes in base64 is refused', () => {
    expect(() => loadEnv({ ...base, FIELD_ENCRYPTION_KEY: 'c2hvcnQ=' })).toThrow(
      /FIELD_ENCRYPTION_KEY/,
    );
  });

  test('production needs the Resend key and sender, and refuses the local field key', () => {
    // P-1132: production also signs the erasure log; P-1162: every hosted setting is set.
    const production = without(hosted('production'), ...Object.keys(mail), ...Object.keys(links));
    expect(() => loadEnv(production)).toThrow(/RESEND_API_KEY[\s\S]*EMAIL_FROM/);
    expect(() => loadEnv({ ...production, ...mail })).toThrow(
      /ADMIN_CONSOLE_ORIGIN[\s\S]*PUBLIC_SITE_URL/,
    );
    expect(loadEnv({ ...production, ...mail, ...links }).EMAIL_FROM).toBe(mail.EMAIL_FROM);
    expect(() => loadEnv({ ...production, ...mail, ...links, FIELD_ENCRYPTION_KEY: key })).toThrow(
      /FIELD_ENCRYPTION_KEY: refused in production/,
    );
  });
});

describe('e-mail link bases (MOD-11-WRK-01a, GAP-MOD11-14)', () => {
  test('optional on local only (P-1162), and kept when set', () => {
    const none = loadEnv(base);
    expect([none.ADMIN_CONSOLE_ORIGIN, none.PUBLIC_SITE_URL]).toEqual([undefined, undefined]);
    expect(() =>
      loadEnv(without(hosted('staging'), 'ADMIN_CONSOLE_ORIGIN', 'PUBLIC_SITE_URL')),
    ).toThrow(/ADMIN_CONSOLE_ORIGIN: required outside local[\s\S]*PUBLIC_SITE_URL: required/);
    const set = loadEnv({
      ...base,
      ADMIN_CONSOLE_ORIGIN: 'http://localhost:5173',
      PUBLIC_SITE_URL: 'http://localhost:4321',
    });
    expect([set.ADMIN_CONSOLE_ORIGIN, set.PUBLIC_SITE_URL]).toEqual([
      'http://localhost:5173',
      'http://localhost:4321',
    ]);
  });

  test('the console base is an origin with no path; the site base is a URL', () => {
    expect(() =>
      loadEnv({ ...base, ADMIN_CONSOLE_ORIGIN: 'https://admin.example.test/x' }),
    ).toThrow(/ADMIN_CONSOLE_ORIGIN/);
    expect(() => loadEnv({ ...base, PUBLIC_SITE_URL: 'not a url' })).toThrow(/PUBLIC_SITE_URL/);
  });

  test('https outside local', () => {
    const staging = hosted('staging');
    expect(() =>
      loadEnv({ ...staging, ADMIN_CONSOLE_ORIGIN: 'http://admin.example.test' }),
    ).toThrow(/ADMIN_CONSOLE_ORIGIN: must use https outside local/);
    expect(() => loadEnv({ ...staging, PUBLIC_SITE_URL: 'http://www.example.test' })).toThrow(
      /PUBLIC_SITE_URL: must use https outside local/,
    );
  });
});

describe('SMS and inbox signal settings (MOD-11-WRK-01b, TRX-151)', () => {
  test('Termii is optional everywhere and Redis on local only (P-1162); kept when set', () => {
    const none = loadEnv(base);
    expect([
      none.TERMII_API_KEY,
      none.TERMII_SENDER_ID,
      none.TERMII_BASE_URL,
      none.REDIS_URL,
    ]).toEqual([undefined, undefined, undefined, undefined]);
    expect(loadEnv(hosted('staging')).TERMII_API_KEY).toBeUndefined();
    const set = loadEnv({
      ...hosted('staging'),
      TERMII_API_KEY: 'synthetic',
      TERMII_SENDER_ID: 'Synthetic',
      TERMII_BASE_URL: 'https://termii.example.test',
      REDIS_URL: 'redis://localhost:6379',
    });
    expect([set.TERMII_SENDER_ID, set.TERMII_BASE_URL, set.REDIS_URL]).toEqual([
      'Synthetic',
      'https://termii.example.test',
      'redis://localhost:6379',
    ]);
  });

  test('a base URL or Redis URL that is not a URL is refused', () => {
    expect(() => loadEnv({ ...base, TERMII_BASE_URL: 'termii' })).toThrow(/TERMII_BASE_URL/);
    expect(() => loadEnv({ ...base, REDIS_URL: 'localhost' })).toThrow(/REDIS_URL/);
  });

  test('production and staging need Redis (P-1162) but not Termii', () => {
    const production = without(hosted('production'), 'REDIS_URL');
    expect(() => loadEnv(production)).toThrow(
      'REDIS_URL: required outside local: the heartbeat, external alerts, inbox badges and live signals',
    );
    expect(() => loadEnv(without(hosted('staging'), 'REDIS_URL'))).toThrow(
      /REDIS_URL: required outside local/,
    );
    const redis = 'rediss://default:synthetic@redis.example.test:6379';
    expect(loadEnv({ ...production, REDIS_URL: redis }).TERMII_API_KEY).toBe(undefined);
  });
});

describe('external alert settings (P-1087)', () => {
  test('all optional: blank is unset', () => {
    const env = loadEnv({ ...base, ALERTS_EMAIL_TO: ' ', ALERTS_CHAT_WEBHOOK_URL: '' });
    expect([env.ALERTS_EMAIL_TO, env.ALERTS_EMAIL_FROM, env.ALERTS_CHAT_WEBHOOK_URL]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });

  test('the alias must be an address and the webhook a URL', () => {
    expect(() => loadEnv({ ...base, ALERTS_EMAIL_TO: 'on-call' })).toThrow(/ALERTS_EMAIL_TO/);
    expect(() => loadEnv({ ...base, ALERTS_CHAT_WEBHOOK_URL: 'chat' })).toThrow(
      /ALERTS_CHAT_WEBHOOK_URL/,
    );
    const set = loadEnv({
      ...base,
      ALERTS_EMAIL_TO: 'oncall@example.test',
      ALERTS_EMAIL_FROM: 'Alerts <alerts@example.test>',
      ALERTS_CHAT_WEBHOOK_URL: 'https://chat.example.test/hook',
    });
    expect(set.ALERTS_EMAIL_TO).toBe('oncall@example.test');
    expect(set.ALERTS_CHAT_WEBHOOK_URL).toBe('https://chat.example.test/hook');
  });

  test('the webhook must use https outside local, and its value is never in the error', () => {
    const hook = 'http://chat.example.test/hook-synthetic';
    expect(loadEnv({ ...base, ALERTS_CHAT_WEBHOOK_URL: hook }).ALERTS_CHAT_WEBHOOK_URL).toBe(hook);
    let message = '';
    try {
      loadEnv({ ...hosted('staging'), ALERTS_CHAT_WEBHOOK_URL: hook });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('ALERTS_CHAT_WEBHOOK_URL: must use https outside local');
    expect(message).not.toContain('hook-synthetic');
  });
});

// P-1132 (TRX-906; P-1130 H2, M3, M5): the worker refuses to start on a missing environment, a
// half-set Twilio and an unsigned erasure log in production.
describe('start-up refusals (P-1132)', () => {
  // P-1162: with every other hosted setting a production worker needs.
  const production = {
    ...hosted('production'),
    RESEND_API_KEY: 're_test',
    EMAIL_FROM: 'App <noreply@example.test>',
    ADMIN_CONSOLE_ORIGIN: 'https://admin.example.test',
    PUBLIC_SITE_URL: 'https://example.test',
    REDIS_URL: 'redis://localhost:6379',
    ERASURE_LOG_HMAC_KEY: 'k'.repeat(32),
  };

  test('APP_ENV is required: missing or unknown is refused, never taken as local', () => {
    const { APP_ENV: _, ...noEnv } = base;
    expect(() => loadEnv(noEnv)).toThrow(/APP_ENV/);
    expect(() => loadEnv({ ...base, APP_ENV: 'prod' })).toThrow(/APP_ENV/);
    expect(loadEnv(base).APP_ENV).toBe('local');
  });

  test('a job reads APP_ENV through appEnvFromProcess, which refuses rather than defaulting', () => {
    expect(() => appEnvFromProcess({})).toThrow(/APP_ENV must be one of/);
    expect(() => appEnvFromProcess({ APP_ENV: '  ' })).toThrow(/APP_ENV/);
    expect(() => appEnvFromProcess({ APP_ENV: 'Production' })).toThrow(/APP_ENV/);
    expect(appEnvFromProcess({ APP_ENV: ' staging ' })).toBe('staging');
  });

  test('production needs ERASURE_LOG_HMAC_KEY; elsewhere it stays optional', () => {
    const { ERASURE_LOG_HMAC_KEY: _, ...unsigned } = production;
    expect(() => loadEnv(unsigned)).toThrow(/ERASURE_LOG_HMAC_KEY/);
    expect(loadEnv(production).ERASURE_LOG_HMAC_KEY).toHaveLength(32);
    expect(loadEnv(hosted('staging')).ERASURE_LOG_HMAC_KEY).toBeUndefined();
  });

  test('Twilio, as the API selects it: both credentials, and in production a Messaging Service', () => {
    const sid = { TWILIO_ACCOUNT_SID: 'AC' + '0'.repeat(32) };
    const both = { ...sid, TWILIO_AUTH_TOKEN: 't'.repeat(32) };
    // One credential selects Twilio; the other is then required.
    expect(() => loadEnv({ ...hosted('staging'), ...sid })).toThrow(/TWILIO_AUTH_TOKEN/);
    // Staging: a from-number or a Messaging Service.
    expect(() => loadEnv({ ...hosted('staging'), ...both })).toThrow(
      /TWILIO_MESSAGING_SERVICE_SID/,
    );
    expect(
      loadEnv({ ...hosted('staging'), ...both, TWILIO_FROM_NUMBER: '+15005550006' })
        .TWILIO_FROM_NUMBER,
    ).toBe('+15005550006');
    // Production: only a Messaging Service.
    expect(() => loadEnv({ ...production, ...both, TWILIO_FROM_NUMBER: '+15005550006' })).toThrow(
      /TWILIO_MESSAGING_SERVICE_SID/,
    );
    expect(
      loadEnv({ ...production, ...both, TWILIO_MESSAGING_SERVICE_SID: 'MG' + '0'.repeat(32) })
        .TWILIO_MESSAGING_SERVICE_SID,
    ).toStartWith('MG');
    // Local never uses Twilio: nothing is checked there.
    expect(loadEnv({ ...base, ...sid }).TWILIO_ACCOUNT_SID).toStartWith('AC');
  });
});

// P-1162 (TRX-936; P-1161 rows (a)): a hosted worker refuses to start without the settings whose
// absence used to leave rows queued or fail a job on every run.
describe('settings required outside local (P-1162)', () => {
  const required = Object.keys(HOSTED_WORKER_SETTINGS);

  test('local starts without any of them', () => {
    const env = loadEnv(base) as Record<string, unknown>;
    expect(required.map((name) => env[name])).toEqual(required.map(() => undefined));
  });

  test.each(['dev', 'demo', 'staging', 'production'])(
    '%s refuses to start without each one, naming it and never its value',
    (APP_ENV) => {
      expect(loadEnv(hosted(APP_ENV)).APP_ENV).toBe(APP_ENV);
      for (const name of required) {
        let message = '';
        try {
          loadEnv({ ...hosted(APP_ENV), [name]: ' ' });
        } catch (error) {
          message = (error as Error).message;
        }
        expect(message).toContain(`${name}: required outside local`);
      }
      let all = '';
      try {
        loadEnv({ ...base, APP_ENV });
      } catch (error) {
        all = (error as Error).message;
      }
      for (const name of required) expect(all).toContain(`${name}: required outside local`);
    },
  );

  test('the R2 account or the endpoint', () => {
    expect(() => loadEnv(without(hosted('staging'), 'R2_ACCOUNT_ID'))).toThrow(
      /R2_ACCOUNT_ID: required outside local \(or R2_ENDPOINT\)/,
    );
    expect(
      loadEnv({
        ...without(hosted('staging'), 'R2_ACCOUNT_ID'),
        R2_ENDPOINT: 'https://r2.example.test',
      }).R2_ENDPOINT,
    ).toBe('https://r2.example.test');
  });

  test('before production: the local field key or KMS, and the backup public key unless dumps use KMS', () => {
    const staging = hosted('staging');
    expect(() => loadEnv(without(staging, 'FIELD_ENCRYPTION_KEY'))).toThrow(
      /FIELD_ENCRYPTION_KEY: required outside local \(or the AWS KMS settings\)/,
    );
    expect(
      loadEnv({ ...without(staging, 'FIELD_ENCRYPTION_KEY'), ...HOSTED_KMS_SETTINGS })
        .AWS_KMS_KEY_ID,
    ).toBe(HOSTED_KMS_SETTINGS.AWS_KMS_KEY_ID);
    expect(() => loadEnv(without(staging, 'BACKUP_PUBLIC_KEY'))).toThrow(
      /BACKUP_PUBLIC_KEY: required outside local in keypair mode/,
    );
    // kms dumps need no public key; their AWS settings are named by the job, as before.
    const kmsDumps = { ...without(staging, 'BACKUP_PUBLIC_KEY'), BACKUP_ENCRYPTION: 'kms' };
    expect(loadEnv(kmsDumps).BACKUP_ENCRYPTION).toBe('kms');
  });

  test('production: no KMS requirement is added here (#559, P-0569); the local key stays refused', () => {
    expect(loadEnv(hosted('production')).AWS_KMS_KEY_ID).toBeUndefined();
    expect(() =>
      loadEnv({ ...hosted('production'), FIELD_ENCRYPTION_KEY: HOSTED_FIELD_KEY }),
    ).toThrow(/FIELD_ENCRYPTION_KEY: refused in production/);
  });

  test('TRIAL_IDENTITY_KEY needs at least 32 characters when set', () => {
    expect(() => loadEnv({ ...base, TRIAL_IDENTITY_KEY: 't'.repeat(31) })).toThrow(
      /TRIAL_IDENTITY_KEY needs at least 32 characters/,
    );
    expect(
      loadEnv({ ...base, TRIAL_IDENTITY_KEY: 't'.repeat(32) }).TRIAL_IDENTITY_KEY,
    ).toHaveLength(32);
  });
});
