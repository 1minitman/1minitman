import { describe, expect, test } from 'bun:test';
import { signEvidenceOriginal, type EvidenceAsset } from './evidence-signer';

// P-0760 (TRX-537): console links to processed evidence are signed in `originals` at the asset's
// own key for at most 5 minutes, and only for processed evidence.

const USER = '0193f6a2-5c1e-7b4a-9d2e-3f4a5b6c7d8e';
const MEDIA = '0193f6a2-5c1e-7b4a-9d2e-3f4a5b6c7d8f';
const OTHER = '0193f6a2-5c1e-7b4a-9d2e-3f4a5b6c7d90';

const recording = () => {
  const calls: unknown[] = [];
  return {
    calls,
    storage: {
      presignDownload: (ref: { bucket: string; key: string }, options?: unknown) => {
        calls.push([ref, options]);
        return {
          url: `https://signed.example.test/${ref.bucket}/${ref.key}`,
          expiresAt: new Date('2026-12-21T12:05:00Z'),
        };
      },
    } as never,
  };
};

const asset = (over: Partial<EvidenceAsset> = {}): EvidenceAsset => ({
  mediaId: MEDIA,
  userId: USER,
  kind: 'evidence',
  status: 'active',
  storageKey: `u/${USER}/${MEDIA}`,
  ...over,
});

describe('signEvidenceOriginal', () => {
  test('processed evidence: originals at its own key, 300 s, the object’s own type', () => {
    const { storage, calls } = recording();
    expect(signEvidenceOriginal(storage, asset())).toEqual({
      url: `https://signed.example.test/originals/u/${USER}/${MEDIA}`,
      expires_at: '2026-12-21T12:05:00.000Z',
    });
    // P-1055: no type known, so the link saves bytes rather than showing anything.
    expect(calls).toEqual([
      [
        { bucket: 'originals', key: `u/${USER}/${MEDIA}` },
        {
          expiresInSeconds: 300,
          responseContentType: 'application/octet-stream',
          responseContentDisposition: 'attachment',
        },
      ],
    ]);
  });

  test('P-1055: evidence under e/ signs; the link answers with the accepted type (a PDF is saved)', () => {
    const { storage, calls } = recording();
    expect(
      signEvidenceOriginal(
        storage,
        asset({ storageKey: `e/${USER}/${MEDIA}`, mimeType: 'image/png' }),
      ),
    ).not.toBeNull();
    signEvidenceOriginal(storage, asset({ mimeType: 'application/pdf' }));
    expect(calls).toEqual([
      [
        { bucket: 'originals', key: `e/${USER}/${MEDIA}` },
        {
          expiresInSeconds: 300,
          responseContentType: 'image/png',
          responseContentDisposition: 'inline',
        },
      ],
      [
        { bucket: 'originals', key: `u/${USER}/${MEDIA}` },
        {
          expiresInSeconds: 300,
          responseContentType: 'application/pdf',
          responseContentDisposition: 'attachment',
        },
      ],
    ]);
    // Another member's e/ key, or e/ for a photo, is not signed.
    expect(signEvidenceOriginal(storage, asset({ storageKey: `e/${OTHER}/${MEDIA}` }))).toBeNull();
    expect(signEvidenceOriginal(storage, asset({ storageKey: `x/${USER}/${MEDIA}` }))).toBeNull();
  });

  test('null, and nothing signed: not yet processed, rejected, deleted, another kind, or a key that is not the member’s own upload', () => {
    const { storage, calls } = recording();
    for (const over of [
      { status: 'quarantine' },
      { status: 'processing' },
      { status: 'rejected' },
      { status: 'deleted' },
      { kind: 'photo' },
      { storageKey: `u/${OTHER}/${MEDIA}` },
      { storageKey: `u/${USER}/${MEDIA}/review.jpg` },
      { storageKey: `t/${USER}/${MEDIA}` },
    ] satisfies Partial<EvidenceAsset>[]) {
      expect(signEvidenceOriginal(storage, asset(over))).toBeNull();
    }
    expect(calls).toEqual([]);
  });
});
