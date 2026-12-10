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
  // A production worker also needs the link bases of its e-mails (MOD-11-WRK-01a, GAP-MOD11-14).
  const links = {
    ADMIN_CONSOLE_ORIGIN: 'https://admin.example.test',
    PUBLIC_SITE_URL: 'https://www.example.test',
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
