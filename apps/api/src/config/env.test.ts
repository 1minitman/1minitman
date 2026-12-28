import { describe, expect, test } from 'bun:test';
import { PWNED_RANGE_URL } from '../platform/passwords/breach';
import { loadEnv } from './env';

/** The bucket names every hosted environment sets (P-0532: required outside local). */
const buckets = {
  R2_BUCKET_QUARANTINE: 'staging-media-quarantine',
  R2_BUCKET_ORIGINALS: 'staging-media-originals',
  R2_BUCKET_VARIANTS: 'staging-media-variants',
  R2_BUCKET_EXPORTS: 'staging-exports',
  R2_BUCKET_BACKUPS: 'staging-backups',
};

const base = {
  ...buckets,
  APP_ENV: 'local',
  DATABASE_URL: 'postgres://member@localhost:5432/minitman',
  ADMIN_DATABASE_URL: 'postgres://admin@localhost:5432/minitman',
  REDIS_URL: 'redis://localhost:6379',
  // Only presence is checked here; main.ts reads the PEM (token-access.test.ts).
  JWT_PRIVATE_KEY: 'placeholder-private',
  JWT_PUBLIC_KEY: 'placeholder-public',
};

/**
 * P-1162 (TRX-936): what every hosted API needs besides the above. Synthetic values only; the local
 * master key before production. Production's KMS requirement is #559's (P-0569), not checked here.
 */
const hostedSettings = {
  ORIGIN_SHARED_SECRET: 'a'.repeat(64),
  ADMIN_EDGE_SECRET: 'e'.repeat(64),
  ADMIN_CONSOLE_ORIGIN: 'https://admin.example.test',
  PUBLIC_SITE_URL: 'https://www.example.test',
  PUBLIC_API_URL: 'https://api.example.test',
  R2_ACCOUNT_ID: 'test-account',
  R2_ACCESS_KEY_ID: 'test-r2-access-key-id',
  R2_SECRET_ACCESS_KEY: 'test-r2-secret-access-key',
  R2_BUCKET_INVOICES: 'staging-invoice-documents',
  R2_BUCKET_I18N_SNAPSHOTS: 'staging-i18n-snapshots',
  RESEND_API_KEY: 're_synthetic',
  EMAIL_FROM: '1minitman <no-reply@example.test>',
  RESEND_WEBHOOK_SECRET: 'whsec_c3ludGhldGlj',
  CMS_BUILD_TOKEN: 'b'.repeat(64),
  CMS_PREVIEW_SECRET: 'p'.repeat(64),
  REDIRECT_EVENTS_SECRET: 'r'.repeat(64),
  PUBLIC_FORM_TOKEN_KEY: Buffer.alloc(32, 5).toString('base64'),
  TRIAL_IDENTITY_KEY: 't'.repeat(64),
};
const kmsSettings = {
  AWS_KMS_KEY_ID: 'test-kms-key-id',
  AWS_ACCESS_KEY_ID: 'test-aws-access-key-id',
  AWS_SECRET_ACCESS_KEY: 'test-aws-secret-access-key',
};
const fieldKey = Buffer.alloc(32, 7).toString('base64');
const hostedFor = (APP_ENV: string) => ({
  ...hostedSettings,
  ...(APP_ENV === 'production' ? {} : { FIELD_ENCRYPTION_KEY: fieldKey }),
  APP_ENV,
});

describe('loadEnv', () => {
  test('reads the member and admin database URLs separately', () => {
    const env = loadEnv(base);
    expect(env.DATABASE_URL).toBe(base.DATABASE_URL);
    expect(env.ADMIN_DATABASE_URL).toBe(base.ADMIN_DATABASE_URL);
  });

  test('refuses to start without the admin database URL', () => {
    const { ADMIN_DATABASE_URL: _omitted, ...rest } = base;
    expect(() => loadEnv(rest)).toThrow(/ADMIN_DATABASE_URL/);
  });

  test('refuses an admin database URL that is not a URL', () => {
    expect(() => loadEnv({ ...base, ADMIN_DATABASE_URL: 'not a url' })).toThrow(
      /ADMIN_DATABASE_URL/,
    );
  });
});

test('refuses to start without APP_ENV, so a hosted deploy never falls back to local', () => {
  const { APP_ENV: _omitted, ...rest } = base;
  expect(() => loadEnv(rest)).toThrow(/APP_ENV/);
});

describe('ORIGIN_SHARED_SECRET (MOD-00 rule 9)', () => {
  const secret = 'a'.repeat(64);

  test('is optional in local', () => {
    expect(loadEnv(base).ORIGIN_SHARED_SECRET).toBe('');
  });

  test.each(['dev', 'demo', 'staging', 'production'])(
    '%s refuses to start without it or with a short one',
    (APP_ENV) => {
      const hosted = { ...base, ...hostedFor(APP_ENV) };
      expect(() => loadEnv({ ...hosted, ORIGIN_SHARED_SECRET: '' })).toThrow(
        /ORIGIN_SHARED_SECRET/,
      );
      expect(() => loadEnv({ ...hosted, ORIGIN_SHARED_SECRET: 'a'.repeat(31) })).toThrow(
        /ORIGIN_SHARED_SECRET/,
      );
      expect(loadEnv({ ...hosted, ORIGIN_SHARED_SECRET: secret }).ORIGIN_SHARED_SECRET).toBe(
        secret,
      );
    },
  );
});

describe('R2 settings (storage port)', () => {
  const unnamed = Object.fromEntries(
    Object.entries(base).filter(([key]) => !(key in buckets)),
  ) as Record<string, string>;

  test('are optional on a local machine, with the bucket names of .env.example', () => {
    const env = loadEnv(unnamed);
    expect(env.R2_ACCESS_KEY_ID).toBe('');
    expect(env.R2_ENDPOINT).toBe('');
    expect([
      env.R2_BUCKET_QUARANTINE,
      env.R2_BUCKET_ORIGINALS,
      env.R2_BUCKET_VARIANTS,
      env.R2_BUCKET_EXPORTS,
      env.R2_BUCKET_BACKUPS,
    ]).toEqual(['media-quarantine', 'media-originals', 'media-variants', 'exports', 'backups']);
    expect(loadEnv({ ...unnamed, R2_BUCKET_EXPORTS: 'mine' }).R2_BUCKET_EXPORTS).toBe('mine');
  });

  test.each(['dev', 'demo', 'staging', 'production'])(
    '%s refuses to start without every bucket name, naming each (P-0532)',
    (APP_ENV) => {
      const hosted = { ...unnamed, ...hostedFor(APP_ENV) };
      let message = '';
      try {
        loadEnv({ ...hosted, R2_BUCKET_VARIANTS: 'v' });
      } catch (error) {
        message = (error as Error).message;
      }
      for (const key of Object.keys(buckets).filter((k) => k !== 'R2_BUCKET_VARIANTS')) {
        expect(message).toContain(`${key}: required outside local`);
      }
      expect(message).not.toContain('R2_BUCKET_VARIANTS');
      expect(() => loadEnv({ ...hosted, ...buckets, R2_BUCKET_BACKUPS: ' ' })).toThrow(
        /R2_BUCKET_BACKUPS: required outside local/,
      );
      expect(loadEnv({ ...hosted, ...buckets }).R2_BUCKET_ORIGINALS).toBe(
        'staging-media-originals',
      );
      // P-1162: the invoice documents bucket is required outside local too.
      expect(() => loadEnv({ ...hosted, ...buckets, R2_BUCKET_INVOICES: '' })).toThrow(
        /R2_BUCKET_INVOICES: required outside local/,
      );
    },
  );

  test('refuse an endpoint that is not a URL', () => {
    expect(() => loadEnv({ ...base, R2_ENDPOINT: 'not a url' })).toThrow(/R2_ENDPOINT/);
  });
});

describe('Sentry settings (MOD-00-API-09)', () => {
  test('are off by default, with a trace sample rate of 0.1', () => {
    const env = loadEnv(base);
    expect(env.SENTRY_DSN_API).toBeUndefined();
    expect(env.SENTRY_TRACES_SAMPLE_RATE).toBe(0.1);
    expect(
      loadEnv({ ...base, SENTRY_DSN_API: ' ', SENTRY_TRACES_SAMPLE_RATE: '' }).SENTRY_DSN_API,
    ).toBeUndefined();
    expect(loadEnv({ ...base, SENTRY_TRACES_SAMPLE_RATE: '' }).SENTRY_TRACES_SAMPLE_RATE).toBe(0.1);
  });

  test('take a rate between 0 and 1 and refuse anything else', () => {
    expect(loadEnv({ ...base, SENTRY_TRACES_SAMPLE_RATE: '1' }).SENTRY_TRACES_SAMPLE_RATE).toBe(1);
    for (const value of ['1.5', '-0.1', 'often']) {
      expect(() => loadEnv({ ...base, SENTRY_TRACES_SAMPLE_RATE: value })).toThrow(
        /SENTRY_TRACES_SAMPLE_RATE/,
      );
    }
    expect(() => loadEnv({ ...base, SENTRY_DSN_API: 'not a url' })).toThrow(/SENTRY_DSN_API/);
  });
});

describe('ADMIN_EDGE_SECRET (MOD-01-API-01)', () => {
  test('empty is allowed (the surface stays closed outside local); a short value is refused', () => {
    expect(loadEnv(base).ADMIN_EDGE_SECRET).toBe('');
    expect(() => loadEnv({ ...base, ADMIN_EDGE_SECRET: 'short' })).toThrow(/ADMIN_EDGE_SECRET/);
    expect(loadEnv({ ...base, ADMIN_EDGE_SECRET: 'e'.repeat(64) }).ADMIN_EDGE_SECRET).toHaveLength(
      64,
    );
  });
});

describe('ADMIN_CONSOLE_ORIGIN (passkey relying party, MOD-01-API-04c)', () => {
  const staging = { ...base, ...hostedFor('staging') };

  test('http is allowed in local only; https outside it', () => {
    expect(
      loadEnv({ ...base, ADMIN_CONSOLE_ORIGIN: 'http://localhost:5173' }).ADMIN_CONSOLE_ORIGIN,
    ).toBe('http://localhost:5173');
    expect(() => loadEnv({ ...staging, ADMIN_CONSOLE_ORIGIN: 'http://admin.example.com' })).toThrow(
      /ADMIN_CONSOLE_ORIGIN/,
    );
    expect(
      loadEnv({ ...staging, ADMIN_CONSOLE_ORIGIN: 'https://admin.example.com' })
        .ADMIN_CONSOLE_ORIGIN,
    ).toBe('https://admin.example.com');
  });

  test('refuses a path', () => {
    expect(() => loadEnv({ ...base, ADMIN_CONSOLE_ORIGIN: 'https://admin.example.com/x' })).toThrow(
      /ADMIN_CONSOLE_ORIGIN/,
    );
  });
});

describe('PUBLIC_SITE_URL (template preview links, MOD-11-API-04b, GAP-MOD11-20)', () => {
  const staging = { ...base, ...hostedFor('staging') };

  test('optional in local only: empty by default there, required elsewhere (P-1162)', () => {
    expect(loadEnv(base).PUBLIC_SITE_URL).toBe('');
    expect(() => loadEnv({ ...staging, PUBLIC_SITE_URL: '' })).toThrow(
      /PUBLIC_SITE_URL: required outside local/,
    );
  });

  test('http is allowed in local only; https outside it; a non-URL is refused', () => {
    expect(loadEnv({ ...base, PUBLIC_SITE_URL: 'http://localhost:4321' }).PUBLIC_SITE_URL).toBe(
      'http://localhost:4321',
    );
    expect(() => loadEnv({ ...staging, PUBLIC_SITE_URL: 'http://example.com' })).toThrow(
      /PUBLIC_SITE_URL/,
    );
    expect(loadEnv({ ...staging, PUBLIC_SITE_URL: 'https://example.com' }).PUBLIC_SITE_URL).toBe(
      'https://example.com',
    );
    expect(() => loadEnv({ ...base, PUBLIC_SITE_URL: 'not a url' })).toThrow(/PUBLIC_SITE_URL/);
  });
});

describe('PWNED_RANGE_URL (breached-password range API, P-0103)', () => {
  const hosted = (APP_ENV: string) => ({ ...base, ...hostedFor(APP_ENV) });
  const local = 'http://127.0.0.1:4599/range/';

  test('defaults to Pwned Passwords everywhere', () => {
    expect(loadEnv(base).PWNED_RANGE_URL).toBe(PWNED_RANGE_URL);
    expect(loadEnv(hosted('staging')).PWNED_RANGE_URL).toBe(PWNED_RANGE_URL);
  });

  test('local may point it at a test server', () => {
    expect(loadEnv({ ...base, PWNED_RANGE_URL: local }).PWNED_RANGE_URL).toBe(local);
  });

  test('every other environment refuses any other value', () => {
    for (const env of ['dev', 'demo', 'staging', 'production'])
      expect(() => loadEnv({ ...hosted(env), PWNED_RANGE_URL: local })).toThrow(/PWNED_RANGE_URL/);
  });

  test('a value that is not a URL ending in / is refused', () => {
    for (const bad of ['not a url', 'http://127.0.0.1:4599/range'])
      expect(() => loadEnv({ ...base, PWNED_RANGE_URL: bad })).toThrow(/PWNED_RANGE_URL/);
  });
});

describe('JWT_PRIVATE_KEY and JWT_PUBLIC_KEY (MOD-03-API-02)', () => {
  const { JWT_PRIVATE_KEY: _p, JWT_PUBLIC_KEY: _q, ...withoutKeys } = base;

  test('optional in local', () => {
    expect(loadEnv(withoutKeys).JWT_PRIVATE_KEY).toBe('');
  });

  test.each(['dev', 'demo', 'staging', 'production'])(
    '%s refuses to start without both',
    (APP_ENV) => {
      const hosted = { ...withoutKeys, ...hostedFor(APP_ENV) };
      expect(() => loadEnv(hosted)).toThrow(/JWT_PRIVATE_KEY/);
      expect(() => loadEnv({ ...hosted, JWT_PRIVATE_KEY: 'k' })).toThrow(/JWT_PUBLIC_KEY/);
      expect(loadEnv({ ...hosted, JWT_PRIVATE_KEY: 'k', JWT_PUBLIC_KEY: 'k' }).JWT_PUBLIC_KEY).toBe(
        'k',
      );
    },
  );
});

describe('SIM_SWAP_SIGNAL (rule 15; GAP-MOD03-77)', () => {
  const hosted = (APP_ENV: string) => ({ ...base, ...hostedFor(APP_ENV) });

  test('is off by default, everywhere', () => {
    expect(loadEnv(base).SIM_SWAP_SIGNAL).toBe('off');
    expect(loadEnv(hosted('production')).SIM_SWAP_SIGNAL).toBe('off');
  });

  test('production refuses to start with the console stand-in: no flag turns phone sign-in on', () => {
    expect(() => loadEnv({ ...hosted('production'), SIM_SWAP_SIGNAL: 'console' })).toThrow(
      /SIM_SWAP_SIGNAL: refused in production/,
    );
  });

  test.each(['local', 'dev', 'demo', 'staging'])('%s may use the console stand-in', (APP_ENV) => {
    expect(loadEnv({ ...hosted(APP_ENV), SIM_SWAP_SIGNAL: 'console' }).SIM_SWAP_SIGNAL).toBe(
      'console',
    );
  });

  test('an unknown mode is refused', () => {
    expect(() => loadEnv({ ...base, SIM_SWAP_SIGNAL: 'vendor' })).toThrow(/SIM_SWAP_SIGNAL/);
  });
});

describe('TRUST_EDGE_CITY_HEADER (TRX-182)', () => {
  test('is false unless set, so no city is taken from the edge by default', () => {
    expect(loadEnv(base).TRUST_EDGE_CITY_HEADER).toBe(false);
    expect(loadEnv({ ...base, TRUST_EDGE_CITY_HEADER: 'false' }).TRUST_EDGE_CITY_HEADER).toBe(
      false,
    );
  });

  test('is true only for exactly "true"; anything else refuses to start', () => {
    expect(loadEnv({ ...base, TRUST_EDGE_CITY_HEADER: 'true' }).TRUST_EDGE_CITY_HEADER).toBe(true);
    for (const value of ['1', 'yes', 'TRUE', ' true']) {
      expect(() => loadEnv({ ...base, TRUST_EDGE_CITY_HEADER: value })).toThrow(
        /TRUST_EDGE_CITY_HEADER/,
      );
    }
  });
});

describe('PUBLIC_FORM_TOKEN_KEY (P-0554, TRX-339)', () => {
  test('empty or 32 bytes in base64 are taken; any other length is refused', () => {
    expect(loadEnv(base).PUBLIC_FORM_TOKEN_KEY).toBe('');
    const key = Buffer.alloc(32, 5).toString('base64');
    expect(loadEnv({ ...base, PUBLIC_FORM_TOKEN_KEY: key }).PUBLIC_FORM_TOKEN_KEY).toBe(key);
    for (const bytes of [16, 31, 33]) {
      expect(() =>
        loadEnv({ ...base, PUBLIC_FORM_TOKEN_KEY: Buffer.alloc(bytes, 5).toString('base64') }),
      ).toThrow(/PUBLIC_FORM_TOKEN_KEY/);
    }
  });
});

// P-1162 (TRX-936; P-1161 rows (a)): a hosted API refuses to start without the settings whose
// absence used to switch a feature off with one log line or none.
describe('settings required outside local (P-1162)', () => {
  const required = Object.keys(hostedSettings).filter((key) => key !== 'ORIGIN_SHARED_SECRET');

  test('local starts without any of them', () => {
    const env = loadEnv(base);
    expect(required.map((key) => env[key as keyof typeof env])).toEqual(required.map(() => ''));
  });

  test.each(['dev', 'demo', 'staging', 'production'])(
    '%s refuses to start without each one, naming it and never its value',
    (APP_ENV) => {
      const hosted = { ...base, ...hostedFor(APP_ENV) };
      expect(loadEnv(hosted).APP_ENV).toBe(APP_ENV);
      for (const key of required) {
        let message = '';
        try {
          loadEnv({ ...hosted, [key]: ' ' });
        } catch (error) {
          message = (error as Error).message;
        }
        expect(message).toContain(`${key}: required outside local`);
      }
      let all = '';
      try {
        loadEnv({ ...base, APP_ENV, ORIGIN_SHARED_SECRET: 'a'.repeat(64) });
      } catch (error) {
        all = (error as Error).message;
      }
      for (const key of required) expect(all).toContain(`${key}: required outside local`);
    },
  );

  test('the R2 account or the endpoint is required outside local', () => {
    const hosted = { ...base, ...hostedFor('staging') };
    expect(() => loadEnv({ ...hosted, R2_ACCOUNT_ID: '' })).toThrow(
      /R2_ACCOUNT_ID: required outside local \(or R2_ENDPOINT\)/,
    );
    expect(
      loadEnv({ ...hosted, R2_ACCOUNT_ID: '', R2_ENDPOINT: 'https://r2.example.test' }).R2_ENDPOINT,
    ).toBe('https://r2.example.test');
  });

  test('a field key source before production: the local key or KMS; production as before (#559)', () => {
    const staging = { ...base, ...hostedFor('staging') };
    expect(() => loadEnv({ ...staging, FIELD_ENCRYPTION_KEY: '' })).toThrow(
      /FIELD_ENCRYPTION_KEY: required outside local \(or the AWS KMS settings\)/,
    );
    expect(loadEnv({ ...staging, FIELD_ENCRYPTION_KEY: '', ...kmsSettings }).AWS_KMS_KEY_ID).toBe(
      kmsSettings.AWS_KMS_KEY_ID,
    );
    // Production: no field key requirement added here (KMS stays with #559); the local key is
    // still refused.
    const production = { ...base, ...hostedFor('production') };
    expect(loadEnv(production).AWS_KMS_KEY_ID).toBe('');
    expect(() => loadEnv({ ...production, FIELD_ENCRYPTION_KEY: fieldKey })).toThrow(
      /FIELD_ENCRYPTION_KEY: refused in production/,
    );
  });

  test('TRIAL_IDENTITY_KEY needs at least 32 characters when set, in every environment', () => {
    expect(() => loadEnv({ ...base, TRIAL_IDENTITY_KEY: 't'.repeat(31) })).toThrow(
      /TRIAL_IDENTITY_KEY needs at least 32 characters/,
    );
    expect(
      loadEnv({ ...base, TRIAL_IDENTITY_KEY: 't'.repeat(32) }).TRIAL_IDENTITY_KEY,
    ).toHaveLength(32);
  });
});
