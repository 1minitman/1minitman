import { describe, expect, test } from 'bun:test';
import { hostedWorkerSettings } from '../config/hosted-env.test-support';
import { createContactRetention } from '../jobs/contact-retention';
import { parseStaleDays } from '../jobs/help-stale-review';
import { createWebUploadsPurge, parseOrphanHours } from '../jobs/web-uploads-purge';
import { createWebUploadsScan } from '../jobs/web-uploads-scan';
import { recordingLogger, unusedDatabase } from '../platform/test-support';
import { matchesDeclaredType } from './magic-bytes';
import { placeholderUploadScanner } from './scanner';
import {
  openWebUploadStore,
  uuidList,
  webUploadStorageFromEnv,
  webUploadStorageFromProcess,
} from './storage';

// MOD-14-WRK-01 (P-0567; TRX-352): the parts of the website-upload jobs that need no database.
// No bucket is reached: a recording fetch stands in for R2.

const bytes = (...parts: (number[] | string)[]) =>
  Uint8Array.from(
    parts.flatMap((p) => (typeof p === 'string' ? [...p].map((c) => c.charCodeAt(0)) : p)),
  );

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

describe('matchesDeclaredType (magic bytes)', () => {
  const samples: Record<string, Uint8Array> = {
    'image/jpeg': bytes([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]),
    'image/png': bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]),
    'image/webp': bytes('RIFF', [1, 2, 3, 4], 'WEBPVP8 '),
    'image/heic': bytes([0, 0, 0, 0x18], 'ftypheic', [0, 0, 0, 0]),
    'application/pdf': bytes('%PDF-1.7\n'),
    [DOCX]: bytes([0x50, 0x4b, 0x03, 0x04, 0x14, 0]),
  };

  test('each type accepts its own signature and refuses every other one', () => {
    for (const [declared, own] of Object.entries(samples)) {
      expect(matchesDeclaredType(own, declared)).toBe(true);
      for (const [other, file] of Object.entries(samples)) {
        if (other !== declared) expect(matchesDeclaredType(file, declared)).toBe(false);
      }
    }
  });

  test('every HEIC brand of the ruling is taken; another brand is not', () => {
    for (const brand of ['heic', 'heix', 'mif1', 'msf1']) {
      expect(matchesDeclaredType(bytes([0, 0, 0, 0x18], `ftyp${brand}`), 'image/heic')).toBe(true);
    }
    expect(matchesDeclaredType(bytes([0, 0, 0, 0x18], 'ftypisom'), 'image/heic')).toBe(false);
    expect(matchesDeclaredType(bytes([0, 0, 0, 0x18], 'moovheic'), 'image/heic')).toBe(false);
  });

  test('a RIFF file that is not WEBP, a short file and an unknown type are refused', () => {
    expect(matchesDeclaredType(bytes('RIFF', [1, 2, 3, 4], 'WAVEfmt '), 'image/webp')).toBe(false);
    expect(matchesDeclaredType(bytes([0xff, 0xd8]), 'image/jpeg')).toBe(false);
    expect(matchesDeclaredType(new Uint8Array(), 'application/pdf')).toBe(false);
    expect(matchesDeclaredType(samples['image/png']!, 'image/gif')).toBe(false);
  });
});

describe('placeholderUploadScanner (GAP-MOD14-37)', () => {
  const input = { bytes: bytes('%PDF-'), mimeType: 'application/pdf' };

  test('production never marks a file clean: every scan is unavailable', async () => {
    expect(await placeholderUploadScanner('production').scan(input)).toBe('unavailable');
  });

  test('elsewhere every file that passed the type check is clean', async () => {
    for (const env of ['local', 'test', 'staging']) {
      expect(await placeholderUploadScanner(env).scan(input)).toBe('clean');
    }
  });
});

const full = {
  R2_ACCOUNT_ID: 'synthetic-account',
  R2_ACCESS_KEY_ID: 'synthetic-key-id',
  R2_SECRET_ACCESS_KEY: 'synthetic-secret',
  R2_BUCKET_QUARANTINE: 'test-quarantine',
};

const recordingFetch = (status: number, body: string | null = null) => {
  const calls: { method: string; url: string; type: string | null }[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    calls.push({
      method: init?.method ?? 'GET',
      url: String(input),
      type: headers.get('content-type'),
    });
    return new Response(body, { status });
  }) as typeof globalThis.fetch;
  return { calls, fetch };
};

describe('webUploadStorageFromEnv', () => {
  test('without the token or bucket it names what is missing, never a value', () => {
    expect(webUploadStorageFromEnv({ APP_ENV: 'staging' })).toEqual({
      ok: false,
      missing: [
        'R2_ACCOUNT_ID',
        'R2_ACCESS_KEY_ID',
        'R2_SECRET_ACCESS_KEY',
        'R2_BUCKET_QUARANTINE',
      ],
    });
    const noBucket = webUploadStorageFromEnv({
      ...full,
      R2_BUCKET_QUARANTINE: undefined,
      APP_ENV: 'staging',
    });
    expect(noBucket).toEqual({ ok: false, missing: ['R2_BUCKET_QUARANTINE'] });
    expect(JSON.stringify(noBucket)).not.toContain('synthetic-secret');
  });

  test('on a local machine the bucket falls back to its .env.example name; an endpoint stands in for the account', async () => {
    const { R2_ACCOUNT_ID: _a, R2_BUCKET_QUARANTINE: _b, ...rest } = full;
    const gone = recordingFetch(404);
    const storage = webUploadStorageFromEnv(
      { ...rest, APP_ENV: 'local', R2_ENDPOINT: 'http://127.0.0.1:9' },
      { fetch: gone.fetch },
    );
    if (!storage.ok) throw new Error('expected settings');
    await storage.store.delete('web/contact_attachment/abc');
    expect(gone.calls[0]?.url).toBe(
      'http://127.0.0.1:9/media-quarantine/web/contact_attachment/abc',
    );
  });

  test('get answers the bytes, or null for a missing object', async () => {
    const found = recordingFetch(200, 'hello');
    const storage = webUploadStorageFromEnv(full, { fetch: found.fetch });
    if (!storage.ok) throw new Error('expected settings');
    expect(new TextDecoder().decode((await storage.store.get('web/a/b'))!)).toBe('hello');
    expect(found.calls[0]).toMatchObject({
      method: 'GET',
      url: 'https://synthetic-account.r2.cloudflarestorage.com/test-quarantine/web/a/b',
    });
    const missing = webUploadStorageFromEnv(full, { fetch: recordingFetch(404).fetch });
    if (!missing.ok) throw new Error('expected settings');
    expect(await missing.store.get('web/a/b')).toBeNull();
  });

  test('put writes the bytes with their type; a failed put or delete is thrown', async () => {
    const ok = recordingFetch(200);
    const storage = webUploadStorageFromEnv(full, { fetch: ok.fetch });
    if (!storage.ok) throw new Error('expected settings');
    await storage.store.put('web/a/b', bytes([0xff, 0xd8, 0xff]), 'image/jpeg');
    expect(ok.calls[0]).toMatchObject({ method: 'PUT', type: 'image/jpeg' });
    const failing = webUploadStorageFromEnv(full, { fetch: recordingFetch(503).fetch });
    if (!failing.ok) throw new Error('expected settings');
    await expect(failing.store.put('web/a/b', bytes([1]), 'image/png')).rejects.toThrow();
    await expect(failing.store.delete('web/a/b')).rejects.toThrow();
  });

  test('read from the process environment when asked', () => {
    const base = {
      APP_ENV: 'staging',
      WORKER_DATABASE_URL: 'postgres://worker@localhost:5432/db',
      QUEUE_DATABASE_URL: 'postgres://queue@localhost:5432/db',
    };
    // P-1162: a hosted worker without the media token or buckets refuses to start; this reader
    // validates as main.ts does, so it refuses too.
    expect(() => webUploadStorageFromProcess(base)).toThrow(
      /R2_ACCESS_KEY_ID: required outside local/,
    );
    expect(
      webUploadStorageFromProcess({ ...base, ...hostedWorkerSettings('staging'), ...full }).ok,
    ).toBe(true);
  });
});

describe('openWebUploadStore', () => {
  const missing = { ok: false as const, missing: ['R2_ACCESS_KEY_ID'] };

  test('answers the store when configured', () => {
    const storage = webUploadStorageFromEnv(full);
    if (!storage.ok) throw new Error('expected settings');
    expect(openWebUploadStore('web_uploads.scan', storage, 'staging', recordingLogger())).toBe(
      storage.store,
    );
  });

  test('skipped with a warning on a local machine, a failure naming the setting elsewhere', () => {
    const logger = recordingLogger();
    expect(openWebUploadStore('web_uploads.purge', missing, 'local', logger)).toBeNull();
    expect(logger.lines[0]?.message).toBe('web_uploads.purge skipped: not configured');
    expect(() => openWebUploadStore('web_uploads.purge', missing, 'staging', logger)).toThrow(
      'web_uploads.purge is not configured: set R2_ACCESS_KEY_ID',
    );
  });
});

describe('config values and id lists', () => {
  test('uuidList writes a uuid[] literal, null for no scope', () => {
    expect(uuidList(['a', 'b'])).toBe('{a,b}');
    expect(uuidList([])).toBe('{}');
    expect(uuidList(undefined)).toBeNull();
  });

  test('web_uploads.orphan_hours: whole hours from 1 to 168, anything else refused', () => {
    expect(parseOrphanHours(24)).toBe(24);
    expect(parseOrphanHours(1)).toBe(1);
    expect(parseOrphanHours(168)).toBe(168);
    for (const bad of [0, 169, 2.5, '24', null, undefined])
      expect(parseOrphanHours(bad)).toBeNull();
  });

  test('help.stale_review_days: whole days from 30 to 730, anything else refused', () => {
    expect(parseStaleDays(180)).toBe(180);
    expect(parseStaleDays(30)).toBe(30);
    expect(parseStaleDays(730)).toBe(730);
    for (const bad of [29, 731, 180.5, '180', null]) expect(parseStaleDays(bad)).toBeNull();
  });
});

describe('the storage-backed jobs without storage settings', () => {
  const missing = () => ({ ok: false as const, missing: ['R2_ACCESS_KEY_ID'] });
  const jobs = (appEnv: string) => [
    createWebUploadsScan({ storage: missing, scanner: placeholderUploadScanner(appEnv), appEnv }),
    createWebUploadsPurge({ storage: missing, appEnv }),
    createContactRetention({ storage: missing, appEnv }),
  ];

  test('are skipped with a warning on a local machine, before any query', async () => {
    for (const job of jobs('local')) {
      const logger = recordingLogger();
      await job.handle({}, { database: unusedDatabase, logger });
      expect(logger.lines).toEqual([
        {
          level: 'warn',
          message: `${job.name} skipped: not configured`,
          fields: { missing: ['R2_ACCESS_KEY_ID'] },
        },
      ]);
    }
  });

  test('fail elsewhere, naming the setting', async () => {
    for (const job of jobs('staging')) {
      await expect(
        job.handle({}, { database: unusedDatabase, logger: recordingLogger() }),
      ).rejects.toThrow(`${job.name} is not configured: set R2_ACCESS_KEY_ID`);
    }
  });
});
