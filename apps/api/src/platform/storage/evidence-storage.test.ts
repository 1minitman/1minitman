import { describe, expect, test } from 'bun:test';
import { evidenceR2Config, evidenceToken } from './evidence-storage';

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
});
