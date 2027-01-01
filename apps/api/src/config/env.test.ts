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
      expect(() => loadEnv({ ...base, APP_ENV })).toThrow(/ORIGIN_SHARED_SECRET/);
      expect(() => loadEnv({ ...base, APP_ENV, ORIGIN_SHARED_SECRET: 'a'.repeat(31) })).toThrow(
        /ORIGIN_SHARED_SECRET/,
      );
      expect(loadEnv({ ...base, APP_ENV, ORIGIN_SHARED_SECRET: secret }).ORIGIN_SHARED_SECRET).toBe(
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
      const hosted = { ...unnamed, APP_ENV, ORIGIN_SHARED_SECRET: 'a'.repeat(64) };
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
      // The invoice documents bucket keeps its own rule: optional, empty means not configured.
      expect(loadEnv({ ...hosted, ...buckets }).R2_BUCKET_INVOICES).toBe('');
    },
  );

  test('refuse an endpoint that is not a URL', () => {
    expect(() => loadEnv({ ...base, R2_ENDPOINT: 'not a url' })).toThrow(/R2_ENDPOINT/);
  });

  // P-1294 (TRX-1068): the local media store of `pnpm dev:media` is for this machine only.
  test('accept a local store on this machine, over http, in local', () => {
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
      const hosted = { ...base, APP_ENV, ORIGIN_SHARED_SECRET: 'a'.repeat(64) };
      for (const R2_ENDPOINT of [
        'http://localhost:8333',
        'https://localhost:8333',
        'http://127.0.0.1:8333',
        'https://[::1]:8333',
        'http://acct.r2.cloudflarestorage.com',
      ]) {
        let message = '';
        try {
          loadEnv({ ...hosted, R2_ENDPOINT });
        } catch (error) {
          message = (error as Error).message;
        }
        expect(message).toContain('R2_ENDPOINT: must be an https endpoint off this machine');
        expect(message).not.toContain(R2_ENDPOINT);
      }
      const r2 = 'https://acct.eu.r2.cloudflarestorage.com';
      expect(loadEnv({ ...hosted, R2_ENDPOINT: r2 }).R2_ENDPOINT).toBe(r2);
      expect(loadEnv(hosted).R2_ENDPOINT).toBe('');
    },
  );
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

describe('CMS_PREVIEW_ORIGIN (the preview project, P-1442, TRX-1217)', () => {
  const staging = { ...base, APP_ENV: 'staging', ORIGIN_SHARED_SECRET: 'a'.repeat(64) };

  test('empty by default; an origin with no path; https outside local', () => {
    expect(loadEnv(base).CMS_PREVIEW_ORIGIN).toBe('');
    expect(
      loadEnv({ ...base, CMS_PREVIEW_ORIGIN: 'http://localhost:4322' }).CMS_PREVIEW_ORIGIN,
    ).toBe('http://localhost:4322');
    expect(() => loadEnv({ ...base, CMS_PREVIEW_ORIGIN: 'https://preview.example.com/x' })).toThrow(
      /CMS_PREVIEW_ORIGIN/,
    );
    expect(() => loadEnv({ ...staging, CMS_PREVIEW_ORIGIN: 'http://preview.example.com' })).toThrow(
      /CMS_PREVIEW_ORIGIN/,
    );
    expect(
      loadEnv({ ...staging, CMS_PREVIEW_ORIGIN: 'https://preview.example.com' }).CMS_PREVIEW_ORIGIN,
    ).toBe('https://preview.example.com');
  });
});

describe('ADMIN_CONSOLE_ORIGIN (passkey relying party, MOD-01-API-04c)', () => {
  const staging = { ...base, APP_ENV: 'staging', ORIGIN_SHARED_SECRET: 'a'.repeat(64) };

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
  const staging = { ...base, APP_ENV: 'staging', ORIGIN_SHARED_SECRET: 'a'.repeat(64) };

  test('optional everywhere: empty by default', () => {
    expect(loadEnv(base).PUBLIC_SITE_URL).toBe('');
    expect(loadEnv(staging).PUBLIC_SITE_URL).toBe('');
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
  const hosted = (APP_ENV: string) => ({ ...base, APP_ENV, ORIGIN_SHARED_SECRET: 'a'.repeat(64) });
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
      const hosted = { ...withoutKeys, APP_ENV, ORIGIN_SHARED_SECRET: 'a'.repeat(64) };
      expect(() => loadEnv(hosted)).toThrow(/JWT_PRIVATE_KEY/);
      expect(() => loadEnv({ ...hosted, JWT_PRIVATE_KEY: 'k' })).toThrow(/JWT_PUBLIC_KEY/);
      expect(loadEnv({ ...hosted, JWT_PRIVATE_KEY: 'k', JWT_PUBLIC_KEY: 'k' }).JWT_PUBLIC_KEY).toBe(
        'k',
      );
    },
  );
});

describe('SIM_SWAP_SIGNAL (rule 15; GAP-MOD03-77)', () => {
  const hosted = { ...base, ORIGIN_SHARED_SECRET: 'a'.repeat(64) };

  test('is off by default, everywhere', () => {
    expect(loadEnv(base).SIM_SWAP_SIGNAL).toBe('off');
    expect(loadEnv({ ...hosted, APP_ENV: 'production' }).SIM_SWAP_SIGNAL).toBe('off');
  });

  test('production refuses to start with the console stand-in: no flag turns phone sign-in on', () => {
    expect(() => loadEnv({ ...hosted, APP_ENV: 'production', SIM_SWAP_SIGNAL: 'console' })).toThrow(
      /SIM_SWAP_SIGNAL: refused in production/,
    );
  });

  test.each(['local', 'dev', 'demo', 'staging'])('%s may use the console stand-in', (APP_ENV) => {
    expect(loadEnv({ ...hosted, APP_ENV, SIM_SWAP_SIGNAL: 'console' }).SIM_SWAP_SIGNAL).toBe(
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

describe('PASSWORD_HASH_CONCURRENCY (P-1151)', () => {
  test('unset or empty is undefined: main.ts then takes the CPUs, at most 4', () => {
    expect(loadEnv(base).PASSWORD_HASH_CONCURRENCY).toBeUndefined();
    expect(
      loadEnv({ ...base, PASSWORD_HASH_CONCURRENCY: '' }).PASSWORD_HASH_CONCURRENCY,
    ).toBeUndefined();
    expect(
      loadEnv({ ...base, PASSWORD_HASH_CONCURRENCY: '  ' }).PASSWORD_HASH_CONCURRENCY,
    ).toBeUndefined();
  });

  test('a whole number from 1 to 32', () => {
    expect(loadEnv({ ...base, PASSWORD_HASH_CONCURRENCY: '1' }).PASSWORD_HASH_CONCURRENCY).toBe(1);
    expect(loadEnv({ ...base, PASSWORD_HASH_CONCURRENCY: ' 6 ' }).PASSWORD_HASH_CONCURRENCY).toBe(
      6,
    );
    expect(loadEnv({ ...base, PASSWORD_HASH_CONCURRENCY: '32' }).PASSWORD_HASH_CONCURRENCY).toBe(
      32,
    );
    for (const bad of ['0', '33', '2.5', 'four', '-1']) {
      expect(() => loadEnv({ ...base, PASSWORD_HASH_CONCURRENCY: bad })).toThrow(
        'PASSWORD_HASH_CONCURRENCY',
      );
    }
  });
});

describe('database pool sizes (P-1271)', () => {
  test("unset or empty keeps today's sizes: member 10, admin 5", () => {
    const env = loadEnv(base);
    expect([env.DATABASE_POOL_MAX, env.ADMIN_DATABASE_POOL_MAX]).toEqual([10, 5]);
    const empty = loadEnv({ ...base, DATABASE_POOL_MAX: ' ', ADMIN_DATABASE_POOL_MAX: '' });
    expect([empty.DATABASE_POOL_MAX, empty.ADMIN_DATABASE_POOL_MAX]).toEqual([10, 5]);
  });

  test('a whole number from 1 to 100 for each', () => {
    const env = loadEnv({ ...base, DATABASE_POOL_MAX: ' 20 ', ADMIN_DATABASE_POOL_MAX: '1' });
    expect([env.DATABASE_POOL_MAX, env.ADMIN_DATABASE_POOL_MAX]).toEqual([20, 1]);
    expect(loadEnv({ ...base, DATABASE_POOL_MAX: '100' }).DATABASE_POOL_MAX).toBe(100);
    for (const name of ['DATABASE_POOL_MAX', 'ADMIN_DATABASE_POOL_MAX']) {
      for (const bad of ['0', '101', '2.5', 'ten', '-1']) {
        expect(() => loadEnv({ ...base, [name]: bad })).toThrow(name);
      }
    }
  });
});

describe('AWS_REKOGNITION_COLLECTION_ID (P-1345; GAP-MOD06-19)', () => {
  const hosted = { ...base, ORIGIN_SHARED_SECRET: 'a'.repeat(64), APP_ENV: 'production' };
  const keys = { AWS_ACCESS_KEY_ID: 'AKIDEXAMPLE', AWS_SECRET_ACCESS_KEY: 'secret' };

  test('is empty by default, so the face check keeps its stand-in', () => {
    expect(loadEnv(base).AWS_REKOGNITION_COLLECTION_ID).toBe('');
  });

  test('production refuses a collection without a complete access key', () => {
    expect(() =>
      loadEnv({ ...hosted, AWS_REKOGNITION_COLLECTION_ID: 'faces', AWS_ACCESS_KEY_ID: 'AKID' }),
    ).toThrow(/AWS_REKOGNITION_COLLECTION_ID: refused in production/);
    expect(
      loadEnv({ ...hosted, ...keys, AWS_REKOGNITION_COLLECTION_ID: 'faces' })
        .AWS_REKOGNITION_COLLECTION_ID,
    ).toBe('faces');
  });
});
