import { startLocalS3 } from '@1minitman/storage/testing';
import { afterAll, describe, expect, test } from 'bun:test';
import { copyEvidence, type ManifestEntry } from './copy';

// P-1258 (TRX-1032; coordinator ruling, 29 Dec 2026): the evidence copy is a dry run by default,
// copies (never moves) with --apply, checks each copy by SHA-256, and lists every key.

const s3 = startLocalS3();
afterAll(() => s3.stop());
const target = (bucket: string) => ({
  endpoint: s3.endpoint,
  credentials: { ...s3.credentials, region: 'auto' },
  bucket,
});
const source = target('originals');
const destination = target('evidence');
const has = (bucket: string, key: string) => s3.objects.has(`${bucket}/${key}`);
const bytes = (text: string) => new TextEncoder().encode(text);

describe('copyEvidence (P-1258)', () => {
  const run = crypto.randomUUID();
  const kept = `e/${run}/kept`;
  const there = `e/${run}/there`;
  const clash = `e/${run}/clash`;
  const gone = `e/${run}/gone`;
  s3.seed('originals', kept, bytes('kept'), 'image/jpeg');
  s3.seed('originals', there, bytes('there'), 'image/jpeg');
  s3.seed('evidence', there, bytes('there'), 'image/jpeg');
  s3.seed('originals', clash, bytes('one'), 'image/jpeg');
  s3.seed('evidence', clash, bytes('two'), 'image/jpeg');
  const keys = [kept, there, clash, gone];

  test('a dry run writes nothing and says what it would do', async () => {
    const entries: ManifestEntry[] = [];
    const counts = await copyEvidence(keys, {
      source,
      destination,
      apply: false,
      onEntry: (e) => entries.push(e),
    });
    expect(entries.map((e) => [e.key, e.outcome])).toEqual([
      [kept, 'would-copy'],
      [there, 'present'],
      [clash, 'conflict'],
      [gone, 'absent'],
    ]);
    expect(counts).toMatchObject({
      'would-copy': 1,
      present: 1,
      conflict: 1,
      absent: 1,
      copied: 0,
    });
    expect(has('evidence', kept)).toBe(false);
    expect(entries[0]!.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(entries[0]!.bytes).toBe(4);
  });

  test('--apply copies, checks the copy, and never deletes the source or overwrites a different copy', async () => {
    const counts = await copyEvidence(keys, { source, destination, apply: true });
    expect(counts).toMatchObject({ copied: 1, present: 1, conflict: 1, absent: 1, mismatch: 0 });
    expect(new TextDecoder().decode(s3.objects.get(`evidence/${kept}`)!.body)).toBe('kept');
    // Copied, not moved.
    expect(has('originals', kept)).toBe(true);
    // A different object already there is left alone for the owner.
    expect(new TextDecoder().decode(s3.objects.get(`evidence/${clash}`)!.body)).toBe('two');
    // Again: nothing left to copy.
    const again = await copyEvidence(keys, { source, destination, apply: true });
    expect(again).toMatchObject({ copied: 0, present: 2 });
  });
});
