import { describe, expect, test } from 'bun:test';
import {
  EVIDENCE_PURGE_DAYS_KEY,
  evidenceObjectsFrom,
  evidenceObjectsFromProcess,
  parseEvidencePurgeDays,
} from './evidence-purge';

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
