import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { startLocalS3 } from '@1minitman/storage/testing';
import type { ObjectTarget } from '@1minitman/storage';
import { ProblemError } from '../../platform/errors';
import { OutboundTimeoutError } from '../../platform/outbound';
import {
  createR2SnapshotStore,
  snapshotStoreFromEnv,
  SNAPSHOT_CONTENT_TYPE,
  type SnapshotStoreEnv,
} from './infrastructure/r2-snapshot-store';

// The R2 snapshot store (MOD-02-API-followup-r2-snapshot-store, P-0346; GAP-MOD02-17) against the
// local S3 stand-in, which checks every signature and body hash (1MM-STD-01 section 3.1). No
// real bucket is reached.

const local = startLocalS3();
afterAll(() => local.stop());
beforeEach(() => local.objects.clear());

const BUCKET = 'test-i18n-snapshots';
const KEY = 'i18n/en/v3-0123456789abcdef.json';
const BODY = '{"locale":"en","version":3,"strings":{"home.title":"Ẹ káàbọ̀, welcome"}}';

const target = (overrides: Partial<ObjectTarget> = {}): ObjectTarget => ({
  endpoint: local.endpoint,
  credentials: { ...local.credentials, region: 'auto' },
  bucket: BUCKET,
  ...overrides,
});

/** The ProblemError a call rejected with, or a failure when it did not reject with one. */
const problemOf = async (call: Promise<unknown>) => {
  const error = await call.then(
    () => null,
    (caught: unknown) => caught,
  );
  if (!(error instanceof ProblemError)) throw new Error(`expected a ProblemError, got ${error}`);
  return error;
};

describe('the R2 snapshot store', () => {
  test('is durable, and reads back exactly what it wrote, as JSON in the bucket', async () => {
    const store = createR2SnapshotStore(target());
    expect(store.durable).toBe(true);
    await store.put(KEY, BODY);
    expect(await store.get(KEY)).toBe(BODY);
    const stored = local.objects.get(`${BUCKET}/${KEY}`);
    expect(stored?.contentType).toBe(SNAPSHOT_CONTENT_TYPE);
    expect(new TextDecoder().decode(stored?.body)).toBe(BODY);
  });

  test('a snapshot that is not there is null', async () => {
    expect(await createR2SnapshotStore(target()).get(KEY)).toBeNull();
  });

  test('a refused call is provider_error with the operation and status, never the secret', async () => {
    const store = createR2SnapshotStore(
      target({
        credentials: { ...local.credentials, secretAccessKey: 'wrong-secret', region: 'auto' },
      }),
    );
    for (const [call, operation] of [
      [store.put(KEY, BODY), 'put'],
      [store.get(KEY), 'get'],
    ] as const) {
      const problem = await problemOf(call);
      expect(problem.code).toBe('provider_error');
      expect(problem.details?.detail).toBe(`r2 snapshot ${operation} answered 403`);
      expect(JSON.stringify(problem.details)).not.toContain('wrong-secret');
    }
    expect(local.objects.size).toBe(0);
  });

  test('a server error is provider_error; a network failure is provider_error without the URL', async () => {
    const answering = (status: number) =>
      (() => Promise.resolve(new Response('<Error/>', { status }))) as unknown as typeof fetch;
    const broken = createR2SnapshotStore(target({ fetch: answering(500) }));
    expect((await problemOf(broken.get(KEY))).details?.detail).toBe('r2 snapshot get answered 500');
    expect((await problemOf(broken.put(KEY, BODY))).details?.detail).toBe(
      'r2 snapshot put answered 500',
    );
    const offline = createR2SnapshotStore(
      target({
        fetch: (() =>
          Promise.reject(new TypeError('connect ECONNREFUSED'))) as unknown as typeof fetch,
      }),
    );
    const problem = await problemOf(offline.get(KEY));
    expect(problem).toMatchObject({ code: 'provider_error' });
    expect(problem.details?.detail).toBe('r2 snapshot get failed');
    expect(JSON.stringify(problem.details)).not.toContain(local.endpoint);
  });

  test('a call past the timeout is provider_timeout', async () => {
    const hanging = createR2SnapshotStore(
      target({
        fetch: ((_url: unknown, init?: RequestInit) =>
          new Promise((_, reject) =>
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)),
          )) as unknown as typeof fetch,
      }),
      { timeoutMs: 20 },
    );
    const problem = await problemOf(hanging.get(KEY));
    expect(problem).toBeInstanceOf(OutboundTimeoutError);
    expect(problem.code).toBe('provider_timeout');
  });

  test('vendors.r2.timeout_ms is read on every call (P-0995)', async () => {
    let current = 20;
    let reads = 0;
    const hanging = createR2SnapshotStore(
      target({
        fetch: ((_url: unknown, init?: RequestInit) =>
          new Promise((_, reject) =>
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)),
          )) as unknown as typeof fetch,
      }),
      {
        timeoutMs: () => {
          reads += 1;
          return Promise.resolve(current);
        },
      },
    );
    const started = Date.now();
    expect((await problemOf(hanging.get(KEY))).code).toBe('provider_timeout');
    current = 60;
    expect((await problemOf(hanging.get(KEY))).code).toBe('provider_timeout');
    expect(reads).toBe(2);
    // Both waited for their own timeout: at least 20 + 60 ms in all.
    expect(Date.now() - started).toBeGreaterThanOrEqual(75);
  });

  test('a key that is not a snapshot key is refused before any request', async () => {
    let calls = 0;
    const store = createR2SnapshotStore(
      target({
        fetch: (() => {
          calls += 1;
          return Promise.resolve(new Response(''));
        }) as unknown as typeof fetch,
      }),
    );
    expect(() => store.get('i18n/en/../secrets.json')).toThrow('not a snapshot key');
    await expect(store.put('exports/a.csv', BODY)).rejects.toThrow('not a snapshot key');
    expect(calls).toBe(0);
  });
});

describe('snapshotStoreFromEnv', () => {
  const env = (overrides: Partial<SnapshotStoreEnv> = {}): SnapshotStoreEnv => ({
    APP_ENV: 'local',
    I18N_SNAPSHOT_DIR: '.data/test-i18n-snapshots',
    R2_BUCKET_I18N_SNAPSHOTS: '',
    R2_ACCOUNT_ID: '',
    R2_ENDPOINT: '',
    R2_ACCESS_KEY_ID: '',
    R2_SECRET_ACCESS_KEY: '',
    R2_BUCKET_QUARANTINE: 'media-quarantine',
    R2_BUCKET_ORIGINALS: 'media-originals',
    R2_BUCKET_VARIANTS: 'media-variants',
    R2_BUCKET_EXPORTS: 'exports',
    R2_BUCKET_BACKUPS: 'backups',
    ...overrides,
  });

  test('without the bucket: the directory, durable on local only (today)', () => {
    expect(snapshotStoreFromEnv(env()).durable).toBe(true);
    expect(snapshotStoreFromEnv(env({ APP_ENV: 'staging' })).durable).toBe(false);
  });

  test('with the bucket: R2, durable; a missing credential stops it, named, never a value', () => {
    expect(() =>
      snapshotStoreFromEnv(env({ APP_ENV: 'staging', R2_BUCKET_I18N_SNAPSHOTS: BUCKET })),
    ).toThrow(/R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY/);
    const store = snapshotStoreFromEnv(
      env({
        APP_ENV: 'staging',
        R2_BUCKET_I18N_SNAPSHOTS: BUCKET,
        R2_ENDPOINT: local.endpoint,
        R2_ACCESS_KEY_ID: local.credentials.accessKeyId,
        R2_SECRET_ACCESS_KEY: local.credentials.secretAccessKey,
      }),
    );
    expect(store.durable).toBe(true);
  });

  test('with the bucket, the store writes to that bucket', async () => {
    const store = snapshotStoreFromEnv(
      env({
        APP_ENV: 'staging',
        R2_BUCKET_I18N_SNAPSHOTS: BUCKET,
        R2_ENDPOINT: local.endpoint,
        R2_ACCESS_KEY_ID: local.credentials.accessKeyId,
        R2_SECRET_ACCESS_KEY: local.credentials.secretAccessKey,
      }),
    );
    await store.put(KEY, BODY);
    expect(local.objects.has(`${BUCKET}/${KEY}`)).toBe(true);
  });
});
