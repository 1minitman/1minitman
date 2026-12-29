import { describe, expect, test } from 'bun:test';
import { mediaStorageFromEnv } from './settings';

// P-1055 (TRX-831; P-1052 M11): evidence is read and its clean copy written with its own token
// when one is set; the media token otherwise. Synthetic values only.
const base = {
  APP_ENV: 'local' as const,
  R2_ACCOUNT_ID: 'acct',
  R2_ACCESS_KEY_ID: 'media-id',
  R2_SECRET_ACCESS_KEY: 'media-secret',
};

describe('the evidence token (P-1055)', () => {
  test('unset: the evidence targets are the media ones (same token, same buckets)', () => {
    const storage = mediaStorageFromEnv(base);
    if (!storage.ok) throw new Error('expected storage');
    expect(storage.evidence).toEqual({
      quarantine: storage.targets.quarantine,
      originals: storage.targets.originals,
    });
  });

  test('set: quarantine and originals with the evidence token; variants never', () => {
    const storage = mediaStorageFromEnv({
      ...base,
      R2_EVIDENCE_ACCESS_KEY_ID: 'evidence-id',
      R2_EVIDENCE_SECRET_ACCESS_KEY: 'evidence-secret',
    });
    if (!storage.ok) throw new Error('expected storage');
    expect(storage.evidence?.quarantine.credentials.accessKeyId).toBe('evidence-id');
    expect(storage.evidence?.originals.credentials.secretAccessKey).toBe('evidence-secret');
    expect(storage.evidence?.originals.bucket).toBe('media-originals');
    expect(Object.keys(storage.evidence ?? {})).toEqual(['quarantine', 'originals']);
    expect(storage.targets.originals.credentials.accessKeyId).toBe('media-id');
  });

  test('one half without the other is named as missing, never half-used', () => {
    expect(mediaStorageFromEnv({ ...base, R2_EVIDENCE_ACCESS_KEY_ID: 'evidence-id' })).toEqual({
      ok: false,
      missing: ['R2_EVIDENCE_SECRET_ACCESS_KEY'],
    });
    expect(
      mediaStorageFromEnv({ ...base, R2_EVIDENCE_SECRET_ACCESS_KEY: 'evidence-secret' }),
    ).toEqual({ ok: false, missing: ['R2_EVIDENCE_ACCESS_KEY_ID'] });
  });
});

describe('the evidence bucket (P-1258, GAP-MOD04-57)', () => {
  test('set: evidence’s originals are that bucket; uploads stay in quarantine; the media originals are kept for deletes', () => {
    const storage = mediaStorageFromEnv({ ...base, R2_BUCKET_EVIDENCE: 'evidence' });
    if (!storage.ok) throw new Error('expected storage');
    expect(storage.evidence?.originals.bucket).toBe('evidence');
    expect(storage.evidence?.originals.credentials.accessKeyId).toBe('media-id');
    expect(storage.evidence?.quarantine.bucket).toBe('media-quarantine');
    expect(storage.evidence?.previousOriginals?.bucket).toBe('media-originals');
    // Profile media never moves.
    expect(storage.targets.originals.bucket).toBe('media-originals');
  });

  test('with the evidence token: the bucket and the token', () => {
    const storage = mediaStorageFromEnv({
      ...base,
      R2_BUCKET_EVIDENCE: 'evidence',
      R2_EVIDENCE_ACCESS_KEY_ID: 'evidence-id',
      R2_EVIDENCE_SECRET_ACCESS_KEY: 'evidence-secret',
    });
    if (!storage.ok) throw new Error('expected storage');
    expect(storage.evidence?.originals).toMatchObject({
      bucket: 'evidence',
      credentials: { accessKeyId: 'evidence-id' },
    });
    // The previous copies are deleted with the media token, which the evidence token may not hold.
    expect(storage.evidence?.previousOriginals?.credentials.accessKeyId).toBe('media-id');
  });

  test('unset: no previous originals (evidence is in originals already)', () => {
    const storage = mediaStorageFromEnv(base);
    expect(storage.ok && storage.evidence?.previousOriginals).toBeUndefined();
  });
});
