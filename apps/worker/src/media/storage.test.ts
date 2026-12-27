import { describe, expect, test } from 'bun:test';
import { mediaStorageFromEnv, mediaStorageFromProcess } from './storage';

// The worker's media storage port (MOD-08-WRK-02, TRX-269). No bucket is reached: a recording
// fetch stands in for R2. Names only are reported as missing, never values.

const full = {
  R2_ACCOUNT_ID: 'synthetic-account',
  R2_ACCESS_KEY_ID: 'synthetic-key-id',
  R2_SECRET_ACCESS_KEY: 'synthetic-secret',
  R2_BUCKET_QUARANTINE: 'test-quarantine',
  R2_BUCKET_ORIGINALS: 'test-originals',
  R2_BUCKET_VARIANTS: 'test-variants',
};

const recordingFetch = (status: number) => {
  const calls: { method: string; url: string }[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ method: init?.method ?? 'GET', url: String(input) });
    return new Response(status === 204 ? null : 'answer', { status });
  }) as typeof globalThis.fetch;
  return { calls, fetch };
};

describe('mediaStorageFromEnv', () => {
  test('without the media buckets or token it names what is missing, never a value', () => {
    const none = mediaStorageFromEnv({});
    expect(none).toEqual({
      ok: false,
      missing: [
        'R2_ACCOUNT_ID',
        'R2_ACCESS_KEY_ID',
        'R2_SECRET_ACCESS_KEY',
        'R2_BUCKET_QUARANTINE',
        'R2_BUCKET_ORIGINALS',
        'R2_BUCKET_VARIANTS',
      ],
    });
    const noBuckets = mediaStorageFromEnv({ ...full, R2_BUCKET_ORIGINALS: undefined });
    expect(noBuckets).toEqual({ ok: false, missing: ['R2_BUCKET_ORIGINALS'] });
    expect(JSON.stringify(noBuckets)).not.toContain('synthetic-secret');
  });

  test('an endpoint stands in for the account id', () => {
    const { R2_ACCOUNT_ID: _unused, ...rest } = full;
    expect(mediaStorageFromEnv({ ...rest, R2_ENDPOINT: 'http://127.0.0.1:9' }).ok).toBe(true);
  });

  test('delete signs a DELETE to the named bucket and key; a missing object (404) counts as deleted', async () => {
    const gone = recordingFetch(404);
    const storage = mediaStorageFromEnv(full, { fetch: gone.fetch });
    if (!storage.ok) throw new Error('expected settings');
    await storage.store.delete('quarantine', 'voice/abc.opus');
    await storage.store.delete('originals', 'voice/abc.opus');
    expect(gone.calls).toEqual([
      {
        method: 'DELETE',
        url: 'https://synthetic-account.r2.cloudflarestorage.com/test-quarantine/voice/abc.opus',
      },
      {
        method: 'DELETE',
        url: 'https://synthetic-account.r2.cloudflarestorage.com/test-originals/voice/abc.opus',
      },
    ]);
  });

  test('any other failure is thrown, so the batch rolls back', async () => {
    const failing = recordingFetch(503);
    const storage = mediaStorageFromEnv(full, { fetch: failing.fetch });
    if (!storage.ok) throw new Error('expected settings');
    await expect(storage.store.delete('quarantine', 'voice/abc.opus')).rejects.toThrow();
  });

  test('read from the process environment when asked', () => {
    const base = {
      APP_ENV: 'local',
      WORKER_DATABASE_URL: 'postgres://worker@localhost:5432/db',
      QUEUE_DATABASE_URL: 'postgres://queue@localhost:5432/db',
    };
    expect(mediaStorageFromProcess(base).ok).toBe(false);
    expect(mediaStorageFromProcess({ ...base, ...full }).ok).toBe(true);
  });
});
