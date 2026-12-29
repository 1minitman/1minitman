import { describe, expect, test } from 'bun:test';
import { evidenceR2Config, evidenceStorageFor, evidenceToken } from './evidence-storage';
import { createR2Storage } from './r2-storage';

// P-1055 (TRX-831; P-1052 M11): the API signs evidence with its own token when one is set.
const env = {
  R2_ACCOUNT_ID: 'acct',
  R2_ENDPOINT: '',
  R2_ACCESS_KEY_ID: 'media-id',
  R2_SECRET_ACCESS_KEY: 'media-secret',
  R2_BUCKET_QUARANTINE: 'q',
  R2_BUCKET_ORIGINALS: 'o',
  R2_BUCKET_VARIANTS: 'v',
  R2_BUCKET_EXPORTS: 'x',
  R2_BUCKET_BACKUPS: 'b',
  R2_EVIDENCE_ACCESS_KEY_ID: '',
  R2_EVIDENCE_SECRET_ACCESS_KEY: '',
};

describe('the evidence token (P-1055)', () => {
  test('unset: none, and the media token keeps signing evidence', () => {
    expect(evidenceToken(env)).toBeNull();
    expect(evidenceR2Config(env)).toBeNull();
  });

  test('set: the media settings with the evidence token', () => {
    const config = evidenceR2Config({
      ...env,
      R2_EVIDENCE_ACCESS_KEY_ID: 'evidence-id',
      R2_EVIDENCE_SECRET_ACCESS_KEY: 'evidence-secret',
    });
    expect(config?.accessKeyId).toBe('evidence-id');
    expect(config?.secretAccessKey).toBe('evidence-secret');
    expect(config?.buckets.originals).toBe('o');
  });

  test('one half without the other stops the API at start', () => {
    expect(() => evidenceToken({ ...env, R2_EVIDENCE_ACCESS_KEY_ID: 'evidence-id' })).toThrow(
      'R2_EVIDENCE_SECRET_ACCESS_KEY',
    );
    expect(() =>
      evidenceToken({ ...env, R2_EVIDENCE_SECRET_ACCESS_KEY: 'evidence-secret' }),
    ).toThrow('or neither');
  });

  test('review of #1024: main.ts signs evidence with the evidence key when set, the media key otherwise', () => {
    const media = createR2Storage({
      ...evidenceR2Config({
        ...env,
        R2_EVIDENCE_ACCESS_KEY_ID: 'media-id',
        R2_EVIDENCE_SECRET_ACCESS_KEY: 'media-secret',
      })!,
    });
    const ref = { bucket: 'originals' as const, key: 'e/u/m' };
    const own = evidenceStorageFor(
      {
        ...env,
        R2_EVIDENCE_ACCESS_KEY_ID: 'evidence-id',
        R2_EVIDENCE_SECRET_ACCESS_KEY: 'evidence-secret',
      },
      media,
      () => Promise.resolve(1000),
    );
    expect(own.ownToken).toBe(true);
    expect(own.storage).not.toBe(media);
    expect(own.storage!.presignDownload(ref).url).toContain('X-Amz-Credential=evidence-id');
    const shared = evidenceStorageFor(env, media);
    expect(shared).toEqual({ storage: media, ownToken: false, ownBucket: false });
    expect(shared.storage!.presignDownload(ref).url).toContain('X-Amz-Credential=media-id');
    expect(evidenceStorageFor(env, null)).toEqual({
      storage: null,
      ownToken: false,
      ownBucket: false,
    });
  });
});

describe('the evidence bucket (P-1258, GAP-MOD04-57)', () => {
  const ref = { bucket: 'originals' as const, key: 'e/u/m' };
  const media = createR2Storage({ ...evidenceR2Config({ ...env, R2_BUCKET_EVIDENCE: 'o' })! });

  test('unset: evidence stays in originals', () => {
    expect(evidenceR2Config({ ...env, R2_BUCKET_EVIDENCE: '' })).toBeNull();
    expect(evidenceStorageFor({ ...env, R2_BUCKET_EVIDENCE: '' }, media).storage).toBe(media);
  });

  test('set alone: evidence’s originals are the evidence bucket, signed with the media token', () => {
    const config = evidenceR2Config({ ...env, R2_BUCKET_EVIDENCE: 'evidence' })!;
    expect(config.buckets).toEqual({
      quarantine: 'q',
      originals: 'evidence',
      variants: 'v',
      exports: 'x',
      backups: 'b',
    });
    expect(config.accessKeyId).toBe('media-id');
    const own = evidenceStorageFor({ ...env, R2_BUCKET_EVIDENCE: 'evidence' }, media);
    expect([own.ownToken, own.ownBucket]).toEqual([false, true]);
    const url = own.storage!.presignDownload(ref).url;
    expect(url).toContain('/evidence/e/u/m');
    expect(url).not.toContain('/o/e/u/m');
  });

  test('with the evidence token: its bucket and its token; uploads stay in quarantine', () => {
    const own = evidenceStorageFor(
      {
        ...env,
        R2_BUCKET_EVIDENCE: 'evidence',
        R2_EVIDENCE_ACCESS_KEY_ID: 'evidence-id',
        R2_EVIDENCE_SECRET_ACCESS_KEY: 'evidence-secret',
      },
      media,
    );
    expect([own.ownToken, own.ownBucket]).toEqual([true, true]);
    const url = own.storage!.presignDownload(ref).url;
    expect(url).toContain('/evidence/e/u/m');
    expect(url).toContain('X-Amz-Credential=evidence-id');
    expect(own.storage!.presignDownload({ bucket: 'quarantine', key: 'e/u/m' }).url).toContain(
      '/q/e/u/m',
    );
  });
});
