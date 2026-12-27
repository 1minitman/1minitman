import { describe, expect, test } from 'bun:test';
import { startLocalS3 } from '@1minitman/storage/testing';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Database } from '@1minitman/db';
import { recordingLogger } from '../platform/test-support';
import {
  createI18nPublishCheck,
  directoryReader,
  r2Reader,
  snapshotDirectory,
  snapshotSourceFromEnv,
  snapshotSourceFromProcess,
  storageTimeoutMs,
  snapshotSourceForRun,
} from './i18n-publish';

describe('snapshotDirectory', () => {
  test('an absolute directory is used', () => {
    expect(snapshotDirectory(' /srv/i18n-snapshots ')).toEqual({ dir: '/srv/i18n-snapshots' });
  });

  test('unset or blank is not_set; a relative path (the .env.example value) is not_absolute', () => {
    expect(snapshotDirectory(undefined)).toEqual({ skipped: 'not_set' });
    expect(snapshotDirectory('  ')).toEqual({ skipped: 'not_set' });
    expect(snapshotDirectory('.data/i18n-snapshots')).toEqual({ skipped: 'not_absolute' });
  });
});

describe('snapshotSourceFromEnv (P-0348)', () => {
  const creds = {
    R2_ACCOUNT_ID: 'acct',
    R2_ACCESS_KEY_ID: 'key-id',
    R2_SECRET_ACCESS_KEY: 'secret-value',
  };

  test('the bucket set: R2, with the media token', () => {
    expect(
      snapshotSourceFromEnv({ ...creds, R2_BUCKET_I18N_SNAPSHOTS: 'staging-i18n-snapshots' }),
    ).toMatchObject({ where: 'r2' });
    // The bucket wins over a directory.
    expect(
      snapshotSourceFromEnv({
        ...creds,
        R2_BUCKET_I18N_SNAPSHOTS: 'staging-i18n-snapshots',
        I18N_SNAPSHOT_DIR: '/srv/snapshots',
      }),
    ).toMatchObject({ where: 'r2' });
  });

  test('the bucket set without a credential: the run fails, naming it, never a value', () => {
    expect(() =>
      snapshotSourceFromEnv({
        R2_BUCKET_I18N_SNAPSHOTS: 'staging-i18n-snapshots',
        R2_ACCESS_KEY_ID: 'key-id',
      }),
    ).toThrow('i18n snapshot check: set R2_ACCOUNT_ID, R2_SECRET_ACCESS_KEY (see .env.example)');
    // An endpoint stands in for the account id.
    expect(() =>
      snapshotSourceFromEnv({
        R2_BUCKET_I18N_SNAPSHOTS: 'b',
        R2_ENDPOINT: 'http://127.0.0.1:9000',
        R2_ACCESS_KEY_ID: 'key-id',
      }),
    ).toThrow(/^i18n snapshot check: set R2_SECRET_ACCESS_KEY /);
  });

  test('no bucket: an absolute directory, else skipped as before', () => {
    expect(snapshotSourceFromEnv({ ...creds, I18N_SNAPSHOT_DIR: '/srv/snapshots' })).toMatchObject({
      where: 'directory',
    });
    expect(snapshotSourceFromEnv(creds)).toEqual({ skipped: 'not_set' });
    expect(snapshotSourceFromEnv({ I18N_SNAPSHOT_DIR: '.data/i18n-snapshots' })).toEqual({
      skipped: 'not_absolute',
    });
  });

  test('the bucket set: it reads that bucket, with those credentials', async () => {
    const local = startLocalS3();
    try {
      const key = 'i18n/en/v7-0123456789abcdef.json';
      local.seed(
        'named-bucket',
        key,
        new TextEncoder().encode('{"a":"Hello"}'),
        'application/json',
      );
      local.seed(
        'other-bucket',
        key,
        new TextEncoder().encode('{"a":"Wrong"}'),
        'application/json',
      );
      const found = snapshotSourceFromEnv({
        R2_BUCKET_I18N_SNAPSHOTS: 'named-bucket',
        R2_ENDPOINT: local.endpoint,
        R2_ACCESS_KEY_ID: local.credentials.accessKeyId,
        R2_SECRET_ACCESS_KEY: local.credentials.secretAccessKey,
      });
      if ('skipped' in found) throw new Error('expected a source');
      expect(await found.read(key)).toBe('{"a":"Hello"}');
      expect(await found.read('i18n/en/v8-0123456789abcdef.json')).toBeNull();
    } finally {
      await local.stop();
    }
  });

  test('snapshotSourceForRun reads this process environment, with the given timeout', () => {
    const set: Record<string, string> = {
      WORKER_DATABASE_URL: 'postgres://u:p@localhost:5432/db',
      QUEUE_DATABASE_URL: 'postgres://u:p@localhost:5432/db',
      I18N_SNAPSHOT_DIR: '/srv/snapshots',
    };
    const saved = Object.fromEntries(Object.keys(set).map((k) => [k, process.env[k]]));
    const bucket = process.env.R2_BUCKET_I18N_SNAPSHOTS;
    try {
      Object.assign(process.env, set);
      delete process.env.R2_BUCKET_I18N_SNAPSHOTS;
      expect(snapshotSourceForRun(1200)).toMatchObject({ where: 'directory' });
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      if (bucket !== undefined) process.env.R2_BUCKET_I18N_SNAPSHOTS = bucket;
    }
  });

  test('snapshotSourceFromProcess reads the environment when called', () => {
    const base = {
      APP_ENV: 'local',
      WORKER_DATABASE_URL: 'postgres://u:p@localhost:5432/db',
      QUEUE_DATABASE_URL: 'postgres://u:p@localhost:5432/db',
    };
    expect(
      snapshotSourceFromProcess({ ...base, I18N_SNAPSHOT_DIR: '/srv/snapshots' }),
    ).toMatchObject({ where: 'directory' });
    expect(
      snapshotSourceFromProcess({ ...base, ...creds, R2_BUCKET_I18N_SNAPSHOTS: 'b' }),
    ).toMatchObject({ where: 'r2' });
    expect(snapshotSourceFromProcess(base)).toEqual({ skipped: 'not_set' });
  });
});

describe('i18n.publish without a bucket or a usable directory', () => {
  // No query may run: the database is a stub that fails on any use.
  const database = new Proxy({} as Database, {
    get: () => {
      throw new Error('the database must not be used');
    },
  });

  for (const [value, reason] of [
    [undefined, 'not_set'],
    ['.data/i18n-snapshots', 'not_absolute'],
  ] as const) {
    test(`${String(value)}: one warning naming the setting, and the run ends ok`, async () => {
      const logger = recordingLogger();
      const job = createI18nPublishCheck({
        source: () => snapshotSourceFromEnv({ I18N_SNAPSHOT_DIR: value }),
      });
      expect(job.name).toBe('i18n.publish');
      await job.handle({}, { database, logger });
      expect(logger.lines).toEqual([
        {
          level: 'warn',
          message: 'i18n snapshot check skipped',
          fields: { missing: ['R2_BUCKET_I18N_SNAPSHOTS', 'I18N_SNAPSHOT_DIR'], reason },
        },
      ]);
    });
  }
});

describe('the readers (review of #345)', () => {
  test('the directory reader never reads a key outside the snapshot layout, even when the file exists', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'i18n-reader-'));
    try {
      await writeFile(join(dir, 'secrets.json'), '{"not":"a snapshot"}', 'utf8');
      expect(await directoryReader(dir)('secrets.json')).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('an R2 read that does not answer in time is aborted, and the run fails', async () => {
    const hanging = ((_url: unknown, init?: RequestInit) =>
      new Promise((_, reject) =>
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)),
      )) as unknown as typeof fetch;
    const read = r2Reader(
      {
        endpoint: 'http://127.0.0.1:9',
        credentials: { accessKeyId: 'id', secretAccessKey: 'secret', region: 'auto' },
        bucket: 'b',
        fetch: hanging,
      },
      20,
    );
    const error = await read('i18n/en/v1-0123456789abcdef.json').catch((caught: unknown) => caught);
    expect((error as Error).name).toBe('TimeoutError');
  });
});

describe('vendors.r2.timeout_ms (P-0995)', () => {
  /** A query that answers the key's row, or no row. */
  const answering = (value: unknown) =>
    (() => Promise.resolve(value === undefined ? [] : [{ value }])) as never;

  test("a whole number within its bounds is the run's timeout", async () => {
    expect(await storageTimeoutMs(answering(1200))).toBe(1200);
    expect(await storageTimeoutMs(answering(30000))).toBe(30000);
  });

  test('missing, unset, out of bounds or not a whole number: the 5000 ms default', async () => {
    for (const value of [undefined, null, 999, 30001, 1500.5, '2000']) {
      expect(await storageTimeoutMs(answering(value))).toBe(5000);
    }
  });
});
