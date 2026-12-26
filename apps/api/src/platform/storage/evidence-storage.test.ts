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
    expect(shared).toEqual({ storage: media, ownToken: false });
    expect(shared.storage!.presignDownload(ref).url).toContain('X-Amz-Credential=media-id');
    expect(evidenceStorageFor(env, null)).toEqual({ storage: null, ownToken: false });
  });
});
