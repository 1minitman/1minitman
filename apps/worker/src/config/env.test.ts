import { describe, expect, test } from 'bun:test';
import { loadEnv } from './env';

const base = {
  WORKER_DATABASE_URL: 'postgres://worker@localhost:5432/db',
  QUEUE_DATABASE_URL: 'postgres://queue@localhost:5432/db',
};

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

  test('optional outside production, and kept when set', () => {
    const none = loadEnv({ ...base, APP_ENV: 'staging' });
    expect([none.RESEND_API_KEY, none.EMAIL_FROM, none.FIELD_ENCRYPTION_KEY]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    const set = loadEnv({ ...base, APP_ENV: 'staging', ...mail, FIELD_ENCRYPTION_KEY: key });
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
    const production = { ...base, APP_ENV: 'production', BACKUP_ENCRYPTION: 'kms' };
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
  test('optional outside production, and kept when set', () => {
    const none = loadEnv({ ...base, APP_ENV: 'staging' });
    expect([none.ADMIN_CONSOLE_ORIGIN, none.PUBLIC_SITE_URL]).toEqual([undefined, undefined]);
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
    const staging = { ...base, APP_ENV: 'staging' };
    expect(() =>
      loadEnv({ ...staging, ADMIN_CONSOLE_ORIGIN: 'http://admin.example.test' }),
    ).toThrow(/ADMIN_CONSOLE_ORIGIN: must use https outside local/);
    expect(() => loadEnv({ ...staging, PUBLIC_SITE_URL: 'http://www.example.test' })).toThrow(
      /PUBLIC_SITE_URL: must use https outside local/,
    );
  });
});

describe('SMS and inbox signal settings (MOD-11-WRK-01b, TRX-151)', () => {
  test('Termii and Redis are optional outside production, and kept when set', () => {
    const none = loadEnv({ ...base, APP_ENV: 'staging' });
    expect([
      none.TERMII_API_KEY,
      none.TERMII_SENDER_ID,
      none.TERMII_BASE_URL,
      none.REDIS_URL,
    ]).toEqual([undefined, undefined, undefined, undefined]);
    const set = loadEnv({
      ...base,
      APP_ENV: 'staging',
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

  test('production needs Redis but not Termii', () => {
    const production = {
      ...base,
      APP_ENV: 'production',
      BACKUP_ENCRYPTION: 'kms',
      RESEND_API_KEY: 're_synthetic',
      EMAIL_FROM: '1minitman <no-reply@example.test>',
      ADMIN_CONSOLE_ORIGIN: 'https://admin.example.test',
      PUBLIC_SITE_URL: 'https://www.example.test',
    };
    expect(() => loadEnv(production)).toThrow(
      'REDIS_URL: required in production: the worker refreshes inbox badges',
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
      loadEnv({ ...base, APP_ENV: 'staging', ALERTS_CHAT_WEBHOOK_URL: hook });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('ALERTS_CHAT_WEBHOOK_URL: must use https outside local');
    expect(message).not.toContain('hook-synthetic');
  });
});

describe('WORKER_DATABASE_POOL_MAX (P-1271)', () => {
  test("unset or empty keeps today's size, 4", () => {
    expect(loadEnv(base).WORKER_DATABASE_POOL_MAX).toBe(4);
    expect(loadEnv({ ...base, WORKER_DATABASE_POOL_MAX: ' ' }).WORKER_DATABASE_POOL_MAX).toBe(4);
  });

  test('a whole number from 1 to 100', () => {
    expect(loadEnv({ ...base, WORKER_DATABASE_POOL_MAX: '8' }).WORKER_DATABASE_POOL_MAX).toBe(8);
    for (const bad of ['0', '101', '2.5', 'four']) {
      expect(() => loadEnv({ ...base, WORKER_DATABASE_POOL_MAX: bad })).toThrow(
        'WORKER_DATABASE_POOL_MAX',
      );
    }
  });
});

// P-1294 (TRX-1068): the local media store of `pnpm dev:media` is for this machine only.
describe('R2_ENDPOINT on this machine (P-1294)', () => {
  test('a local store on this machine, over http, is accepted in local', () => {
    for (const R2_ENDPOINT of [
      'http://localhost:8333',
      'http://127.0.0.1:8333',
      'http://[::1]:8333',
    ]) {
      expect(loadEnv({ ...base, R2_ENDPOINT }).R2_ENDPOINT).toBe(R2_ENDPOINT);
    }
  });

  test.each(['dev', 'demo', 'staging', 'production'])(
    '%s refuses an endpoint on this machine or over http, naming R2_ENDPOINT only',
    (APP_ENV) => {
      for (const R2_ENDPOINT of [
        'http://localhost:8333',
        'https://localhost:8333',
        'http://127.0.0.1:8333',
        'https://[::1]:8333',
        'http://acct.r2.cloudflarestorage.com',
      ]) {
        let message = '';
        try {
          loadEnv({ ...base, APP_ENV, R2_ENDPOINT });
        } catch (error) {
          message = (error as Error).message;
        }
        expect(message).toContain('R2_ENDPOINT: must be an https endpoint off this machine');
        expect(message).not.toContain(R2_ENDPOINT);
      }
    },
  );

  test('staging keeps an https endpoint off this machine, and an empty one', () => {
    const r2 = 'https://acct.eu.r2.cloudflarestorage.com';
    expect(loadEnv({ ...base, APP_ENV: 'staging', R2_ENDPOINT: r2 }).R2_ENDPOINT).toBe(r2);
    expect(loadEnv({ ...base, APP_ENV: 'staging', R2_ENDPOINT: ' ' }).R2_ENDPOINT).toBeUndefined();
  });
});

describe('AWS_REKOGNITION_COLLECTION_ID (P-1360; GAP-MOD06-19)', () => {
  const mail = { RESEND_API_KEY: 're_synthetic', EMAIL_FROM: '1minitman <no-reply@example.test>' };
  const production = {
    ...base,
    ...mail,
    APP_ENV: 'production',
    BACKUP_ENCRYPTION: 'kms',
    ADMIN_CONSOLE_ORIGIN: 'https://admin.example.test',
    PUBLIC_SITE_URL: 'https://www.example.test',
    REDIS_URL: 'rediss://default:synthetic@redis.example.test:6379',
  };
  const keys = {
    AWS_REGION: 'eu-west-1',
    AWS_ACCESS_KEY_ID: 'AKIDSYNTHETIC',
    AWS_SECRET_ACCESS_KEY: 'synthetic-secret',
  };

  test('optional, and blank reads as unset', () => {
    expect(
      loadEnv({ ...base, AWS_REKOGNITION_COLLECTION_ID: ' ' }).AWS_REKOGNITION_COLLECTION_ID,
    ).toBe(undefined);
  });

  test('production refuses a collection without the region and a complete key', () => {
    expect(() =>
      loadEnv({ ...production, AWS_REKOGNITION_COLLECTION_ID: 'faces', AWS_ACCESS_KEY_ID: 'AKID' }),
    ).toThrow(/AWS_REKOGNITION_COLLECTION_ID/);
    expect(
      loadEnv({ ...production, ...keys, AWS_REKOGNITION_COLLECTION_ID: 'faces' })
        .AWS_REKOGNITION_COLLECTION_ID,
    ).toBe('faces');
    // Outside production a partial setting is accepted here and reads as unset at run time.
    expect(
      loadEnv({ ...base, APP_ENV: 'staging', AWS_REKOGNITION_COLLECTION_ID: 'faces' })
        .AWS_REKOGNITION_COLLECTION_ID,
    ).toBe('faces');
  });
});
