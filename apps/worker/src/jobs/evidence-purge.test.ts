import { describe, expect, test } from 'bun:test';
import {
  bounded,
  EVIDENCE_PURGE_DAYS_KEY,
  evidenceObjectsFrom,
  evidenceObjectsFromProcess,
  parseEvidencePurgeDays,
} from './evidence-purge';

/**
 * A call that does not answer, but gives up by itself after `ms` (well above the job's 5 s bound):
 * should the bound ever go, a test fails at that point instead of hanging the run.
 */
const neverAnswers = (ms = 10_000) =>
  new Promise<never>((_, reject) => {
    const timer = setTimeout(() => reject(new Error('stand-in gave up')), ms);
    (timer as { unref?: () => void }).unref?.();
  });

describe('parseEvidencePurgeDays', () => {
  test('not set purges nothing; whole days from 1 to 3650 are taken', () => {
    expect(parseEvidencePurgeDays(null)).toBeNull();
    expect(parseEvidencePurgeDays(undefined)).toBeNull();
    expect(parseEvidencePurgeDays(1)).toBe(1);
    expect(parseEvidencePurgeDays(30)).toBe(30);
    expect(parseEvidencePurgeDays(3650)).toBe(3650);
  });

  test('anything else is refused, so a bad edit never purges fresh evidence', () => {
    for (const value of [0, 3651, 1.5, '30', {}]) {
      expect(() => parseEvidencePurgeDays(value)).toThrow(EVIDENCE_PURGE_DAYS_KEY);
    }
  });
});

describe('evidenceObjectsFrom', () => {
  test('missing settings are named, never their values', () => {
    expect(evidenceObjectsFrom({ ok: false, missing: ['R2_ACCOUNT_ID'] })).toEqual({
      ok: false,
      missing: ['R2_ACCOUNT_ID'],
    });
  });

  test('a configured storage deletes from the named bucket; a missing object succeeds', async () => {
    const calls: string[] = [];
    const target = (bucket: string) => ({
      endpoint: 'https://r2.example.test',
      credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'not-a-secret', region: 'auto' },
      bucket,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push(`${init?.method} ${String(url)}`);
        return new Response(null, { status: 404 });
      }) as typeof fetch,
    });
    const result = evidenceObjectsFrom({
      ok: true,
      targets: {
        quarantine: target('media-quarantine'),
        originals: target('media-originals'),
        variants: target('media-variants'),
      },
    });
    if (!result.ok) throw new Error('expected a configured store');
    await result.objects.delete('originals', 'u/x/y');
    await result.objects.delete('quarantine', 'u/x/y');
    expect(calls).toEqual([
      'DELETE https://r2.example.test/media-originals/u/x/y',
      'DELETE https://r2.example.test/media-quarantine/u/x/y',
    ]);
  });

  test('the process reader validates the environment first', () => {
    expect(() => evidenceObjectsFromProcess({})).toThrow();
  });
});

describe('bounded', () => {
  test('a call that answers in time gives its answer and gets the bound signal', async () => {
    let seen: AbortSignal | null = null;
    const value = await bounded(async (signal) => {
      seen = signal;
      return 7;
    }, 1_000);
    expect(value).toBe(7);
    expect(seen).not.toBeNull();
  });

  test('a call that never answers is cut at the bound, even if it ignores the signal', async () => {
    const started = Date.now();
    await expect(bounded(() => neverAnswers(), 50)).rejects.toThrow('timed out');
    expect(Date.now() - started).toBeLessThan(7_000);
    // A hard test timeout: should the bound go, this fails in seconds instead of hanging.
  }, 15_000);

  test("the job's own signal stops it too, before or during the call", async () => {
    const done = new AbortController();
    done.abort();
    await expect(bounded(async () => 1, 1_000, done.signal)).rejects.toThrow('aborted');
    const stop = new AbortController();
    const started = Date.now();
    const pending = bounded(() => neverAnswers(), 30_000, stop.signal);
    stop.abort();
    await expect(pending).rejects.toThrow('aborted');
    expect(Date.now() - started).toBeLessThan(7_000);
  }, 15_000);
});
